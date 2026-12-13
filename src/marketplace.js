'use strict';

// The marketplace routes: browsing suites (public), and everything a business owner does to list
// and run a suite (signed in). Money rules in one place:
//   * Professionals pay Side Chair, and the money is sent on to the business owner's Stripe account.
//   * The owner pays Side Chair a monthly subscription. There is no cut of each booking.
//   * A suite is bookable only while it is published, paid out-ready and subscribed (suites.js).

const suitesLib = require('./suites');
const profileRules = require('./profile');
const geo = require('./geo');

const SUITE_SQL = `SELECT s.*, u.is_owner AS owner_is_admin, u.name AS owner_name
                     FROM suites s JOIN users u ON u.id = s.owner_id`;

function toSuite(row) {
  return {
    ...suitesLib.fromRow(row),
    subscriptionId: row.subscription_id,
    ownerIsAdmin: row.owner_is_admin,
    ownerName: row.owner_name,
  };
}

// One suite by id. Returns null when there is none.
async function loadSuite(pool, id) {
  const { rows } = await pool.query(`${SUITE_SQL} WHERE s.id = $1`, [id]);
  return rows.length ? toSuite(rows[0]) : null;
}

async function photoIdsFor(pool, suiteId) {
  const { rows } = await pool.query('SELECT id FROM suite_photos WHERE suite_id = $1 ORDER BY position, created_at', [suiteId]);
  return rows.map((row) => row.id);
}

const escapeLike = (value) => String(value).replace(/[\\%_]/g, (c) => `\\${c}`);

// ---------- Public: anyone can browse ----------

function registerPublicRoutes(app, { pool, wrap, isUuid, geocoder }) {
  // Live suites only. Filters: ?q= (name, city or ZIP), ?state=TX, ?type=salon|suite.
  // Near me: ?zip=33460 or ?lat=..&lng=.. with ?radius=25 (miles, 1 to 200, or "any"). Results are
  // sorted nearest first and carry distanceMiles. Coordinates themselves are never sent out.
  app.get('/api/marketplace/suites', wrap(async (req, res) => {
    const q = String(req.query.q || '').trim().slice(0, 60);
    const state = String(req.query.state || '').trim().toUpperCase().slice(0, 2);
    const type = ['salon', 'suite'].includes(req.query.type) ? req.query.type : null;

    let origin = null;
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    if (req.query.lat !== undefined && req.query.lng !== undefined && geo.validPoint(lat, lng)) origin = { lat, lng };
    else if (/^\d{5}$/.test(String(req.query.zip || '').trim())) {
      origin = geocoder ? await geocoder.geocodeZip(String(req.query.zip).trim()) : null;
      if (!origin) { res.status(503).json({ error: 'We could not look up that ZIP code right now. Try the city name, or try again in a moment.' }); return; }
    }
    const radiusRaw = String(req.query.radius || '25');
    const radius = radiusRaw === 'any' ? null : Math.min(200, Math.max(1, Number(radiusRaw) || 25));

    const { rows } = await pool.query(
      `SELECT s.*, (SELECT array_agg(ph.id ORDER BY ph.position, ph.created_at) FROM suite_photos ph WHERE ph.suite_id = s.id) AS photo_ids
         FROM live_suites s
        WHERE ($1::text IS NULL OR s.name ILIKE $1 OR s.city ILIKE $1 OR s.zip LIKE $2)
          AND ($3::text IS NULL OR s.state = $3)
          AND ($4::text IS NULL OR s.venue_type = $4)
        ORDER BY s.name
        LIMIT 500`,
      [q ? `%${escapeLike(q)}%` : null, q ? `${escapeLike(q)}%` : null, /^[A-Z]{2}$/.test(state) ? state : null, type],
    );

    let list = rows.map((row) => {
      const suite = suitesLib.fromRow(row);
      let distance = null;
      if (origin && suite.latitude != null && suite.longitude != null) distance = geo.haversineMiles(origin, { lat: suite.latitude, lng: suite.longitude });
      return { row, suite, distance };
    });
    if (origin) {
      // Suites we could not place on the map are left out of a distance search.
      list = list.filter((x) => x.distance !== null && (radius === null || x.distance <= radius));
      list.sort((a, b) => a.distance - b.distance);
    }
    res.json({
      searchedNear: Boolean(origin),
      suites: list.slice(0, 60).map((x) => suitesLib.publicView(x.suite, {
        photoIds: x.row.photo_ids || [],
        distanceMiles: x.distance === null ? null : Math.round(x.distance * 10) / 10,
      })),
    });
  }));

  app.get('/api/marketplace/suites/:key', wrap(async (req, res) => {
    const key = String(req.params.key);
    const { rows } = await pool.query(
      `SELECT s.*, (SELECT array_agg(ph.id ORDER BY ph.position, ph.created_at) FROM suite_photos ph WHERE ph.suite_id = s.id) AS photo_ids
         FROM live_suites s WHERE s.id::text = $1 OR s.slug = $1`,
      [key],
    );
    if (!rows.length) { res.status(404).json({ error: 'That suite is not available.' }); return; }
    res.json({ suite: suitesLib.publicView(suitesLib.fromRow(rows[0]), { photoIds: rows[0].photo_ids || [] }) });
  }));

  // Marketing photos. Anyone with the (unguessable) link can see them.
  app.get('/api/marketplace/photos/:id', wrap(async (req, res) => {
    if (!isUuid(req.params.id)) { res.status(404).end(); return; }
    const { rows } = await pool.query('SELECT content_type, bytes FROM suite_photos WHERE id = $1', [req.params.id]);
    if (!rows.length) { res.status(404).end(); return; }
    res.setHeader('Content-Type', rows[0].content_type);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.send(rows[0].bytes);
  }));
}

// ---------- Signed in: business owners and the platform admin ----------

function registerPrivateRoutes(app, deps) {
  const { pool, store, payments, wrap, isUuid, ensureCustomer, config, express, geocoder } = deps;

  // Finds the suite's coordinates from its address so professionals can search by distance.
  // Best effort: if the lookup fails the suite still saves, it just will not show up in distance search.
  async function locate(suiteId, value) {
    const point = geocoder ? await geocoder.geocodeAddress(value) : null;
    await pool.query('UPDATE suites SET latitude = $2, longitude = $3 WHERE id = $1', [suiteId, point ? point.lat : null, point ? point.lng : null]);
  }
  const subscriptionRequired = true;

  // Loads :suiteId and lets the suite's owner (or the platform admin) through. Everyone else gets
  // "not found", so nobody can find out which suites exist.
  async function manageGuard(req, res, next) {
    try {
      if (!isUuid(req.params.suiteId)) { res.status(404).json({ error: 'Not found.' }); return; }
      const suite = await loadSuite(pool, req.params.suiteId);
      if (!suite || (suite.ownerId !== req.user.id && !req.user.isOwner)) { res.status(404).json({ error: 'Not found.' }); return; }
      req.suite = suite;
      next();
    } catch (err) {
      next(err);
    }
  }

  async function ownerResponse(suite) {
    return suitesLib.ownerView(suite, { photoIds: await photoIdsFor(pool, suite.id), subscriptionRequired });
  }

  async function audit(ownerId, suiteId, action, target) {
    await pool.query('INSERT INTO owner_actions (owner_id, suite_id, action, target) VALUES ($1, $2, $3, $4)', [ownerId, suiteId, action, String(target)]);
  }

  const columns = (v) => [v.name, v.description, v.addressLine, v.city, v.state, v.zip, v.timezone, v.contactEmail, v.chairCount,
    JSON.stringify(v.slots), JSON.stringify(v.prices), v.overtimeCents, v.graceMinutes, v.strikesToBan, v.fullRefundHours,
    v.lateRefundPercent, v.requireInsurance, v.requireLicense, v.houseRules, v.venueType];

  // ----- Create and list -----

  app.post('/api/suites', wrap(async (req, res) => {
    const body = req.body || {};
    if (body.agreeToOwnerTerms !== true) { res.status(400).json({ error: 'Agree to the business owner terms to list your suite.' }); return; }
    if (req.user.status !== 'active') { res.status(403).json({ error: 'Your account cannot list a suite right now.' }); return; }
    // Only business owner accounts (and the platform admin) can list. Professional accounts rent chairs.
    if (req.user.accountType !== 'owner' && !req.user.isOwner) {
      res.status(403).json({ error: 'Only business owner accounts can list a suite. Professional accounts are for renting chairs.' });
      return;
    }
    const { value, error } = suitesLib.validateSuite(body);
    if (error) { res.status(400).json({ error }); return; }
    const { rows: [count] } = await pool.query('SELECT count(*)::int AS n FROM suites WHERE owner_id = $1', [req.user.id]);
    if (count.n >= 5 && !req.user.isOwner) { res.status(409).json({ error: 'You can list up to 5 suites. Email us if you need more.' }); return; }

    const base = suitesLib.slugify(value.name);
    let created = null;
    for (let attempt = 0; attempt < 6 && !created; attempt += 1) {
      const slug = attempt === 0 ? base : `${base}-${Math.random().toString(36).slice(2, 6)}`;
      try {
        const { rows } = await pool.query(
          `INSERT INTO suites (owner_id, slug, name, description, address_line, city, state, zip, timezone, contact_email, chair_count,
                               slots, prices, overtime_cents, grace_minutes, strikes_to_ban, full_refund_hours, late_refund_percent,
                               require_insurance, require_license, house_rules, venue_type)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::jsonb, $14, $15, $16, $17, $18, $19, $20, $21, $22)
           RETURNING id`,
          [req.user.id, slug, ...columns(value)],
        );
        created = rows[0];
      } catch (err) {
        if (err.code !== '23505') throw err; // a taken web address: try another
      }
    }
    if (!created) { res.status(500).json({ error: 'Could not pick a web address for that suite. Try a different name.' }); return; }
    await locate(created.id, value);
    await audit(req.user.id, created.id, 'create_suite', created.id);
    await audit(req.user.id, created.id, 'accept_owner_terms', 'v1');
    res.status(201).json({ suite: await ownerResponse(await loadSuite(pool, created.id)) });
  }));

  app.get('/api/suites/mine', wrap(async (req, res) => {
    const { rows } = await pool.query(`${SUITE_SQL} WHERE s.owner_id = $1 ORDER BY s.created_at`, [req.user.id]);
    const out = [];
    for (const row of rows) out.push(await ownerResponse(toSuite(row)));
    res.json({ suites: out });
  }));

  app.get('/api/suites/:suiteId', manageGuard, wrap(async (req, res) => {
    res.json({ suite: await ownerResponse(req.suite) });
  }));

  // ----- Edit -----

  app.put('/api/suites/:suiteId', manageGuard, wrap(async (req, res) => {
    const { value, error } = suitesLib.validateSuite(req.body || {});
    if (error) { res.status(400).json({ error }); return; }
    // Taking chairs away is only allowed when nobody has booked the ones that would go.
    const { rows: [blocked] } = await pool.query(
      `SELECT count(*)::int AS n FROM part_chairs pc JOIN parts p ON p.id = pc.part_id
        WHERE pc.suite_id = $1 AND pc.chair > $2 AND p.ends_at > now()`,
      [req.suite.id, value.chairCount],
    );
    if (blocked.n) { res.status(409).json({ error: 'Someone has booked a chair you are trying to remove. Cancel or wait for those bookings first.' }); return; }
    await pool.query(
      `UPDATE suites SET name = $2, description = $3, address_line = $4, city = $5, state = $6, zip = $7, timezone = $8, contact_email = $9,
                         chair_count = $10, slots = $11::jsonb, prices = $12::jsonb, overtime_cents = $13, grace_minutes = $14,
                         strikes_to_ban = $15, full_refund_hours = $16, late_refund_percent = $17, require_insurance = $18,
                         require_license = $19, house_rules = $20, venue_type = $21, updated_at = now()
        WHERE id = $1`,
      [req.suite.id, ...columns(value)],
    );
    const s0 = req.suite;
    if (s0.latitude == null || s0.addressLine !== value.addressLine || s0.city !== value.city || s0.state !== value.state || s0.zip !== value.zip) await locate(req.suite.id, value);
    await audit(req.user.id, req.suite.id, 'edit_suite', req.suite.id);
    // A different number of chairs can mean a different monthly fee. Move a running subscription to it.
    const newFee = suitesLib.subscriptionCents(value.chairCount);
    let billingNote = null;
    if (req.suite.subscriptionId && !req.suite.comped && ['active', 'trialing'].includes(req.suite.subscriptionStatus)
        && newFee !== suitesLib.subscriptionCents(req.suite.chairCount)) {
      try {
        await payments.updateSubscriptionAmount({ subscriptionId: req.suite.subscriptionId, amountCents: newFee });
      } catch (err) {
        console.error('could not move subscription to new price', req.suite.id, err.message);
        billingNote = 'Your suite was saved, but we could not update your monthly fee yet. Email support so it is fixed.';
      }
    }
    res.json({ suite: await ownerResponse(await loadSuite(pool, req.suite.id)), billingNote });
  }));

  // ----- Photos -----

  app.post('/api/suites/:suiteId/photos', manageGuard, express.raw({ type: () => true, limit: suitesLib.MAX_PHOTO_BYTES }), wrap(async (req, res) => {
    const bytes = req.body;
    const contentType = suitesLib.sniffImage(bytes);
    if (!Buffer.isBuffer(bytes) || !bytes.length || !contentType) { res.status(400).json({ error: 'Upload a JPG or PNG photo (up to 4 MB).' }); return; }
    const { rows: [count] } = await pool.query('SELECT count(*)::int AS n, COALESCE(max(position), 0) AS last FROM suite_photos WHERE suite_id = $1', [req.suite.id]);
    if (count.n >= suitesLib.MAX_PHOTOS) { res.status(409).json({ error: `A suite can have up to ${suitesLib.MAX_PHOTOS} photos.` }); return; }
    const caption = String(req.headers['x-caption'] || '').slice(0, 100).replace(/[\r\n]/g, ' ');
    const { rows: [photo] } = await pool.query(
      'INSERT INTO suite_photos (suite_id, position, caption, content_type, bytes) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      [req.suite.id, Number(count.last) + 1, caption, contentType, bytes],
    );
    res.status(201).json({ id: photo.id });
  }));

  app.delete('/api/suites/:suiteId/photos/:photoId', manageGuard, wrap(async (req, res) => {
    if (!isUuid(req.params.photoId)) { res.status(404).json({ error: 'Not found.' }); return; }
    const { rowCount } = await pool.query('DELETE FROM suite_photos WHERE id = $1 AND suite_id = $2', [req.params.photoId, req.suite.id]);
    if (!rowCount) { res.status(404).json({ error: 'Not found.' }); return; }
    res.json({ deleted: true });
  }));

  // ----- Getting paid: Stripe Connect -----

  // Starts or resumes Stripe's own onboarding page (bank account, identity). The owner never
  // types those details into Side Chair.
  app.post('/api/suites/:suiteId/connect', manageGuard, wrap(async (req, res) => {
    let accountId = req.suite.stripeAccountId;
    if (!accountId) {
      const { rows: [owner] } = await pool.query('SELECT email FROM users WHERE id = $1', [req.suite.ownerId]);
      const account = await payments.createConnectAccount({ suiteId: req.suite.id, email: (owner && owner.email) || req.suite.contactEmail, name: req.suite.name });
      accountId = account.id;
      await pool.query('UPDATE suites SET stripe_account_id = $2 WHERE id = $1 AND stripe_account_id IS NULL', [req.suite.id, accountId]);
    }
    const link = await payments.createOnboardingLink({
      accountId,
      refreshUrl: `${config.appUrl}/?owner=${req.suite.id}&connect=refresh`,
      returnUrl: `${config.appUrl}/?owner=${req.suite.id}&connect=return`,
    });
    res.json({ url: link.url });
  }));

  // Asks Stripe whether the owner can be paid yet. Called when they come back from onboarding.
  app.post('/api/suites/:suiteId/connect/refresh', manageGuard, wrap(async (req, res) => {
    if (!req.suite.stripeAccountId) { res.json({ suite: await ownerResponse(req.suite) }); return; }
    const status = await payments.getAccountStatus(req.suite.stripeAccountId);
    await pool.query('UPDATE suites SET payouts_enabled = $2 WHERE id = $1', [req.suite.id, status.payoutsEnabled]);
    res.json({ suite: await ownerResponse(await loadSuite(pool, req.suite.id)) });
  }));

  // ----- Paying Side Chair: the monthly subscription -----

  app.post('/api/suites/:suiteId/subscribe', manageGuard, wrap(async (req, res) => {
    if (!subscriptionRequired) { res.status(503).json({ error: 'Subscriptions are not turned on yet.' }); return; }
    if (['active', 'trialing'].includes(req.suite.subscriptionStatus)) { res.status(409).json({ error: 'This suite already has an active subscription.' }); return; }
    const customerId = await ensureCustomer(req.suite.ownerId);
    const session = await payments.createSubscriptionCheckout({
      suiteId: req.suite.id,
      customerId,
      amountCents: suitesLib.subscriptionCents(req.suite.chairCount),
      trialDays: config.trialDays,
      successUrl: `${config.appUrl}/?owner=${req.suite.id}&subscribed=1`,
      cancelUrl: `${config.appUrl}/?owner=${req.suite.id}`,
    });
    res.json({ url: session.url });
  }));

  // Stripe's page for updating the card, seeing invoices or cancelling.
  app.post('/api/suites/:suiteId/billing-portal', manageGuard, wrap(async (req, res) => {
    const customerId = await ensureCustomer(req.suite.ownerId);
    const portal = await payments.createBillingPortal({ customerId, returnUrl: `${config.appUrl}/?owner=${req.suite.id}` });
    res.json({ url: portal.url });
  }));

  // ----- Going live -----

  app.post('/api/suites/:suiteId/publish', manageGuard, wrap(async (req, res) => {
    if (req.suite.status === 'suspended') { res.status(403).json({ error: 'This suite was suspended. Email support to ask about it.' }); return; }
    const photoIds = await photoIdsFor(pool, req.suite.id);
    const todo = suitesLib.launchChecklist(req.suite, { photoCount: photoIds.length, subscriptionRequired });
    if (todo.length) { res.status(409).json({ error: 'A few things are left before you can go live.', checklist: todo }); return; }
    await pool.query(`UPDATE suites SET status = 'active', updated_at = now() WHERE id = $1`, [req.suite.id]);
    await audit(req.user.id, req.suite.id, 'publish_suite', req.suite.id);
    res.json({ suite: await ownerResponse(await loadSuite(pool, req.suite.id)) });
  }));

  // Hides the suite from new bookings. Bookings already paid stay as they are.
  app.post('/api/suites/:suiteId/pause', manageGuard, wrap(async (req, res) => {
    if (req.suite.status === 'suspended') { res.status(403).json({ error: 'This suite was suspended. Email support to ask about it.' }); return; }
    await pool.query(`UPDATE suites SET status = 'paused', updated_at = now() WHERE id = $1`, [req.suite.id]);
    await audit(req.user.id, req.suite.id, 'pause_suite', req.suite.id);
    res.json({ suite: await ownerResponse(await loadSuite(pool, req.suite.id)) });
  }));

  // ----- Running the suite -----

  // Everything the owner needs at a glance: each professional who has booked, their documents and
  // strikes here, upcoming paid bookings, and a flag on any booking that is paid but not safe
  // (a missing document this suite asks for, or a card that did not save so overtime cannot be charged).
  app.get('/api/suites/:suiteId/overview', manageGuard, wrap(async (req, res) => {
    const suite = req.suite;
    const { rows: members } = await pool.query(
      `SELECT u.id, u.name, u.email, u.phone, u.braiding_only, COALESCE(m.status, 'active') AS status,
              COALESCE((SELECT array_agg(kind) FROM documents d WHERE d.user_id = u.id), '{}') AS doc_kinds,
              (SELECT count(*) FROM strikes st WHERE st.user_id = u.id AND st.suite_id = $1 AND st.cleared_at IS NULL)::int AS strikes
         FROM users u
         LEFT JOIN suite_members m ON m.suite_id = $1 AND m.user_id = u.id
        WHERE u.id IN (SELECT r.user_id FROM reservations r WHERE r.suite_id = $1)
        ORDER BY u.name`,
      [suite.id],
    );
    const { rows: bookings } = await pool.query(
      `SELECT p.id, r.user_id, to_char(r.service_date, 'YYYY-MM-DD') AS service_date, p.kind, p.chair_count, p.starts_at, p.ends_at, p.price_cents,
              p.payment_status, p.card_saved, p.review_status, p.checkout_at,
              (SELECT array_agg(pc.chair ORDER BY pc.chair) FROM part_chairs pc WHERE pc.part_id = p.id) AS chairs
         FROM parts p JOIN reservations r ON r.id = p.reservation_id
        WHERE r.suite_id = $1 AND p.payment_status = 'paid' AND p.ends_at > now() - interval '3 days'
        ORDER BY p.starts_at`,
      [suite.id],
    );
    const byId = new Map(members.map((m) => [m.id, m]));
    const needs = { requireInsurance: suite.requireInsurance, requireLicense: suite.requireLicense };
    const flagged = bookings.map((b) => {
      const m = byId.get(b.user_id);
      const missing = m ? profileRules.missingDocs({ braidingOnly: m.braiding_only }, m.doc_kinds, needs) : [];
      const reasons = [];
      if (missing.length) reasons.push(`missing ${missing.join(' and ')}`);
      if (b.card_saved !== true && suite.overtimeCents > 0) reasons.push('card not saved, overtime cannot be charged');
      return { ...b, name: m && m.name, reasons };
    });
    const { rows: charges } = await pool.query(
      `SELECT c.part_id, c.status, c.amount_cents, c.created_at, u.name
         FROM charges c
         JOIN users u ON u.id = c.user_id
         JOIN parts p ON p.id = c.part_id
         JOIN reservations r ON r.id = p.reservation_id
        WHERE r.suite_id = $1
        ORDER BY c.created_at DESC LIMIT 50`,
      [suite.id],
    );
    res.json({
      charges,
      users: members.map((m) => ({ id: m.id, name: m.name, email: m.email, phone: m.phone, status: m.status, braidingOnly: m.braiding_only, docKinds: m.doc_kinds, strikes: m.strikes })),
      bookings: flagged,
      needsAttention: flagged.filter((b) => b.reasons.length && new Date(b.ends_at) > new Date()),
    });
  }));

  // Hold or ban a professional at THIS suite. resetStrikes clears their strikes here. Never touches
  // their standing at any other suite.
  app.put('/api/suites/:suiteId/members/:userId/status', manageGuard, wrap(async (req, res) => {
    const { status, resetStrikes } = req.body || {};
    if (!['active', 'banned', 'payment_due'].includes(status)) { res.status(400).json({ error: 'Status must be active, banned or payment_due.' }); return; }
    if (!isUuid(req.params.userId)) { res.status(404).json({ error: 'Not found.' }); return; }
    const { rowCount } = await pool.query('SELECT 1 FROM reservations WHERE suite_id = $1 AND user_id = $2 LIMIT 1', [req.suite.id, req.params.userId]);
    if (!rowCount) { res.status(404).json({ error: 'That professional has not booked here.' }); return; }
    await store.tx(async (db) => {
      await db.query(
        `INSERT INTO suite_members (suite_id, user_id, status) VALUES ($1, $2, $3)
         ON CONFLICT (suite_id, user_id) DO UPDATE SET status = EXCLUDED.status`,
        [req.suite.id, req.params.userId, status],
      );
      if (resetStrikes) await db.query('UPDATE strikes SET cleared_at = now() WHERE suite_id = $1 AND user_id = $2 AND cleared_at IS NULL', [req.suite.id, req.params.userId]);
      await db.query(
        'INSERT INTO owner_actions (owner_id, suite_id, action, target) VALUES ($1, $2, $3, $4)',
        [req.user.id, req.suite.id, 'set_status', `${req.params.userId}:${status}${resetStrikes ? ':reset_strikes' : ''}`],
      );
    });
    res.json({ status });
  }));

  // Reverse an overtime charge at this suite: refund the card (and take it back from the suite's
  // payout), clear the strike, and lift a ban or hold that came from it.
  app.post('/api/suites/:suiteId/parts/:id/reverse', manageGuard, wrap(async (req, res) => {
    if (!isUuid(req.params.id)) { res.status(404).json({ error: 'Not found.' }); return; }
    const partId = req.params.id;
    const { rows: [mine] } = await pool.query(
      'SELECT 1 FROM parts p JOIN reservations r ON r.id = p.reservation_id WHERE p.id = $1 AND r.suite_id = $2',
      [partId, req.suite.id],
    );
    if (!mine) { res.status(404).json({ error: 'No overtime on record for that shift.' }); return; }
    const { rows: [charge] } = await pool.query('SELECT user_id, status, stripe_payment_intent_id FROM charges WHERE part_id = $1', [partId]);
    const { rows: [strike] } = await pool.query('SELECT user_id FROM strikes WHERE part_id = $1', [partId]);
    const userId = (charge && charge.user_id) || (strike && strike.user_id);
    if (!userId) { res.status(404).json({ error: 'No overtime on record for that shift.' }); return; }

    if (charge && charge.status === 'succeeded' && charge.stripe_payment_intent_id) {
      await payments.refundOvertime({ paymentIntentId: charge.stripe_payment_intent_id, partId, reverseTransfer: Boolean(req.suite.stripeAccountId) });
    }
    await store.tx(async (db) => {
      await db.query(`UPDATE charges SET status = CASE WHEN status = 'succeeded' THEN 'refunded' ELSE status END WHERE part_id = $1`, [partId]);
      await db.query('UPDATE strikes SET cleared_at = now() WHERE part_id = $1 AND cleared_at IS NULL', [partId]);
      await db.query(`UPDATE parts SET review_status = 'reversed' WHERE id = $1`, [partId]);
      await db.query(
        `UPDATE suite_members SET status = 'active'
          WHERE suite_id = $1 AND user_id = $2 AND status IN ('banned', 'payment_due')
            AND (SELECT count(*) FROM strikes WHERE suite_id = $1 AND user_id = $2 AND cleared_at IS NULL) < $3`,
        [req.suite.id, userId, req.suite.strikesToBan],
      );
      await db.query('INSERT INTO owner_actions (owner_id, suite_id, action, target) VALUES ($1, $2, $3, $4)', [req.user.id, req.suite.id, 'reverse_overtime', partId]);
    });
    res.json({ reversed: true });
  }));

  // ---------- Platform admin ----------

  const adminOnly = (req, res, next) => {
    if (!req.user.isOwner) { res.status(404).json({ error: 'Not found.' }); return; }
    next();
  };

  app.get('/api/admin/suites', adminOnly, wrap(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT s.id, s.slug, s.name, s.city, s.state, s.status, s.payouts_enabled, s.subscription_status, s.comped, s.created_at,
              u.name AS owner_name, u.phone AS owner_phone
         FROM suites s JOIN users u ON u.id = s.owner_id ORDER BY s.created_at DESC LIMIT 200`,
    );
    res.json({ suites: rows });
  }));

  // Suspend a suite, restore it, or waive its subscription.
  app.put('/api/admin/suites/:id', adminOnly, wrap(async (req, res) => {
    if (!isUuid(req.params.id)) { res.status(404).json({ error: 'Not found.' }); return; }
    const { status, comped } = req.body || {};
    if (status !== undefined && !['draft', 'active', 'paused', 'suspended'].includes(status)) { res.status(400).json({ error: 'Unknown status.' }); return; }
    if (comped !== undefined && typeof comped !== 'boolean') { res.status(400).json({ error: 'comped must be true or false.' }); return; }
    const { rowCount } = await pool.query(
      `UPDATE suites SET status = COALESCE($2, status), comped = COALESCE($3, comped), updated_at = now() WHERE id = $1`,
      [req.params.id, status === undefined ? null : status, comped === undefined ? null : comped],
    );
    if (!rowCount) { res.status(404).json({ error: 'Not found.' }); return; }
    await audit(req.user.id, req.params.id, 'admin_set_suite', JSON.stringify({ status, comped }));
    res.json({ updated: true });
  }));

  // A platform-wide hold or ban. It blocks every suite. Business owners cannot do this.
  app.put('/api/admin/users/:id/status', adminOnly, wrap(async (req, res) => {
    const { status } = req.body || {};
    if (!['active', 'banned', 'payment_due'].includes(status)) { res.status(400).json({ error: 'Status must be active, banned or payment_due.' }); return; }
    if (!isUuid(req.params.id)) { res.status(404).json({ error: 'Not found.' }); return; }
    const { rowCount } = await pool.query('UPDATE users SET status = $2 WHERE id = $1 AND NOT is_owner', [req.params.id, status]);
    if (!rowCount) { res.status(404).json({ error: 'Not found.' }); return; }
    await audit(req.user.id, null, 'admin_set_user_status', `${req.params.id}:${status}`);
    res.json({ status });
  }));
}

module.exports = { registerPublicRoutes, registerPrivateRoutes, loadSuite, toSuite, photoIdsFor };
