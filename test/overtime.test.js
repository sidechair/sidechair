'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { sendDueReminders, settleOvertime, releaseExpiredHolds } = require('../src/overtime');

const quiet = { error() {} };
const END = new Date('2026-11-08T21:00:00Z'); // grace ends 21:15
const AFTER = new Date('2026-11-08T21:16:00Z');

const part = (over = {}) => ({
  id: 'p1',
  userId: 'u1',
  phone: '+15555550100',
  smsConsentAt: new Date('2026-01-01T00:00:00Z'),
  customerId: 'cus_1',
  paymentMethodId: 'pm_1',
  endsAt: END,
  checkoutAt: null,
  ...over,
});

// In-memory stand-ins for the database, Stripe and Twilio.
function makeWorld({ parts = [], jobs = [], chargeResult = { id: 'pi_1', status: 'succeeded' }, smsFails = false } = {}) {
  const state = {
    parts: new Map(parts.map((p) => [p.id, { reviewStatus: null, ...p }])),
    charges: new Map(),
    strikes: new Map(),
    userStatus: new Map(),
    jobs: new Map(jobs.map((j) => [j.id, { status: 'pending', ...j }])),
    sms: [],
    stripeCalls: [],
  };
  const store = {
    async partsAwaitingReview() { return [...state.parts.values()].filter((p) => p.reviewStatus === null); },
    async getCharge(partId) { return state.charges.get(partId) || null; },
    async saveCharge(charge) { state.charges.set(charge.partId, { ...charge }); return { ...charge }; },
    async addStrike(userId, partId) {
      const set = state.strikes.get(userId) || new Set();
      set.add(partId);
      state.strikes.set(userId, set);
      const banned = set.size >= 2;
      if (banned) state.userStatus.set(userId, 'banned');
      return { count: set.size, banned };
    },
    async setPartStatus(id, status) { state.parts.get(id).reviewStatus = status; },
    async setUserStatus(userId, status) { state.userStatus.set(userId, status); },
    async claimDueJobs() {
      const due = [...state.jobs.values()].filter((j) => j.status === 'pending');
      due.forEach((j) => { j.status = 'sending'; });
      return due;
    },
    async finishJob(id, status, sid) { Object.assign(state.jobs.get(id), { status, sid }); },
  };
  const payments = { async chargeOvertime(args) { state.stripeCalls.push(args); return chargeResult; } };
  const sms = {
    async send(to, body) {
      if (smsFails) throw new Error('Twilio down');
      state.sms.push({ to, body });
      return 'SM1';
    },
  };
  return { state, store, payments, sms };
}

test('a professional who checks out on time is never charged', async () => {
  const w = makeWorld({ parts: [part({ checkoutAt: new Date('2026-11-08T20:58:00Z') })] });
  const out = await settleOvertime({ ...w, now: AFTER, log: quiet });
  assert.equal(out.ok, 1);
  assert.equal(w.state.stripeCalls.length, 0);
  assert.equal(w.state.parts.get('p1').reviewStatus, 'ok');
});

test('no check-out after the grace period charges $25 automatically and texts a first warning', async () => {
  const w = makeWorld({ parts: [part()] });
  const out = await settleOvertime({ ...w, now: AFTER, log: quiet });
  assert.equal(out.charged, 1);
  assert.equal(w.state.stripeCalls.length, 1);
  assert.equal(w.state.stripeCalls[0].partId, 'p1');
  assert.equal(w.state.charges.get('p1').amountCents, 2500);
  assert.equal(w.state.parts.get('p1').reviewStatus, 'charged');
  assert.equal(w.state.strikes.get('u1').size, 1);
  assert.notEqual(w.state.userStatus.get('u1'), 'banned');
  assert.match(w.state.sms[0].body, /first overtime/);
});

test('a check-out after the grace period is charged too', async () => {
  const w = makeWorld({ parts: [part({ checkoutAt: new Date('2026-11-08T21:20:00Z') })] });
  const out = await settleOvertime({ ...w, now: AFTER, log: quiet });
  assert.equal(out.charged, 1);
});

test('still inside the grace period: nothing happens yet', async () => {
  const w = makeWorld({ parts: [part()] });
  const out = await settleOvertime({ ...w, now: new Date('2026-11-08T21:10:00Z'), log: quiet });
  assert.equal(out.pending, 1);
  assert.equal(w.state.stripeCalls.length, 0);
  assert.equal(w.state.parts.get('p1').reviewStatus, null);
});

test('the second overtime bans the professional', async () => {
  const w = makeWorld({ parts: [part({ id: 'p1' }), part({ id: 'p2' })] });
  await settleOvertime({ ...w, now: AFTER, log: quiet });
  assert.equal(w.state.userStatus.get('u1'), 'banned');
  assert.match(w.state.sms.at(-1).body, /second overtime.*ended/);
});

test('running the worker again never charges the same shift twice', async () => {
  const w = makeWorld({ parts: [part()] });
  await settleOvertime({ ...w, now: AFTER, log: quiet });
  await settleOvertime({ ...w, now: new Date('2026-11-08T21:20:00Z'), log: quiet });
  assert.equal(w.state.stripeCalls.length, 1);
  assert.equal(w.state.strikes.get('u1').size, 1);
});

test('after a crash between saving the charge and finishing, the saved charge is reused', async () => {
  const w = makeWorld({ parts: [part()] });
  w.state.charges.set('p1', { partId: 'p1', userId: 'u1', status: 'succeeded', stripePaymentIntentId: 'pi_1' });
  const out = await settleOvertime({ ...w, now: AFTER, log: quiet });
  assert.equal(w.state.stripeCalls.length, 0);
  assert.equal(out.charged, 1);
  assert.equal(w.state.strikes.get('u1').size, 1);
});

test('a declined card holds the account, still records the strike, and texts the professional', async () => {
  const w = makeWorld({ parts: [part()], chargeResult: { id: 'pi_x', status: 'failed' } });
  const out = await settleOvertime({ ...w, now: AFTER, log: quiet });
  assert.equal(out.chargeFailed, 1);
  assert.equal(w.state.parts.get('p1').reviewStatus, 'charge_failed');
  assert.equal(w.state.userStatus.get('u1'), 'payment_due');
  assert.equal(w.state.strikes.get('u1').size, 1);
  assert.match(w.state.sms[0].body, /couldn't charge/);
});

test('no card on file means no Stripe call and a failed charge', async () => {
  const w = makeWorld({ parts: [part({ paymentMethodId: null })] });
  const out = await settleOvertime({ ...w, now: AFTER, log: quiet });
  assert.equal(w.state.stripeCalls.length, 0);
  assert.equal(out.chargeFailed, 1);
});

test('no text is sent to someone who turned texts off, but the charge still applies', async () => {
  const w = makeWorld({ parts: [part({ smsConsentAt: null })] });
  const out = await settleOvertime({ ...w, now: AFTER, log: quiet });
  assert.equal(out.charged, 1);
  assert.equal(w.state.sms.length, 0);
});

test('due reminders are sent, and cancelled once the professional has checked out', async () => {
  const base = { endsAt: END, userId: 'u1', phone: '+15555550100', smsConsentAt: new Date('2026-01-01T00:00:00Z'), strikeCount: 0 };
  const w = makeWorld({
    jobs: [
      { id: 'j1', kind: 't-30', checkoutAt: null, ...base },
      { id: 'j2', kind: 't-15', checkoutAt: new Date('2026-11-08T20:40:00Z'), ...base },
    ],
  });
  const out = await sendDueReminders({ ...w, now: new Date('2026-11-08T20:30:00Z'), log: quiet });
  assert.deepEqual(out, { sent: 1, cancelled: 1, failed: 0 });
  assert.equal(w.state.jobs.get('j1').status, 'sent');
  assert.equal(w.state.jobs.get('j2').status, 'cancelled');
  assert.match(w.state.sms[0].body, /30 minutes left/);
});

test('a failed text is marked failed and does not stop the others', async () => {
  const base = { endsAt: END, userId: 'u1', phone: '+15555550100', smsConsentAt: new Date('2026-01-01T00:00:00Z'), strikeCount: 0, checkoutAt: null };
  const w = makeWorld({ jobs: [{ id: 'j1', kind: 't-60', ...base }, { id: 'j2', kind: 't-30', ...base }], smsFails: true });
  const out = await sendDueReminders({ ...w, now: new Date('2026-11-08T20:30:00Z'), log: quiet });
  assert.deepEqual(out, { sent: 0, cancelled: 0, failed: 2 });
});

test('unpaid holds are released and their payment is cancelled', async () => {
  const cancelled = [];
  const store = { async releaseExpiredHolds() { return [{ id: 'p1', paymentIntentId: 'pi_1' }, { id: 'p2', paymentIntentId: null }]; } };
  const payments = { async cancelIntent(id) { cancelled.push(id); } };
  const out = await releaseExpiredHolds({ store, payments, now: new Date(), log: quiet });
  assert.deepEqual(out, { released: 2 });
  assert.deepEqual(cancelled, ['pi_1']);
});

test('a payment that cannot be cancelled is logged and does not stop the release', async () => {
  const store = { async releaseExpiredHolds() { return [{ id: 'p1', paymentIntentId: 'pi_1' }, { id: 'p2', paymentIntentId: 'pi_2' }]; } };
  const tried = [];
  const payments = { async cancelIntent(id) { tried.push(id); throw new Error('already succeeded'); } };
  const out = await releaseExpiredHolds({ store, payments, log: quiet });
  assert.deepEqual(out, { released: 2 });
  assert.deepEqual(tried, ['pi_1', 'pi_2']);
});

test('an unpaid checkout page is closed when its hold runs out, and an old-style intent is still cancelled', async () => {
  const closed = []; const cancelled = [];
  const store = { async releaseExpiredHolds() { return [{ id: 'p1', checkoutSessionId: 'cs_1', paymentIntentId: null }, { id: 'p2', checkoutSessionId: null, paymentIntentId: 'pi_2' }]; } };
  const payments = { async expireCheckoutSession(id) { closed.push(id); }, async cancelIntent(id) { cancelled.push(id); } };
  const out = await releaseExpiredHolds({ store, payments, log: { error() {} } });
  assert.equal(out.released, 2);
  assert.deepEqual(closed, ['cs_1']);
  assert.deepEqual(cancelled, ['pi_2']);
});
