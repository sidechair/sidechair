'use strict';

// HTTP API for the booking page and the owner dashboard. Not yet run: it needs the
// database, Stripe keys and a real authenticate() in src/auth.js. Start with: npm start

const path = require('node:path');
const express = require('express');
const { Pool } = require('pg');
const Stripe = require('stripe');
const twilio = require('twilio');
const { createStore } = require('./store.pg');
const { makeAuthenticate, requireOwner, makeSameOriginGuard } = require('./auth');
const login = require('./login');
const profileRules = require('./profile');
const rules = require('./rules');
const { makeStripePayments, makeTwilioSms } = require('./clients');

const REQUIRED = ['DATABASE_URL', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'APP_URL', 'SESSION_SECRET', 'OWNER_PHONE', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER'];
const missingSettings = REQUIRED.filter((name) => !process.env[name]);
if (missingSettings.length) throw new Error(`Missing settings: ${missingSettings.join(', ')}`);

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const store = createStore(pool);
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const payments = makeStripePayments(stripe);
const sms = makeTwilioSms(twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN), process.env.TWILIO_FROM_NUMBER);
const authenticate = makeAuthenticate(store);
const app = express();
app.set('trust proxy', 1); // the host's proxy handles https
app.disable('x-powered-by');

const wrap = (handler) => (req, res, next) => Promise.resolve(handler(req, res)).catch(next);
const isUuid = (value) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value));

// Marks a booking paid and schedules its reminders. Returns false when the booking was
// already paid or no longer exists.
async function markPartPaid(partId) {
  return store.tx(async (db) => {
    const { rows } = await db.query(
      `UPDATE parts SET payment_status = 'paid', hold_expires_at = NULL
        WHERE id = $1 AND payment_status = 'pending'
        RETURNING ends_at`,
      [partId],
    );
    if (!rows.length) return false;
    for (const job of rules.reminderSchedule(rows[0].ends_at, new Date())) {
      await db.query(
        'INSERT INTO reminder_jobs (part_id, kind, run_at) VALUES ($1, $2, $3) ON CONFLICT (part_id, kind) DO NOTHING',
        [partId, job.kind, job.runAt],
      );
    }
    return true;
  });
}

const SALON_ADDRESS = '605 Lake Ave, Suite 14, Lake Worth Beach, FL 33460';

// A text saying the booking is confirmed. A failed text never undoes a paid booking.
async function sendConfirmationText(partId) {
  try {
    const { rows: [row] } = await pool.query(
      `SELECT p.starts_at, p.ends_at, u.phone, u.sms_consent_at,
              (SELECT array_agg(pc.chair ORDER BY pc.chair) FROM part_chairs pc WHERE pc.part_id = p.id) AS chairs
         FROM parts p JOIN reservations r ON r.id = p.reservation_id JOIN users u ON u.id = r.user_id
        WHERE p.id = $1`,
      [partId],
    );
    if (!row || !row.sms_consent_at || !row.chairs) return;
    await sms.send(row.phone, rules.confirmationText({ startsAt: row.starts_at, endsAt: row.ends_at, chairs: row.chairs, address: SALON_ADDRESS }));
  } catch (err) {
    console.error('Could not text the confirmation', partId, err);
  }
}

// Stripe needs the raw request body to check its signature, so this route comes before
// express.json() and before sign-in.
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), wrap(async (req, res) => {
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    res.status(400).send('Bad signature');
    return;
  }
  switch (event.type) {
    case 'setup_intent.succeeded': {
      const intent = event.data.object;
      await pool.query('UPDATE users SET payment_method_id = $1 WHERE stripe_customer_id = $2', [intent.payment_method, intent.customer]);
      break;
    }
    case 'payment_intent.succeeded': {
      const intent = event.data.object;
      const meta = intent.metadata || {};
      if (meta.purpose === 'rental' && isUuid(meta.part_id)) {
        const newlyPaid = await markPartPaid(meta.part_id);
        const { rows: [part] } = await pool.query('SELECT card_saved FROM parts WHERE id = $1', [meta.part_id]);
        if (!part) {
          // The hold ran out and the chairs were released before the money arrived.
          await stripe.refunds.create({ payment_intent: intent.id }, { idempotencyKey: `late-pay-${intent.id}` });
        } else {
          // Tell the professional they are booked. Only the first time Stripe reports the payment.
          if (newlyPaid) await sendConfirmationText(meta.part_id);
          // Needed for refunds. A checkout page only learns its payment id here.
          await pool.query('UPDATE parts SET payment_intent_id = COALESCE(payment_intent_id, $2) WHERE id = $1', [meta.part_id, intent.id]);
          // Prove the card is on file before relying on it for overtime. This runs again if Stripe
          // retries the event, because card_saved stays empty until the check has finished.
          if (meta.save_card === 'true' && part.card_saved === null) {
            const check = await payments.verifyCardSaved(intent.id);
            await pool.query('UPDATE parts SET card_saved = $2 WHERE id = $1', [meta.part_id, check.saved]);
            if (check.saved) {
              await pool.query('UPDATE users SET payment_method_id = $1 WHERE stripe_customer_id = $2', [check.paymentMethodId, check.customerId]);
            } else {
              // The rental is paid but overtime could not be charged. Shows on the owner screen.
              console.error('CARD NOT SAVED for booking', meta.part_id, check.reason);
            }
          }
        }
      }
      break;
    }
    case 'payment_intent.payment_failed': {
      await pool.query(`UPDATE charges SET status = 'failed' WHERE stripe_payment_intent_id = $1 AND status <> 'refunded'`, [event.data.object.id]);
      break;
    }
    case 'charge.dispute.created':
      console.warn('Dispute opened on charge', event.data.object.id); // TODO: alert the owner
      break;
    default:
      break;
  }
  res.json({ received: true });
}));

app.use(express.json());

// The booking page itself (public/index.html and its photos). No sign-in needed to look.
app.use(express.static(path.join(__dirname, '..', 'public'), { index: 'index.html' }));

app.use('/api', makeSameOriginGuard(process.env.APP_URL));

// ---------- Sign in with a texted code ----------

app.post('/api/auth/request-code', wrap(async (req, res) => {
  const result = await login.issueCode({ store, sms, phone: (req.body || {}).phone, secret: process.env.SESSION_SECRET });
  if (!result.ok) { res.status(result.status).json({ error: result.error }); return; }
  res.json({ sent: true });
}));

// A new phone number also sends name and email. Without them the answer is needsProfile: true and
// the code stays valid, so the page can ask for them and send the same code again.
app.post('/api/auth/verify', wrap(async (req, res) => {
  const { phone, code, name, email } = req.body || {};
  const result = await login.verifyCode({ store, phone, code, name, email, secret: process.env.SESSION_SECRET, ownerPhone: process.env.OWNER_PHONE });
  if (!result.ok) { res.status(result.status).json({ error: result.error, needsProfile: Boolean(result.needsProfile) }); return; }
  res.setHeader('Set-Cookie', login.sessionCookie(result.token));
  res.json({ signedIn: true });
}));

app.post('/api/auth/logout', wrap(async (req, res) => {
  const token = login.parseCookies(req.headers.cookie).sid;
  if (token) await store.deleteSession(login.hashToken(token));
  res.setHeader('Set-Cookie', login.sessionCookie('', 0));
  res.json({ signedOut: true });
}));

app.use('/api', authenticate);

// Who am I, and what is still missing before I can book.
app.get('/api/me', wrap(async (req, res) => {
  const me = await store.getProfile(req.user.id);
  if (!me) { res.status(404).json({ error: 'Account not found.' }); return; }
  const { rows: [strike] } = await pool.query('SELECT count(*)::int AS count FROM strikes WHERE user_id = $1 AND cleared_at IS NULL', [req.user.id]);
  res.json({ ...me, strikes: strike.count, missingDocs: profileRules.missingDocs(me, me.docKinds) });
}));

app.put('/api/me/profile', wrap(async (req, res) => {
  const account = login.validateNewAccount(req.body || {});
  if (account.error) { res.status(400).json({ error: account.error }); return; }
  await store.updateProfile(req.user.id, { name: account.name, email: account.email, braidingOnly: Boolean((req.body || {}).braidingOnly) });
  res.json({ saved: true });
}));

// Proof of insurance or license. The raw file is the request body. The type is decided from the
// file's own first bytes, so a renamed file cannot sneak through.
app.put('/api/me/documents/:kind', express.raw({ type: () => true, limit: profileRules.MAX_DOC_BYTES }), wrap(async (req, res) => {
  const { kind } = req.params;
  if (!profileRules.DOC_KINDS.includes(kind)) { res.status(404).json({ error: 'Not found.' }); return; }
  const bytes = req.body;
  const contentType = profileRules.sniffType(bytes);
  if (!Buffer.isBuffer(bytes) || !bytes.length || !contentType) {
    res.status(400).json({ error: 'Upload a PDF, JPG or PNG file.' });
    return;
  }
  const filename = profileRules.cleanFilename(req.headers['x-filename'], contentType);
  await store.saveDocument({ userId: req.user.id, kind, filename, contentType, bytes });
  res.status(201).json({ saved: true, filename });
}));

// Only the owner, or the person who uploaded it, can open a document.
app.get('/api/documents/:userId/:kind', wrap(async (req, res) => {
  const { userId, kind } = req.params;
  if (!isUuid(userId) || !profileRules.DOC_KINDS.includes(kind)) { res.status(404).json({ error: 'Not found.' }); return; }
  if (!req.user.isOwner && req.user.id !== userId) { res.status(403).json({ error: 'Not allowed.' }); return; }
  const doc = await store.getDocument(userId, kind);
  if (!doc) { res.status(404).json({ error: 'Not found.' }); return; }
  res.setHeader('Content-Type', doc.contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${doc.filename}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(doc.bytes);
}));

// Terms and text-message consent, recorded with a timestamp.
app.post('/api/accept-terms', wrap(async (req, res) => {
  const { version, smsConsent } = req.body || {};
  if (!version) { res.status(400).json({ error: 'Terms version is required.' }); return; }
  await pool.query(
    `UPDATE users
        SET terms_version = $2, terms_accepted_at = now(),
            sms_consent_at = CASE WHEN $3::boolean THEN now() ELSE sms_consent_at END
      WHERE id = $1`,
    [req.user.id, version, Boolean(smsConsent)],
  );
  res.json({ accepted: true });
}));

// The Stripe customer that cards are saved to. Made the first time it is needed.
async function ensureCustomer(userId) {
  const { rows: [user] } = await pool.query('SELECT name, email, phone, stripe_customer_id FROM users WHERE id = $1', [userId]);
  if (!user) return null;
  if (user.stripe_customer_id) return user.stripe_customer_id;
  const customer = await stripe.customers.create(
    { name: user.name, email: user.email, phone: user.phone, metadata: { user_id: userId } },
    { idempotencyKey: `customer-${userId}` }, // a retry can never make two customers
  );
  await pool.query('UPDATE users SET stripe_customer_id = $2 WHERE id = $1 AND stripe_customer_id IS NULL', [userId, customer.id]);
  return customer.id;
}

// Optional: saving a card on its own, without paying. Booking does not need it any more,
// because checkout saves the card.
app.post('/api/setup-intent', wrap(async (req, res) => {
  const customerId = await ensureCustomer(req.user.id);
  if (!customerId) { res.status(404).json({ error: 'Account not found.' }); return; }
  const intent = await stripe.setupIntents.create({ customer: customerId, usage: 'off_session', payment_method_types: ['card'] });
  res.json({ clientSecret: intent.client_secret });
}));

// Which chairs are taken between two dates (at most 62 days). Shows times only, never names, and
// marks the caller's own bookings. An unpaid hold counts as taken until it runs out.
app.get('/api/availability', wrap(async (req, res) => {
  const from = String(req.query.from || '');
  const to = String(req.query.to || from);
  const isDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value);
  if (!isDate(from) || !isDate(to) || to < from || (Date.parse(to) - Date.parse(from)) / 86400000 > 62) {
    res.status(400).json({ error: 'Ask for a range of 62 days or less.' });
    return;
  }
  const { rows } = await pool.query(
    `SELECT pc.chair, p.starts_at, p.ends_at, (r.user_id = $3) AS mine
       FROM part_chairs pc
       JOIN parts p ON p.id = pc.part_id
       JOIN reservations r ON r.id = p.reservation_id
      WHERE r.service_date BETWEEN $1 AND $2
        AND NOT (p.payment_status = 'pending' AND p.hold_expires_at <= now())
      ORDER BY pc.chair, p.starts_at`,
    [from, to, req.user.id],
  );
  res.json({ booked: rows.map((row) => ({ chair: row.chair, startsAt: row.starts_at, endsAt: row.ends_at, mine: row.mine })) });
}));

app.get('/api/reservations/mine', wrap(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT p.id, to_char(r.service_date, 'YYYY-MM-DD') AS service_date, p.kind, p.chair_count, p.starts_at, p.ends_at, p.price_cents, p.checkout_at, p.review_status, p.payment_status, p.refund_cents, p.hold_expires_at,
            (SELECT array_agg(pc.chair ORDER BY pc.chair) FROM part_chairs pc WHERE pc.part_id = p.id) AS chairs
       FROM parts p JOIN reservations r ON r.id = p.reservation_id
      WHERE r.user_id = $1 AND p.ends_at > now() - interval '12 hours'
        AND NOT (p.payment_status = 'pending' AND p.hold_expires_at <= now())
        AND p.payment_status <> 'refunded'
      ORDER BY p.starts_at`,
    [req.user.id],
  );
  res.json({ parts: rows });
}));

// Book a shift or block and pay for it. payWith is 'saved' (the card on file, the default) or
// 'new' (the page collects a different card with Stripe's card fields; saveNewCard makes it the
// card on file). The chairs are held while payment finishes. Adding another shift to the same
// day is the same call.
app.post('/api/reservations', wrap(async (req, res) => {
  const { date, kind, slot, chairs } = req.body || {};
  const chairList = Array.isArray(chairs) ? [...new Set(chairs.map(Number))].sort() : [];
  if (!chairList.length || chairList.some((chair) => chair !== 1 && chair !== 2)) {
    res.status(400).json({ error: 'Pick chair 1, chair 2 or both.' });
    return;
  }
  let times;
  let price;
  try {
    times = rules.slotTimes(date, kind, Number(slot));
    price = rules.priceCents(kind, chairList.length);
  } catch (err) {
    res.status(400).json({ error: 'That rental is not available.' });
    return;
  }
  if (times.endsAt <= new Date()) { res.status(400).json({ error: 'That time has already passed.' }); return; }

  const { rows: [user] } = await pool.query(
    'SELECT status, stripe_customer_id, payment_method_id, terms_accepted_at FROM users WHERE id = $1',
    [req.user.id],
  );
  if (!user || user.status !== 'active') { res.status(403).json({ error: 'Your account cannot book right now.' }); return; }
  if (!user.terms_accepted_at) { res.status(403).json({ error: 'Accept the terms first.' }); return; }
  // Proof of insurance (and the license, unless braiding only) comes before payment.
  const me = await store.getProfile(req.user.id);
  const missing = profileRules.missingDocs(me, me.docKinds);
  if (missing.length) {
    res.status(403).json({ error: 'Upload your proof of insurance and cosmetology license before booking.', missing });
    return;
  }
  // First booking, or choosing a different card: Stripe's checkout page, which always saves the
  // card (overtime is charged to it). Returning professionals can pay with the card on file.
  const { payWith = 'saved' } = req.body || {};
  if (payWith !== 'saved' && payWith !== 'new') { res.status(400).json({ error: 'Pay with the saved card or a new card.' }); return; }
  const useSaved = payWith === 'saved' && Boolean(user.payment_method_id) && Boolean(user.stripe_customer_id);
  const customerId = user.stripe_customer_id || await ensureCustomer(req.user.id);

  let part;
  try {
    part = await store.tx(async (db) => {
      const { rows: [reservation] } = await db.query(
        `INSERT INTO reservations (user_id, service_date) VALUES ($1, $2)
         ON CONFLICT (user_id, service_date) DO UPDATE SET user_id = EXCLUDED.user_id
         RETURNING id`,
        [req.user.id, date],
      );
      const { rows: [created] } = await db.query(
        `INSERT INTO parts (reservation_id, kind, chair_count, starts_at, ends_at, price_cents, hold_expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(mins => $7)) RETURNING id`,
        [reservation.id, kind, chairList.length, times.startsAt, times.endsAt, price, rules.HOLD_MINUTES],
      );
      for (const chair of chairList) {
        await db.query(
          `INSERT INTO part_chairs (part_id, chair, during)
           VALUES ($1, $2, tstzrange($3::timestamptz, $4::timestamptz, '[)'))`,
          [created.id, chair, times.startsAt, times.endsAt],
        );
      }
      return created;
    });
  } catch (err) {
    if (err.code === '23P01') { // exclusion violation: someone holds that chair for part of the time
      res.status(409).json({ error: 'That chair is already booked for part of that time.' });
      return;
    }
    throw err;
  }

  const release = () => pool.query(`DELETE FROM parts WHERE id = $1 AND payment_status = 'pending'`, [part.id]);

  if (!useSaved) {
    let session;
    try {
      session = await payments.createCheckoutSession({
        amountCents: price,
        customerId,
        partId: part.id,
        description: `Side Chair chair rental, ${date}`,
        successUrl: `${process.env.APP_URL}/?paid=${part.id}`,
        cancelUrl: `${process.env.APP_URL}/?cancelled=${part.id}`,
      });
    } catch (err) {
      await release();
      throw err;
    }
    await pool.query('UPDATE parts SET checkout_session_id = $2 WHERE id = $1', [part.id, session.id]);
    // Not paid yet. The page sends the professional to checkoutUrl; the webhook confirms payment.
    res.status(201).json({
      partId: part.id,
      status: 'checkout_required',
      checkoutUrl: session.url,
      holdMinutes: rules.HOLD_MINUTES,
      priceCents: price,
    });
    return;
  }

  let intent;
  try {
    intent = await payments.createRentalIntent({
      amountCents: price,
      customerId,
      partId: part.id,
      paymentMethodId: user.payment_method_id,
      saveCard: false,
    });
  } catch (err) {
    await release();
    throw err;
  }
  if (intent.status === 'failed') {
    await release();
    res.status(402).json({ error: 'That card was declined. Try a different card.' });
    return;
  }
  await pool.query('UPDATE parts SET payment_intent_id = $2 WHERE id = $1', [part.id, intent.id]);

  if (intent.status === 'succeeded') {
    await markPartPaid(part.id);
    res.status(201).json({ partId: part.id, status: 'paid', priceCents: price });
    return;
  }
  // A different card, or a bank asking for extra verification: the page finishes it with Stripe.
  res.status(201).json({
    partId: part.id,
    status: 'payment_required',
    clientSecret: intent.clientSecret,
    holdMinutes: rules.HOLD_MINUTES,
    priceCents: price,
  });
}));

// Done and cleaned up. The server stamps the time, so a phone clock can never change it.
app.post('/api/parts/:id/checkout', wrap(async (req, res) => {
  if (!isUuid(req.params.id)) { res.status(404).json({ error: 'Not found.' }); return; }
  const { rows } = await pool.query(
    `UPDATE parts p SET checkout_at = now()
       FROM reservations r
      WHERE p.id = $1 AND r.id = p.reservation_id AND r.user_id = $2
        AND p.checkout_at IS NULL AND p.starts_at <= now() AND p.payment_status = 'paid'
      RETURNING p.checkout_at`,
    [req.params.id, req.user.id],
  );
  if (!rows.length) { res.status(409).json({ error: 'Nothing to check out of.' }); return; }
  await pool.query(`UPDATE reminder_jobs SET status = 'cancelled' WHERE part_id = $1 AND status = 'pending'`, [req.params.id]);
  res.json({ checkoutAt: rows[0].checkout_at });
}));

// Cancel a booking. At least 24 hours ahead: full refund. Inside 24 hours: 50%. A shift that has
// started cannot be cancelled. The refund amount is decided once and saved, so a retry after a
// failed refund pays out exactly the same amount.
async function cancelPart(req, res, userId, ownerId) {
  if (!isUuid(req.params.id)) { res.status(404).json({ error: 'Not found.' }); return; }

  const decision = await store.tx(async (db) => {
    const { rows: [part] } = await db.query(
      `SELECT p.id, p.starts_at, p.price_cents, p.payment_status, p.payment_intent_id, p.checkout_session_id, p.refund_cents, p.checkout_at
         FROM parts p JOIN reservations r ON r.id = p.reservation_id
        WHERE p.id = $1 AND ($2::uuid IS NULL OR r.user_id = $2)
        FOR UPDATE OF p`,
      [req.params.id, userId],
    );
    if (!part) return { http: 404, error: 'Not found.' };
    if (part.payment_status === 'refunded') return { http: 409, error: 'That booking is already cancelled.' };

    if (part.payment_status === 'pending') { // never paid: just release the hold
      await db.query('DELETE FROM parts WHERE id = $1', [part.id]);
      return { done: true, intentToCancel: part.payment_intent_id, sessionToExpire: part.checkout_session_id };
    }
    if (part.payment_status === 'refund_pending') { // an earlier attempt decided the amount
      return { paymentIntentId: part.payment_intent_id, refundCents: part.refund_cents };
    }
    if (part.checkout_at) return { http: 409, error: 'That shift has already started, so it cannot be cancelled.' };

    const refund = rules.cancellationRefund({ startsAt: part.starts_at, priceCents: part.price_cents });
    if (!refund.allowed) return { http: 409, error: 'That shift has already started, so it cannot be cancelled.' };

    await db.query(
      `UPDATE parts SET payment_status = 'refund_pending', refund_cents = $2, cancelled_at = now() WHERE id = $1`,
      [part.id, refund.refundCents],
    );
    await db.query('DELETE FROM part_chairs WHERE part_id = $1', [part.id]); // frees the chairs
    await db.query(`UPDATE reminder_jobs SET status = 'cancelled' WHERE part_id = $1 AND status = 'pending'`, [part.id]);
    return { paymentIntentId: part.payment_intent_id, refundCents: refund.refundCents, percent: refund.percent };
  });

  if (decision.error) { res.status(decision.http).json({ error: decision.error }); return; }
  if (decision.done) {
    try {
      if (decision.sessionToExpire) await payments.expireCheckoutSession(decision.sessionToExpire);
      else if (decision.intentToCancel) await payments.cancelIntent(decision.intentToCancel);
    } catch (err) { console.error('Could not cancel the unpaid payment', err); }
    res.json({ cancelled: true, refundCents: 0 });
    return;
  }
  try {
    await payments.refundRental({ paymentIntentId: decision.paymentIntentId, amountCents: decision.refundCents, partId: req.params.id });
  } catch (err) {
    console.error('Refund failed', err);
    res.status(502).json({ error: 'Your booking is cancelled, but the refund did not go through yet. Try again in a minute.' });
    return;
  }
  await pool.query(`UPDATE parts SET payment_status = 'refunded' WHERE id = $1`, [req.params.id]);
  if (ownerId) {
    await pool.query(`INSERT INTO owner_actions (owner_id, action, target) VALUES ($1, 'cancel_booking', $2)`, [ownerId, req.params.id]);
  }
  res.json({ cancelled: true, refundCents: decision.refundCents, percent: decision.percent });
}

// The professional cancels their own booking.
app.post('/api/parts/:id/cancel', wrap((req, res) => cancelPart(req, res, req.user.id, null)));

// Only for a professional who cannot cancel for themselves (they email the owner first).
// Same refund rule as when the professional cancels: 24+ hours ahead is full, inside 24 hours is 50%.
app.post('/api/owner/parts/:id/cancel', requireOwner, wrap((req, res) => cancelPart(req, res, null, req.user.id)));

// ---------- Owner controls ----------

app.get('/api/owner/users', requireOwner, wrap(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT u.id, u.name, u.phone, u.status,
            (SELECT count(*) FROM strikes s WHERE s.user_id = u.id AND s.cleared_at IS NULL)::int AS strikes
       FROM users u ORDER BY u.name`,
  );
  res.json({ users: rows });
}));

// Everything the owner needs at a glance: each professional's documents and strikes, upcoming paid
// bookings, and a flag on any booking that is paid but not safe: a missing document, or a card
// that did not save (so overtime could not be charged).
app.get('/api/owner/overview', requireOwner, wrap(async (req, res) => {
  const { rows: users } = await pool.query(
    `SELECT u.id, u.name, u.email, u.phone, u.status, u.braiding_only,
            COALESCE((SELECT array_agg(kind) FROM documents d WHERE d.user_id = u.id), '{}') AS doc_kinds,
            (SELECT count(*) FROM strikes s WHERE s.user_id = u.id AND s.cleared_at IS NULL)::int AS strikes
       FROM users u WHERE NOT u.is_owner ORDER BY u.name`,
  );
  const { rows: bookings } = await pool.query(
    `SELECT p.id, r.user_id, r.service_date, p.kind, p.chair_count, p.starts_at, p.ends_at, p.price_cents,
            p.payment_status, p.card_saved, p.review_status, p.checkout_at
       FROM parts p JOIN reservations r ON r.id = p.reservation_id
      WHERE p.payment_status = 'paid' AND p.ends_at > now() - interval '3 days'
      ORDER BY p.starts_at`,
  );
  const byId = new Map(users.map((u) => [u.id, u]));
  const flagged = bookings.map((b) => {
    const u = byId.get(b.user_id);
    const docsMissing = u ? profileRules.missingDocs({ braidingOnly: u.braiding_only }, u.doc_kinds) : ['insurance'];
    const reasons = [];
    if (docsMissing.length) reasons.push(`missing ${docsMissing.join(' and ')}`);
    if (b.card_saved !== true) reasons.push('card not saved, overtime cannot be charged');
    return { ...b, name: u && u.name, reasons };
  });
  const { rows: charges } = await pool.query(
    `SELECT c.part_id, c.status, c.amount_cents, c.created_at, u.name
       FROM charges c JOIN users u ON u.id = c.user_id
      ORDER BY c.created_at DESC LIMIT 50`,
  );
  res.json({
    charges,
    users: users.map((u) => ({ id: u.id, name: u.name, email: u.email, phone: u.phone, status: u.status, braidingOnly: u.braiding_only, docKinds: u.doc_kinds, strikes: u.strikes })),
    bookings: flagged,
    needsAttention: flagged.filter((b) => b.reasons.length && new Date(b.ends_at) > new Date()),
  });
}));

// Change a professional's status by hand: active, banned or payment_due.
// resetStrikes: true also clears their strikes. Every change is written to owner_actions.
app.put('/api/owner/users/:id/status', requireOwner, wrap(async (req, res) => {
  const { status, resetStrikes } = req.body || {};
  if (!['active', 'banned', 'payment_due'].includes(status)) {
    res.status(400).json({ error: 'Status must be active, banned or payment_due.' });
    return;
  }
  if (!isUuid(req.params.id)) { res.status(404).json({ error: 'Not found.' }); return; }
  const found = await pool.query('SELECT 1 FROM users WHERE id = $1', [req.params.id]);
  if (!found.rowCount) { res.status(404).json({ error: 'Not found.' }); return; }

  await store.tx(async (db) => {
    await db.query('UPDATE users SET status = $2 WHERE id = $1', [req.params.id, status]);
    if (resetStrikes) await db.query('UPDATE strikes SET cleared_at = now() WHERE user_id = $1 AND cleared_at IS NULL', [req.params.id]);
    await db.query(
      `INSERT INTO owner_actions (owner_id, action, target) VALUES ($1, 'set_status', $2)`,
      [req.user.id, `${req.params.id}:${status}${resetStrikes ? ':reset_strikes' : ''}`],
    );
  });
  res.json({ status });
}));

// Reverse an overtime charge: refund the card, clear the strike, and lift a ban or hold
// that came from it.
app.post('/api/owner/parts/:id/reverse', requireOwner, wrap(async (req, res) => {
  if (!isUuid(req.params.id)) { res.status(404).json({ error: 'Not found.' }); return; }
  const partId = req.params.id;
  const { rows: [charge] } = await pool.query('SELECT user_id, status, stripe_payment_intent_id FROM charges WHERE part_id = $1', [partId]);
  const { rows: [strike] } = await pool.query('SELECT user_id FROM strikes WHERE part_id = $1', [partId]);
  const userId = (charge && charge.user_id) || (strike && strike.user_id);
  if (!userId) { res.status(404).json({ error: 'No overtime on record for that shift.' }); return; }

  if (charge && charge.status === 'succeeded' && charge.stripe_payment_intent_id) {
    await stripe.refunds.create({ payment_intent: charge.stripe_payment_intent_id }, { idempotencyKey: `reverse-${partId}` });
  }
  await store.tx(async (db) => {
    await db.query(`UPDATE charges SET status = CASE WHEN status = 'succeeded' THEN 'refunded' ELSE status END WHERE part_id = $1`, [partId]);
    await db.query('UPDATE strikes SET cleared_at = now() WHERE part_id = $1 AND cleared_at IS NULL', [partId]);
    await db.query(`UPDATE parts SET review_status = 'reversed' WHERE id = $1`, [partId]);
    await db.query(
      `UPDATE users SET status = 'active'
        WHERE id = $1 AND status IN ('banned', 'payment_due')
          AND (SELECT count(*) FROM strikes WHERE user_id = $1 AND cleared_at IS NULL) < $2`,
      [userId, rules.STRIKES_TO_BAN],
    );
    await db.query(`INSERT INTO owner_actions (owner_id, action, target) VALUES ($1, 'reverse_overtime', $2)`, [req.user.id, partId]);
  });
  res.json({ reversed: true });
}));

app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  console.error(err);
  res.status(500).json({ error: 'Something went wrong.' });
});

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`API listening on ${port}`));
