'use strict';

// Postgres implementation of the store the worker uses. Not yet run against a real database.

function createStore(pool) {
  async function tx(work) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  return {
    pool,
    tx,

    // Marks due jobs as 'sending' in one step, so two workers can never send the same text.
    async claimDueJobs(now) {
      const { rows } = await pool.query(
        `WITH claimed AS (
           UPDATE reminder_jobs SET status = 'sending'
           WHERE id IN (
             SELECT id FROM reminder_jobs
             WHERE status = 'pending' AND run_at <= $1
             ORDER BY run_at
             LIMIT 50
             FOR UPDATE SKIP LOCKED)
           RETURNING id, part_id, kind)
         SELECT c.id, c.kind, p.id AS part_id, p.ends_at, p.checkout_at, p.terms,
                u.id AS user_id, u.phone, u.sms_consent_at,
                su.timezone, su.strikes_to_ban,
                (SELECT count(*) FROM strikes s
                  WHERE s.user_id = u.id AND s.suite_id = su.id AND s.cleared_at IS NULL)::int AS strike_count
         FROM claimed c
         JOIN parts p ON p.id = c.part_id
         JOIN reservations r ON r.id = p.reservation_id
         JOIN suites su ON su.id = r.suite_id
         JOIN users u ON u.id = r.user_id`,
        [now],
      );
      return rows.map((row) => ({
        id: row.id,
        kind: row.kind,
        partId: row.part_id,
        endsAt: row.ends_at,
        checkoutAt: row.checkout_at,
        userId: row.user_id,
        phone: row.phone,
        smsConsentAt: row.sms_consent_at,
        strikeCount: row.strike_count,
        tz: row.timezone,
        strikesToBan: row.strikes_to_ban,
        graceMinutes: row.terms.graceMinutes,
        overtimeCents: row.terms.overtimeCents,
      }));
    },

    async finishJob(id, status, sid) {
      await pool.query(
        `UPDATE reminder_jobs
            SET status = $2::text,
                sent_at = CASE WHEN $2::text = 'sent' THEN now() END,
                twilio_sid = $3
          WHERE id = $1`,
        [id, status, sid],
      );
    },

    async partsAwaitingReview(now) {
      const { rows } = await pool.query(
        `SELECT p.id, p.ends_at, p.checkout_at, p.terms,
                u.id AS user_id, u.phone, u.sms_consent_at,
                u.stripe_customer_id, u.payment_method_id,
                su.id AS suite_id, su.timezone, su.strikes_to_ban, su.stripe_account_id
           FROM parts p
           JOIN reservations r ON r.id = p.reservation_id
           JOIN suites su ON su.id = r.suite_id
           JOIN users u ON u.id = r.user_id
          WHERE p.review_status IS NULL
            AND p.payment_status = 'paid'
            AND (p.ends_at + make_interval(mins => (p.terms->>'graceMinutes')::int) <= $1 OR p.checkout_at IS NOT NULL)
          ORDER BY p.ends_at
          LIMIT 200`,
        [now],
      );
      return rows.map((row) => ({
        id: row.id,
        endsAt: row.ends_at,
        checkoutAt: row.checkout_at,
        userId: row.user_id,
        phone: row.phone,
        smsConsentAt: row.sms_consent_at,
        customerId: row.stripe_customer_id,
        paymentMethodId: row.payment_method_id,
        suiteId: row.suite_id,
        tz: row.timezone,
        strikesToBan: row.strikes_to_ban,
        graceMinutes: row.terms.graceMinutes,
        overtimeCents: row.terms.overtimeCents,
        destinationAccountId: row.stripe_account_id,
      }));
    },

    // Deletes bookings that were never paid inside their hold, which frees their chairs.
    async releaseExpiredHolds(now) {
      const { rows } = await pool.query(
        `DELETE FROM parts
          WHERE payment_status = 'pending' AND hold_expires_at <= $1
          RETURNING id, payment_intent_id, checkout_session_id`,
        [now],
      );
      return rows.map((row) => ({ id: row.id, paymentIntentId: row.payment_intent_id, checkoutSessionId: row.checkout_session_id }));
    },

    async getCharge(partId) {
      const { rows } = await pool.query(
        'SELECT part_id, status, stripe_payment_intent_id FROM charges WHERE part_id = $1',
        [partId],
      );
      if (!rows.length) return null;
      return { partId: rows[0].part_id, status: rows[0].status, stripePaymentIntentId: rows[0].stripe_payment_intent_id };
    },

    async saveCharge({ partId, userId, amountCents, stripePaymentIntentId, status }) {
      const { rows } = await pool.query(
        `INSERT INTO charges (part_id, user_id, amount_cents, stripe_payment_intent_id, status)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (part_id) DO UPDATE
           SET status = EXCLUDED.status,
               stripe_payment_intent_id = COALESCE(EXCLUDED.stripe_payment_intent_id, charges.stripe_payment_intent_id)
         RETURNING part_id, status, stripe_payment_intent_id`,
        [partId, userId, amountCents, stripePaymentIntentId, status],
      );
      return { partId: rows[0].part_id, status: rows[0].status, stripePaymentIntentId: rows[0].stripe_payment_intent_id };
    },

    // One strike per shift, counted at that suite. Reaching the suite's limit bans the professional
    // from that suite only.
    async addStrike({ suiteId, userId, partId, strikesToBan }) {
      return tx(async (db) => {
        await db.query(
          'INSERT INTO strikes (suite_id, user_id, part_id) VALUES ($1, $2, $3) ON CONFLICT (part_id) DO NOTHING',
          [suiteId, userId, partId],
        );
        const { rows } = await db.query(
          'SELECT count(*)::int AS count FROM strikes WHERE user_id = $1 AND suite_id = $2 AND cleared_at IS NULL',
          [userId, suiteId],
        );
        const count = rows[0].count;
        const banned = count >= strikesToBan;
        if (banned) {
          await db.query(
            `INSERT INTO suite_members (suite_id, user_id, status) VALUES ($1, $2, 'banned')
             ON CONFLICT (suite_id, user_id) DO UPDATE SET status = 'banned'`,
            [suiteId, userId],
          );
        }
        return { count, banned };
      });
    },

    async setPartStatus(partId, status) {
      await pool.query('UPDATE parts SET review_status = $2 WHERE id = $1', [partId, status]);
    },

    // A professional's standing at one suite. Never touches their standing anywhere else.
    async setMemberStatus(suiteId, userId, status) {
      await pool.query(
        `INSERT INTO suite_members (suite_id, user_id, status) VALUES ($1, $2, $3)
         ON CONFLICT (suite_id, user_id) DO UPDATE SET status = EXCLUDED.status`,
        [suiteId, userId, status],
      );
    },

    // ---------- Sign-in ----------

    async recentCodeTimes(phone, since) {
      const { rows } = await pool.query('SELECT created_at FROM login_codes WHERE phone = $1 AND created_at >= $2', [phone, since]);
      return rows.map((row) => row.created_at);
    },

    async saveCode({ phone, codeHash, expiresAt }) {
      await pool.query('INSERT INTO login_codes (phone, code_hash, expires_at) VALUES ($1, $2, $3)', [phone, codeHash, expiresAt]);
    },

    // The newest code that has not been used and has not expired.
    async latestOpenCode(phone, now) {
      const { rows } = await pool.query(
        `SELECT id, code_hash, attempts FROM login_codes
          WHERE phone = $1 AND consumed_at IS NULL AND expires_at > $2
          ORDER BY created_at DESC LIMIT 1`,
        [phone, now],
      );
      return rows.length ? { id: rows[0].id, codeHash: rows[0].code_hash, attempts: rows[0].attempts } : null;
    },

    async bumpAttempts(id) {
      await pool.query('UPDATE login_codes SET attempts = attempts + 1 WHERE id = $1', [id]);
    },

    // True only for the one request that actually used the code up.
    async consumeCode(id) {
      const { rowCount } = await pool.query('UPDATE login_codes SET consumed_at = now() WHERE id = $1 AND consumed_at IS NULL', [id]);
      return rowCount === 1;
    },

    async findUserByPhone(phone) {
      const { rows } = await pool.query('SELECT id, name, email, phone, status, is_owner, account_type FROM users WHERE phone = $1', [phone]);
      return rows.length ? { id: rows[0].id, name: rows[0].name, email: rows[0].email, phone: rows[0].phone, status: rows[0].status, isOwner: rows[0].is_owner, accountType: rows[0].account_type } : null;
    },

    async createUser({ name, email, phone, isOwner, accountType }) {
      const type = isOwner || accountType === 'owner' ? 'owner' : 'professional';
      const { rows } = await pool.query(
        'INSERT INTO users (name, email, phone, is_owner, account_type) VALUES ($1, $2, $3, $4, $5) RETURNING id, name, email, phone, status, is_owner, account_type',
        [name, email, phone, Boolean(isOwner), type],
      );
      return { id: rows[0].id, name: rows[0].name, email: rows[0].email, phone: rows[0].phone, status: rows[0].status, isOwner: rows[0].is_owner, accountType: rows[0].account_type };
    },

    async setOwner(userId, isOwner) {
      await pool.query("UPDATE users SET is_owner = $2, account_type = CASE WHEN $2 THEN 'owner' ELSE account_type END WHERE id = $1", [userId, Boolean(isOwner)]);
    },

    async createSession({ userId, tokenHash, expiresAt }) {
      await pool.query('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)', [tokenHash, userId, expiresAt]);
    },

    async userForSession(tokenHash, now) {
      const { rows } = await pool.query(
        `SELECT u.id, u.status, u.is_owner, u.account_type FROM sessions s JOIN users u ON u.id = s.user_id
          WHERE s.token_hash = $1 AND s.expires_at > $2`,
        [tokenHash, now],
      );
      return rows.length ? { id: rows[0].id, status: rows[0].status, isOwner: rows[0].is_owner, accountType: rows[0].account_type } : null;
    },

    async deleteSession(tokenHash) {
      await pool.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]);
    },

    // ---------- Profile and proof documents ----------

    async getProfile(userId) {
      const { rows } = await pool.query(
        `SELECT u.id, u.name, u.email, u.phone, u.status, u.is_owner, u.account_type, u.braiding_only, u.sms_consent_at, u.terms_accepted_at,
                COALESCE((SELECT array_agg(kind) FROM documents d WHERE d.user_id = u.id), '{}') AS doc_kinds
           FROM users u WHERE u.id = $1`,
        [userId],
      );
      if (!rows.length) return null;
      const row = rows[0];
      return {
        id: row.id, name: row.name, email: row.email, phone: row.phone, status: row.status, isOwner: row.is_owner, accountType: row.account_type,
        braidingOnly: row.braiding_only, smsConsent: Boolean(row.sms_consent_at), termsAccepted: Boolean(row.terms_accepted_at), docKinds: row.doc_kinds,
      };
    },

    async updateProfile(userId, { name, email, braidingOnly }) {
      await pool.query(
        'UPDATE users SET name = $2, email = $3, braiding_only = $4 WHERE id = $1',
        [userId, name, email, Boolean(braidingOnly)],
      );
    },

    // One document per kind per person: a new upload replaces the old one.
    async saveDocument({ userId, kind, filename, contentType, bytes }) {
      await pool.query(
        `INSERT INTO documents (user_id, kind, filename, content_type, bytes)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (user_id, kind) DO UPDATE
           SET filename = EXCLUDED.filename, content_type = EXCLUDED.content_type,
               bytes = EXCLUDED.bytes, uploaded_at = now()`,
        [userId, kind, filename, contentType, bytes],
      );
    },

    async getDocument(userId, kind) {
      const { rows } = await pool.query(
        'SELECT filename, content_type, bytes, uploaded_at FROM documents WHERE user_id = $1 AND kind = $2',
        [userId, kind],
      );
      return rows.length ? { filename: rows[0].filename, contentType: rows[0].content_type, bytes: rows[0].bytes, uploadedAt: rows[0].uploaded_at } : null;
    },
  };
}

module.exports = { createStore };
