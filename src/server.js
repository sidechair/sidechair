'use strict';

// HTTP API for Side Chair: the marketplace of suites, booking and payment, and each suite
// owner's dashboard. Start with: npm start

const path = require('node:path');
const express = require('express');
const { Pool } = require('pg');
const Stripe = require('stripe');
const twilio = require('twilio');
const { createStore } = require('./store.pg');
const { makeAuthenticate, makeSameOriginGuard } = require('./auth');
const login = require('./login');
const profileRules = require('./profile');
const rules = require('./rules');
const suitesLib = require('./suites');
const marketplace = require('./marketplace');
const { makeGeocoder } = require('./geo');
const { makeStripePayments, makeTwilioSms } = require('./clients');

const REQUIRED = ['DATABASE_URL', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'APP_URL', 'SESSION_SECRET', 'OWNER_PHONE', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER'];
const missingSettings = REQUIRED.filter((name) => !process.env[name]);
if (missingSettings.length) throw new Error(`Missing settings: ${missingSettings.join(', ')}`);

// Optional setting. SUITE_TRIAL_DAYS gives new suite subscriptions a free trial. The monthly fee
// itself is set by chair count in src/suites.js (subscriptionCents). Professionals are never charged.
const config = {
  appUrl: process.env.APP_URL,
  trialDays: Number(process.env.SUITE_TRIAL_DAYS) || 0,
};
const WEBHOOK_SECRETS = [process.env.STRIPE_WEBHOOK_SECRET, process.env.STRIPE_CONNECT_WEBHOOK_SECRET].filter(Boolean);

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
        RETURNING ends_at, terms`,
      [partId],
    );
    if (!rows.length) return false;
    for (const job of rules.reminderSchedule(rows[0].ends_at, new Date(), rows[0].terms.graceMinutes)) {
      await db.query(
        'INSERT INTO reminder_jobs (part_id, kind, run_at) VALUES ($1, $2, $3) ON CONFLICT (part_id, kind) DO NOTHING',
        [partId, job.kind, job.runAt],
      );
    }
    return true;
  });
}

// A text saying the booking is confirmed. A failed text never undoes a paid booking.
async function sendConfirmationText(partId) {
  try {
    const { rows: [row] } = await pool.query(
      `SELECT p.starts_at, p.ends_at, p.terms, u.phone, u.sms_consent_at,
              su.name, su.address_line, su.city, su.state, su.zip, su.timezone,
              (SELECT array_agg(pc.chair ORDER BY pc.chair) FROM part_chairs pc WHERE pc.part_id = p.id) AS chairs
         FROM parts p JOIN reservations r ON r.id = p.reservation_id JOIN users u ON u.id = r.user_id
         JOIN suites su ON su.id = r.suite_id
        WHERE p.id = $1`,
      [partId],
    );
    if (!row || !row.sms_consent_at || !row.chairs) return;
    await sms.send(row.phone, rules.confirmationText({
      startsAt: row.starts_at,
      endsAt: row.ends_at,
      chairs: row.chairs,
      address: `${row.address_line}, ${row.city}, ${row.state} ${row.zip}`,
      tz: row.timezone,
      suiteName: row.name,
      overtimeCents: row.terms.overtimeCents,
      graceMinutes: row.terms.graceMinutes,
    }));
  } catch (err) {
    console.error('Could not text the confirmation', partId, err);
  }
}

// Stripe needs the raw request body to check its signature, so this route comes before
// express.json() and before sign-in.
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), wrap(async (req, res) => {
  // Stripe signs platform events and connected-account events with two different secrets.
  let event = null;
  for (const secret of WEBHOOK_SECRETS) {
    try {
      event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], secret);
      break;
    } catch (err) { /* try the next secret */ }
  }
  if (!event) {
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
          await stripe.refunds.create(
            { payment_intent: intent.id, ...(intent.transfer_data && intent.transfer_data.destination ? { reverse_transfer: true } : {}) },
            { idempotencyKey: `late-pay-${intent.id}` },
          );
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
    // A business owner finished (or changed) their Stripe onboarding: can they be paid yet?
    case 'account.updated': {
      const account = event.data.object;
      const ready = Boolean(account.details_submitted && account.payouts_enabled && account.capabilities && account.capabilities.transfers === 'active');
      await pool.query('UPDATE suites SET payouts_enabled = $2 WHERE stripe_account_id = $1', [account.id, ready]);
      break;
    }
    // The monthly Side Chair subscription: started, renewed, past due, or cancelled.
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted': {
      const sub = event.data.object;
      const suiteId = sub.metadata && sub.metadata.suite_id;
      if (isUuid(suiteId)) {
        await pool.query('UPDATE suites SET subscription_id = $2, subscription_status = $3 WHERE id = $1', [suiteId, sub.id, sub.status]);
      }
      break;
    }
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
  const { phone, code, name, email, accountType } = req.body || {};
  const result = await login.verifyCode({ store, phone, code, name, email, accountType, secret: process.env.SESSION_SECRET, ownerPhone: process.env.OWNER_PHONE });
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

const geocoder = makeGeocoder(fetch);
const deps = { pool, store, payments, geocoder, wrap, isUuid, config, express, ensureCustomer: (userId) => ensureCustomer(userId) };
marketplace.registerPublicRoutes(app, deps);

app.use('/api', authenticate);

// Who am I, and what is still missing before I can book.
app.get('/api/me', wrap(async (req, res) => {
  const me = await store.getProfile(req.user.id);
  if (!me) { res.status(404).json({ error: 'Account not found.' }); return; }
  // Standing at each suite they have booked (strikes are counted per suite), and the suites they own.
  const { rows: standing } = await pool.query(
    `SELECT s.id, s.name, COALESCE(m.status, 'active') AS status,
            (SELECT count(*) FROM strikes st WHERE st.user_id = $1 AND st.suite_id = s.id AND st.cleared_at IS NULL)::int AS strikes
       FROM suites s LEFT JOIN suite_members m ON m.suite_id = s.id AND m.user_id = $1
      WHERE s.id IN (SELECT suite_id FROM reservations WHERE user_id = $1)
      ORDER BY s.name`,
    [req.user.id],
  );
  const { rows: owned } = await pool.query('SELECT id, name, status FROM suites WHERE owner_id = $1 ORDER BY created_at', [req.user.id]);
  res.json({ ...me, isAdmin: me.isOwner, standing, ownedSuites: owned });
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

// Only the person who uploaded it, the owner of a suite they booked at, or the platform admin can open a document.
app.get('/api/documents/:userId/:kind', wrap(async (req, res) => {
  const { userId, kind } = req.params;
  if (!isUuid(userId) || !profileRules.DOC_KINDS.includes(kind)) { res.status(404).json({ error: 'Not found.' }); return; }
  if (!req.user.isOwner && req.user.id !== userId) {
    // A business owner may open the documents of professionals who have booked at their suite.
    const { rowCount } = await pool.query(
      `SELECT 1 FROM reservations r JOIN suites s ON s.id = r.suite_id WHERE r.user_id = $1 AND s.owner_id = $2 LIMIT 1`,
      [userId, req.user.id],
    );
    if (!rowCount) { res.status(403).json({ error: 'Not allowed.' }); return; }
  }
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

// Which chairs are taken at one suite between two dates (at most 62 days). Shows times only, never
// names, and marks the caller's own bookings. An unpaid hold counts as taken until it runs out.
app.get('/api/suites/:suiteId/availability', wrap(async (req, res) => {
  if (!isUuid(req.params.suiteId)) { res.status(404).json({ error: 'Not found.' }); return; }
  const from = String(req.query.from || '');
  const to = String(req.query.to || from);
  const isDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value);
  if (!isDate(from) || !isDate(to) || to < from || (Date.parse(to) - Date.parse(from)) / 86400000 > 62) {
    res.status(400).json({ error: 'Ask for a range of 62 days or less.' });
    return;
  }
  const suite = await marketplace.loadSuite(pool, req.params.suiteId);
  if (!suite || (!suitesLib.isBookable(suite) && suite.ownerId !== req.user.id && !req.user.isOwner)) {
    res.status(404).json({ error: 'That suite is not available.' });
    return;
  }
  const { rows } = await pool.query(
    `SELECT pc.chair, p.starts_at, p.ends_at, (r.user_id = $4) AS mine
       FROM part_chairs pc
       JOIN parts p ON p.id = pc.part_id
       JOIN reservations r ON r.id = p.reservation_id
      WHERE pc.suite_id = $1 AND r.service_date BETWEEN $2 AND $3
        AND NOT (p.payment_status = 'pending' AND p.hold_expires_at <= now())
      ORDER BY pc.chair, p.starts_at`,
    [suite.id, from, to, req.user.id],
  );
  res.json({ booked: rows.map((row) => ({ chair: row.chair, startsAt: row.starts_at, endsAt: row.ends_at, mine: row.mine })) });
}));

app.get('/api/reservations/mine', wrap(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT p.id, to_char(r.service_date, 'YYYY-MM-DD') AS service_date, p.kind, p.chair_count, p.starts_at, p.ends_at, p.price_cents, p.checkout_at, p.review_status, p.payment_status, p.refund_cents, p.hold_expires_at, p.terms,
            su.id AS suite_id, su.name AS suite_name, su.timezone, su.contact_email,
            CASE WHEN p.payment_status = 'paid' THEN su.address_line || ', ' || su.city || ', ' || su.state || ' ' || su.zip END AS address,
            (SELECT array_agg(pc.chair ORDER BY pc.chair) FROM part_chairs pc WHERE pc.part_id = p.id) AS chairs
       FROM parts p JOIN reservations r ON r.id = p.reservation_id JOIN suites su ON su.id = r.suite_id
      WHERE r.user_id = $1 AND p.ends_at > now() - interval '12 hours'
        AND NOT (p.payment_status = 'pending' AND p.hold_expires_at <= now())
        AND p.payment_status <> 'refunded'
      ORDER BY p.starts_at`,
    [req.user.id],
  );
  res.json({ parts: rows });
}));

// Book a shift or block at one suite and pay for it. Money goes to Side Chair's Stripe and is sent on
// to the business owner. The chairs are held while payment finishes. Adding another shift on the same
// day at the same suite is the same call. payWith is 'saved' (the card on file, the default) or 'new'
// (Stripe's checkout page, which always saves the card for overtime).
app.post('/api/reservations', wrap(async (req, res) => {
  const { suiteId, date, kind, slot, chairs } = req.body || {};
  if (!isUuid(suiteId)) { res.status(400).json({ error: 'Pick a suite first.' }); return; }
  const suite = await marketplace.loadSuite(pool, suiteId);
  if (!suite || !suitesLib.isBookable(suite)) { res.status(404).json({ error: 'That suite is not taking bookings right now.' }); return; }
  // Rent must reach the owner. A suite with no Stripe account is only allowed for the platform's own suite.
  if (!suite.stripeAccountId && !suite.ownerIsAdmin) { res.status(409).json({ error: 'That suite cannot take payments yet.' }); return; }

  const chairList = Array.isArray(chairs) ? [...new Set(chairs.map(Number))].sort((a, b) => a - b) : [];
  if (!chairList.length || chairList.some((chair) => !Number.isInteger(chair) || chair < 1 || chair > suite.chairCount)) {
    res.status(400).json({ error: `Pick chairs between 1 and ${suite.chairCount}.` });
    return;
  }
  let times;
  let price;
  try {
    times = rules.slotTimes(date, kind, Number(slot), suite.timezone, suite.slots);
    price = suitesLib.priceFor(suite, kind, chairList.length);
    if (price === null) throw new Error('not offered');
  } catch (err) {
    res.status(400).json({ error: 'That rental is not available at this suite.' });
    return;
  }
  if (times.endsAt <= new Date()) { res.status(400).json({ error: 'That time has already passed.' }); return; }
  if (times.startsAt.getTime() - Date.now() > 365 * 86400000) { res.status(400).json({ error: 'You can book up to a year ahead.' }); return; }

  const { rows: [user] } = await pool.query(
    `SELECT u.status, u.stripe_customer_id, u.payment_method_id, u.terms_accepted_at, COALESCE(m.status, 'active') AS suite_status
       FROM users u LEFT JOIN suite_members m ON m.suite_id = $2 AND m.user_id = u.id
      WHERE u.id = $1`,
    [req.user.id, suite.id],
  );
  if (!user || user.status !== 'active') { res.status(403).json({ error: 'Your account cannot book right now.' }); return; }
  if (user.suite_status !== 'active') { res.status(403).json({ error: `You cannot book at ${suite.name} right now. Email ${suite.contactEmail} for help.` }); return; }
  if (!user.terms_accepted_at) { res.status(403).json({ error: 'Accept the terms first.' }); return; }
  // Proof of insurance and license come before payment, as far as THIS suite asks for them.
  const me = await store.getProfile(req.user.id);
  const missing = profileRules.missingDocs(me, me.docKinds, { requireInsurance: suite.requireInsurance, requireLicense: suite.requireLicense });
  if (missing.length) {
    res.status(403).json({ error: `Upload your ${missing.map((k) => (k === 'license' ? 'cosmetology license' : 'proof of insurance')).join(' and ')} before booking.`, missing });
    return;
  }
  const { payWith = 'saved' } = req.body || {};
  if (payWith !== 'saved' && payWith !== 'new') { res.status(400).json({ error: 'Pay with the saved card or a new card.' }); return; }
  const useSaved = payWith === 'saved' && Boolean(user.payment_method_id) && Boolean(user.stripe_customer_id);
  const customerId = user.stripe_customer_id || await ensureCustomer(req.user.id);
  const terms = suitesLib.termsFor(suite);

  let part;
  try {
    part = await store.tx(async (db) => {
      const { rows: [reservation] } = await db.query(
        `INSERT INTO reservations (user_id, suite_id, service_date) VALUES ($1, $2, $3)
         ON CONFLICT (user_id, suite_id, service_date) DO UPDATE SET user_id = EXCLUDED.user_id
         RETURNING id`,
        [req.user.id, suite.id, date],
      );
      const { rows: [created] } = await db.query(
        `INSERT INTO parts (reservation_id, kind, chair_count, starts_at, ends_at, price_cents, terms, hold_expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, now() + make_interval(mins => $8)) RETURNING id`,
        [reservation.id, kind, chairList.length, times.startsAt, times.endsAt, price, JSON.stringify(terms), rules.HOLD_MINUTES],
      );
      for (const chair of chairList) {
        await db.query(
          `INSERT INTO part_chairs (part_id, suite_id, chair, during)
           VALUES ($1, $2, $3, tstzrange($4::timestamptz, $5::timestamptz, '[)'))`,
          [created.id, suite.id, chair, times.startsAt, times.endsAt],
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
  const destinationAccountId = suite.stripeAccountId || null;

  if (!useSaved) {
    let session;
    try {
      session = await payments.createCheckoutSession({
        amountCents: price,
        customerId,
        partId: part.id,
        description: `${suite.name} chair rental, ${date}`,
        successUrl: `${process.env.APP_URL}/?paid=${part.id}`,
        cancelUrl: `${process.env.APP_URL}/?cancelled=${part.id}`,
        destinationAccountId,
      });
    } catch (err) {
      await release();
      throw err;
    }
    await pool.query('UPDATE parts SET checkout_session_id = $2 WHERE id = $1', [part.id, session.id]);
    // Not paid yet. The page sends the professional to checkoutUrl; the webhook confirms payment.
    res.status(201).json({ partId: part.id, status: 'checkout_required', checkoutUrl: session.url, holdMinutes: rules.HOLD_MINUTES, priceCents: price });
    return;
  }

  let intent;
  try {
    intent = await payments.createRentalIntent({ amountCents: price, customerId, partId: part.id, paymentMethodId: user.payment_method_id, saveCard: false, destinationAccountId });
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
  res.status(201).json({ partId: part.id, status: 'payment_required', clientSecret: intent.clientSecret, holdMinutes: rules.HOLD_MINUTES, priceCents: price });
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

// Cancel a booking under the terms it was booked with (each suite sets its own: by default a full
// refund 24+ hours ahead and 50% inside 24 hours). A shift that has started cannot be cancelled. The
// refund amount is decided once and saved, so a retry after a failed refund pays out exactly the
// same amount. The refund also comes back out of the business owner's payout.
//   userId:    the professional cancelling their own booking
//   managerId: a business owner (or the admin) cancelling for someone, limited to suiteId
async function cancelPart(req, res, { userId = null, managerId = null, suiteId = null }) {
  if (!isUuid(req.params.id)) { res.status(404).json({ error: 'Not found.' }); return; }

  const decision = await store.tx(async (db) => {
    const { rows: [part] } = await db.query(
      `SELECT p.id, p.starts_at, p.price_cents, p.payment_status, p.payment_intent_id, p.checkout_session_id, p.refund_cents, p.checkout_at, p.terms,
              su.stripe_account_id
         FROM parts p JOIN reservations r ON r.id = p.reservation_id JOIN suites su ON su.id = r.suite_id
        WHERE p.id = $1 AND ($2::uuid IS NULL OR r.user_id = $2) AND ($3::uuid IS NULL OR r.suite_id = $3)
        FOR UPDATE OF p`,
      [req.params.id, userId, suiteId],
    );
    if (!part) return { http: 404, error: 'Not found.' };
    if (part.payment_status === 'refunded') return { http: 409, error: 'That booking is already cancelled.' };
    const reverseTransfer = Boolean(part.stripe_account_id);

    if (part.payment_status === 'pending') { // never paid: just release the hold
      await db.query('DELETE FROM parts WHERE id = $1', [part.id]);
      return { done: true, intentToCancel: part.payment_intent_id, sessionToExpire: part.checkout_session_id };
    }
    if (part.payment_status === 'refund_pending') { // an earlier attempt decided the amount
      return { paymentIntentId: part.payment_intent_id, refundCents: part.refund_cents, reverseTransfer };
    }
    if (part.checkout_at) return { http: 409, error: 'That shift has already started, so it cannot be cancelled.' };

    const refund = rules.cancellationRefund({ startsAt: part.starts_at, priceCents: part.price_cents }, new Date(), part.terms);
    if (!refund.allowed) return { http: 409, error: 'That shift has already started, so it cannot be cancelled.' };

    await db.query(
      `UPDATE parts SET payment_status = 'refund_pending', refund_cents = $2, cancelled_at = now() WHERE id = $1`,
      [part.id, refund.refundCents],
    );
    await db.query('DELETE FROM part_chairs WHERE part_id = $1', [part.id]); // frees the chairs
    await db.query(`UPDATE reminder_jobs SET status = 'cancelled' WHERE part_id = $1 AND status = 'pending'`, [part.id]);
    return { paymentIntentId: part.payment_intent_id, refundCents: refund.refundCents, percent: refund.percent, reverseTransfer };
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
    await payments.refundRental({ paymentIntentId: decision.paymentIntentId, amountCents: decision.refundCents, partId: req.params.id, reverseTransfer: decision.reverseTransfer });
  } catch (err) {
    console.error('Refund failed', err);
    res.status(502).json({ error: 'The booking is cancelled, but the refund did not go through yet. Try again in a minute.' });
    return;
  }
  await pool.query(`UPDATE parts SET payment_status = 'refunded' WHERE id = $1`, [req.params.id]);
  if (managerId) {
    await pool.query(`INSERT INTO owner_actions (owner_id, suite_id, action, target) VALUES ($1, $2, 'cancel_booking', $3)`, [managerId, suiteId, req.params.id]);
  }
  res.json({ cancelled: true, refundCents: decision.refundCents, percent: decision.percent });
}

// The professional cancels their own booking.
app.post('/api/parts/:id/cancel', wrap((req, res) => cancelPart(req, res, { userId: req.user.id })));

// A business owner cancels for a professional who cannot (they email the owner first). Same refund
// terms as when the professional cancels. Only bookings at this owner's suite.
marketplace.registerPrivateRoutes(app, deps);
app.post('/api/suites/:suiteId/parts/:id/cancel', wrap(async (req, res) => {
  if (!isUuid(req.params.suiteId)) { res.status(404).json({ error: 'Not found.' }); return; }
  const suite = await marketplace.loadSuite(pool, req.params.suiteId);
  if (!suite || (suite.ownerId !== req.user.id && !req.user.isOwner)) { res.status(404).json({ error: 'Not found.' }); return; }
  await cancelPart(req, res, { managerId: req.user.id, suiteId: suite.id });
}));

app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  console.error(err);
  res.status(500).json({ error: 'Something went wrong.' });
});

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`API listening on ${port}`));
