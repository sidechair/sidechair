'use strict';

// Pure business rules. No network, no database, so every rule here is covered by tests.

const TZ = 'America/New_York';
const GRACE_MINUTES = 15;
const OVERTIME_CENTS = 2500;
const STRIKES_TO_BAN = 2;
const FULL_REFUND_HOURS = 24; // cancel at least this far ahead for a full refund
const LATE_REFUND_PERCENT = 50; // cancel inside that window and this share comes back
const HOLD_MINUTES = 15; // how long a new booking holds its chairs while payment finishes
const MINUTE = 60 * 1000;

// Clock hours in the salon's time zone. 25 means 1 am the next day.
const SLOTS = {
  shift: [[8, 16], [17, 25]],
  block: [[8, 13], [14, 19], [20, 25]],
};

const PRICE_CENTS = {
  shift: { 1: 8000, 2: 10000 },
  block: { 1: 5000, 2: 7500 },
};

function priceCents(kind, chairCount, prices = PRICE_CENTS) {
  const price = prices[kind] && prices[kind][chairCount];
  if (!price) throw new Error(`Unknown rental: ${kind} with ${chairCount} chair(s)`);
  return price;
}

// Offset of a time zone from UTC at a given instant, in milliseconds.
function tzOffsetMs(utcMs, tz) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(utcMs));
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return asUtc - utcMs;
}

// Wall-clock time in the salon's zone to a real instant. Hour 25 rolls to 1 am the next day.
// On the one night a year when clocks fall back, the repeated 1 am resolves to one of the two.
function zonedToUtc(dateStr, hour, tz = TZ) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) throw new Error(`Bad date: ${dateStr}`);
  const naive = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), hour, 0, 0);
  let utc = naive;
  for (let i = 0; i < 3; i += 1) utc = naive - tzOffsetMs(utc, tz);
  return new Date(utc);
}

function slotTimes(dateStr, kind, index, tz = TZ, slots = SLOTS) {
  const slot = slots[kind] && slots[kind][index];
  if (!slot) throw new Error(`Unknown slot: ${kind} #${index}`);
  return { startsAt: zonedToUtc(dateStr, slot[0], tz), endsAt: zonedToUtc(dateStr, slot[1], tz) };
}

function overlaps(a, b) {
  return a.startsAt < b.endsAt && b.startsAt < a.endsAt;
}

function graceEnd(endsAt, graceMinutes = GRACE_MINUTES) {
  return new Date(new Date(endsAt).getTime() + graceMinutes * MINUTE);
}

function dollars(cents) {
  return `$${(cents / 100).toFixed(cents % 100 ? 2 : 0)}`;
}

// When each reminder goes out. Reminders already in the past at booking time are skipped.
// The "charged" text is not scheduled: the worker sends it right after a charge.
function reminderSchedule(endsAt, now = null, graceMinutes = GRACE_MINUTES) {
  const end = new Date(endsAt).getTime();
  const all = [
    { kind: 't-60', runAt: new Date(end - 60 * MINUTE) },
    { kind: 't-30', runAt: new Date(end - 30 * MINUTE) },
    { kind: 't-15', runAt: new Date(end - 15 * MINUTE) },
    { kind: 'end', runAt: new Date(end) },
  ];
  // The last warning comes five minutes before the grace period runs out. A very short grace
  // period has no room for one.
  if (graceMinutes >= 6) all.push({ kind: 'grace-warn', runAt: new Date(end + (graceMinutes - 5) * MINUTE) });
  return now ? all.filter((job) => job.runAt > now) : all;
}

// What a professional gets back for cancelling a paid booking. Cancelling at least 24 hours
// before it starts refunds everything, inside 24 hours refunds half, and once it has started
// it cannot be cancelled.
function cancellationRefund({ startsAt, priceCents }, now = new Date(), policy = {}) {
  const { fullRefundHours = FULL_REFUND_HOURS, lateRefundPercent = LATE_REFUND_PERCENT } = policy;
  const start = new Date(startsAt).getTime();
  if (now.getTime() >= start) return { allowed: false, percent: 0, refundCents: 0 };
  const full = start - now.getTime() >= fullRefundHours * 60 * MINUTE;
  const percent = full ? 100 : lateRefundPercent;
  return { allowed: true, percent, refundCents: Math.floor((priceCents * percent) / 100) };
}

function formatTime(date, tz = TZ) {
  return new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(date);
}

// The text a professional gets once a booking is paid and confirmed.
function confirmationText({ startsAt, endsAt, chairs, address, tz = TZ, suiteName = 'Side Chair', overtimeCents = OVERTIME_CENTS, graceMinutes = GRACE_MINUTES }) {
  const day = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long', month: 'long', day: 'numeric' }).format(new Date(startsAt));
  const chairLabel = chairs.length > 1 ? `Chairs ${chairs.join(' and ')}` : `Chair ${chairs[0]}`;
  const overtime = overtimeCents > 0 ? ` a ${dollars(overtimeCents)} overtime charge applies ${graceMinutes} minutes after your time ends.` : ' leave on time for the next professional.';
  return `You're booked at ${suiteName}! ${chairLabel}, ${day}, ${formatTime(new Date(startsAt), tz)} to ${formatTime(new Date(endsAt), tz)}. ${address}. Leave your space clean:${overtime}`;
}

function reminderText(kind, { endsAt, strikeCount = 0, tz = TZ, graceMinutes = GRACE_MINUTES, overtimeCents = OVERTIME_CENTS, strikesToBan = STRIKES_TO_BAN }) {
  const end = formatTime(new Date(endsAt), tz);
  const out = formatTime(graceEnd(endsAt, graceMinutes), tz);
  const fee = dollars(overtimeCents);
  switch (kind) {
    case 't-60':
      return 'One hour left. Finish your last client soon and leave time to clean your chair, station and sink.';
    case 't-30':
      return '30 minutes left. Start cleaning now and pack your tools so the next professional can start on time.';
    case 't-15':
      return `15 minutes left. Your space needs to be clean and empty by ${end}. The next professional is counting on it.`;
    case 'end':
      return `Time is up. You have a ${graceMinutes}-minute grace period. Be out by ${out} to avoid the ${fee} overtime charge.`;
    case 'grace-warn':
      return `Five minutes until the ${fee} overtime charge. Tap Done and cleaned up when you leave.`;
    case 'charged':
      return strikeCount >= strikesToBan
        ? `${fee} was charged to your card. This is overtime number ${strikeCount}, so your access to this suite has ended.`
        : `${fee} was charged to your card. This is overtime number ${strikeCount}. ${strikesToBan} overtimes means you are banned from this suite for poor teamwork.`;
    case 'charge-failed':
      return strikeCount >= strikesToBan
        ? `We couldn't charge your card the ${fee} overtime fee. This is overtime number ${strikeCount}, so your access to this suite has ended.`
        : `We couldn't charge your card the ${fee} overtime fee. Update your card to keep booking.`;
    default:
      throw new Error(`Unknown reminder kind: ${kind}`);
  }
}

// Judge one shift. checkoutAt must be a time the server stamped, never a phone clock.
//   'ok'       left on time (within the grace period)
//   'overtime' left late, or never tapped Done, once the grace period is over
//   'pending'  the grace period is still running and no check-out yet
function evaluateOvertime({ endsAt, checkoutAt }, now = new Date(), graceMinutes = GRACE_MINUTES) {
  const deadline = graceEnd(endsAt, graceMinutes).getTime();
  if (checkoutAt) return new Date(checkoutAt).getTime() <= deadline ? 'ok' : 'overtime';
  return now.getTime() >= deadline ? 'overtime' : 'pending';
}

function applyStrike(state, strikesToBan = STRIKES_TO_BAN) {
  const count = ((state && state.count) || 0) + 1;
  return { count, banned: count >= strikesToBan };
}

function reverseStrike(state, strikesToBan = STRIKES_TO_BAN) {
  const count = Math.max(0, ((state && state.count) || 0) - 1);
  return { count, banned: count >= strikesToBan };
}

module.exports = {
  TZ,
  GRACE_MINUTES,
  OVERTIME_CENTS,
  STRIKES_TO_BAN,
  HOLD_MINUTES,
  FULL_REFUND_HOURS,
  LATE_REFUND_PERCENT,
  SLOTS,
  priceCents,
  dollars,
  zonedToUtc,
  slotTimes,
  overlaps,
  graceEnd,
  reminderSchedule,
  reminderText,
  confirmationText,
  formatTime,
  cancellationRefund,
  evaluateOvertime,
  applyStrike,
  reverseStrike,
};
