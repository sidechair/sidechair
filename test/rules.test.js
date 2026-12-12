'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const rules = require('../src/rules');

const iso = (date) => date.toISOString();

test('prices match the rate card', () => {
  assert.equal(rules.priceCents('shift', 1), 8000);
  assert.equal(rules.priceCents('shift', 2), 10000);
  assert.equal(rules.priceCents('block', 1), 5000);
  assert.equal(rules.priceCents('block', 2), 7500);
  assert.throws(() => rules.priceCents('block', 3));
});

test('shift times convert from New York time in winter', () => {
  const day = rules.slotTimes('2026-11-08', 'shift', 0);
  assert.equal(iso(day.startsAt), '2026-11-08T13:00:00.000Z');
  assert.equal(iso(day.endsAt), '2026-11-08T21:00:00.000Z');
  const evening = rules.slotTimes('2026-11-08', 'shift', 1);
  assert.equal(iso(evening.startsAt), '2026-11-08T22:00:00.000Z');
  assert.equal(iso(evening.endsAt), '2026-11-09T06:00:00.000Z');
});

test('block times convert from New York time in summer', () => {
  const morning = rules.slotTimes('2026-07-10', 'block', 0);
  assert.equal(iso(morning.startsAt), '2026-07-10T12:00:00.000Z');
  assert.equal(iso(morning.endsAt), '2026-07-10T17:00:00.000Z');
  const night = rules.slotTimes('2026-07-10', 'block', 2);
  assert.equal(iso(night.endsAt), '2026-07-11T05:00:00.000Z');
});

test('unknown slots and bad dates are rejected', () => {
  assert.throws(() => rules.slotTimes('2026-11-08', 'shift', 2));
  assert.throws(() => rules.slotTimes('11/08/2026', 'shift', 0));
});

test('overlap rules: the 2 pm block clashes with both shifts, back-to-back shifts do not', () => {
  const day = rules.slotTimes('2026-11-08', 'shift', 0);
  const evening = rules.slotTimes('2026-11-08', 'shift', 1);
  const morning = rules.slotTimes('2026-11-08', 'block', 0);
  const afternoon = rules.slotTimes('2026-11-08', 'block', 1);
  assert.equal(rules.overlaps(afternoon, day), true);
  assert.equal(rules.overlaps(afternoon, evening), true);
  assert.equal(rules.overlaps(day, evening), false);
  assert.equal(rules.overlaps(morning, afternoon), false);
  assert.equal(rules.overlaps(morning, evening), false);
});

test('reminders run 60, 30 and 15 minutes before the end, at the end, and 10 minutes into the grace period', () => {
  const { endsAt } = rules.slotTimes('2026-11-08', 'shift', 0);
  const schedule = rules.reminderSchedule(endsAt);
  assert.deepEqual(schedule.map((job) => job.kind), ['t-60', 't-30', 't-15', 'end', 'grace-10']);
  assert.equal(iso(schedule[0].runAt), '2026-11-08T20:00:00.000Z');
  assert.equal(iso(schedule[3].runAt), '2026-11-08T21:00:00.000Z');
  assert.equal(iso(schedule[4].runAt), '2026-11-08T21:10:00.000Z');
});

test('reminders already in the past at booking time are skipped', () => {
  const { endsAt } = rules.slotTimes('2026-11-08', 'shift', 0);
  const schedule = rules.reminderSchedule(endsAt, new Date('2026-11-08T20:40:00Z'));
  assert.deepEqual(schedule.map((job) => job.kind), ['t-15', 'end', 'grace-10']);
});

test('overtime: on time, late, never checked out, still inside grace', () => {
  const endsAt = new Date('2026-11-08T21:00:00Z'); // grace ends 21:15
  const after = new Date('2026-11-08T21:16:00Z');
  const during = new Date('2026-11-08T21:10:00Z');
  assert.equal(rules.evaluateOvertime({ endsAt, checkoutAt: new Date('2026-11-08T20:55:00Z') }, after), 'ok');
  assert.equal(rules.evaluateOvertime({ endsAt, checkoutAt: new Date('2026-11-08T21:15:00Z') }, after), 'ok');
  assert.equal(rules.evaluateOvertime({ endsAt, checkoutAt: new Date('2026-11-08T21:15:01Z') }, after), 'overtime');
  assert.equal(rules.evaluateOvertime({ endsAt, checkoutAt: null }, after), 'overtime');
  assert.equal(rules.evaluateOvertime({ endsAt, checkoutAt: null }, during), 'pending');
  assert.equal(rules.evaluateOvertime({ endsAt, checkoutAt: new Date('2026-11-08T21:05:00Z') }, during), 'ok');
});

test('first strike is a warning, second strike bans, reversing steps back', () => {
  const one = rules.applyStrike({ count: 0 });
  assert.deepEqual(one, { count: 1, banned: false });
  const two = rules.applyStrike(one);
  assert.deepEqual(two, { count: 2, banned: true });
  assert.deepEqual(rules.reverseStrike(two), { count: 1, banned: false });
  assert.deepEqual(rules.reverseStrike({ count: 0 }), { count: 0, banned: false });
});

test('reminder text carries the end time, the grace period and the consequence', () => {
  const endsAt = new Date('2026-11-08T21:00:00Z'); // 4:00 PM in New York
  assert.match(rules.reminderText('t-15', { endsAt }), /4:00\s?PM/);
  assert.match(rules.reminderText('end', { endsAt }), /15-minute grace period.*4:15\s?PM/);
  assert.match(rules.reminderText('charged', { endsAt, strikeCount: 1 }), /first overtime.*banned/);
  assert.match(rules.reminderText('charged', { endsAt, strikeCount: 2 }), /second overtime.*ended/);
  assert.match(rules.reminderText('charge-failed', { endsAt, strikeCount: 1 }), /couldn't charge/);
  assert.throws(() => rules.reminderText('nope', { endsAt }));
});

test('cancelling at least 24 hours ahead refunds in full', () => {
  const startsAt = new Date('2026-11-12T13:00:00Z');
  const exactlyDayAhead = new Date('2026-11-11T13:00:00Z');
  assert.deepEqual(rules.cancellationRefund({ startsAt, priceCents: 8000 }, exactlyDayAhead), { allowed: true, percent: 100, refundCents: 8000 });
  const weekAhead = new Date('2026-11-05T13:00:00Z');
  assert.equal(rules.cancellationRefund({ startsAt, priceCents: 10000 }, weekAhead).refundCents, 10000);
});

test('cancelling inside 24 hours refunds half of every rate', () => {
  const startsAt = new Date('2026-11-12T13:00:00Z');
  const justInside = new Date('2026-11-11T13:01:00Z');
  const refund = (priceCents) => rules.cancellationRefund({ startsAt, priceCents }, justInside);
  assert.deepEqual(refund(8000), { allowed: true, percent: 50, refundCents: 4000 });
  assert.equal(refund(10000).refundCents, 5000);
  assert.equal(refund(5000).refundCents, 2500);
  assert.equal(refund(7500).refundCents, 3750);
});

test('a shift that has started cannot be cancelled', () => {
  const startsAt = new Date('2026-11-12T13:00:00Z');
  assert.equal(rules.cancellationRefund({ startsAt, priceCents: 8000 }, startsAt).allowed, false);
  assert.equal(rules.cancellationRefund({ startsAt, priceCents: 8000 }, new Date('2026-11-12T15:00:00Z')).allowed, false);
});

test('half of an odd amount rounds down to the cent', () => {
  const startsAt = new Date('2026-11-12T13:00:00Z');
  assert.equal(rules.cancellationRefund({ startsAt, priceCents: 101 }, new Date('2026-11-12T00:00:00Z')).refundCents, 50);
});

test('the confirmation text names the chair, the day, the times and the address', () => {
  const { startsAt, endsAt } = rules.slotTimes('2026-12-05', 'shift', 1);
  const text = rules.confirmationText({ startsAt, endsAt, chairs: [2], address: '605 Lake Ave, Suite 14, Lake Worth Beach, FL 33460' });
  assert.match(text, /^You're booked at Side Chair! Chair 2, Saturday, December 5, 5:00 PM to 1:00 AM\./);
  assert.match(text, /605 Lake Ave, Suite 14/);
  assert.match(text, /\$25 overtime/);
  assert.match(rules.confirmationText({ startsAt, endsAt, chairs: [1, 2], address: 'x' }), /Chairs 1 and 2,/);
});
