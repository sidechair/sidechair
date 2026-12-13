'use strict';

// Everything about what a suite is and what an owner may set. Pure functions, no database.

const MAX_CHAIRS = 12;
const MAX_PHOTOS = 8;
const MAX_PHOTO_BYTES = 4 * 1024 * 1024;
const KINDS = ['shift', 'block'];

// What a new owner starts with. These are the Side Chair house rules.
const DEFAULT_SLOTS = { shift: [[8, 16], [17, 25]], block: [[8, 13], [14, 19], [20, 25]] };
const DEFAULT_PRICES = { shift: { 1: 8000, 2: 10000 }, block: { 1: 5000, 2: 7500 } };
const DEFAULT_POLICY = {
  overtimeCents: 2500,
  graceMinutes: 15,
  strikesToBan: 2,
  fullRefundHours: 24,
  lateRefundPercent: 50,
  requireInsurance: true,
  requireLicense: true,
};

function slugify(name) {
  const base = String(name || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50);
  return base || 'suite';
}

function isTimeZone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return typeof tz === 'string' && tz.includes('/');
  } catch (err) {
    return false;
  }
}

const isInt = (v) => typeof v === 'number' && Number.isInteger(v);
const text = (v, max) => String(v == null ? '' : v).trim().slice(0, max);

function checkSlots(raw) {
  if (!raw || typeof raw !== 'object') return { error: 'Add at least one shift or block.' };
  const out = {};
  for (const kind of KINDS) {
    const list = raw[kind];
    if (list == null || (Array.isArray(list) && list.length === 0)) continue;
    if (!Array.isArray(list) || list.length > 6) return { error: `Use up to 6 ${kind} times.` };
    const cleaned = [];
    for (const pair of list) {
      if (!Array.isArray(pair) || pair.length !== 2 || !isInt(pair[0]) || !isInt(pair[1])) return { error: `Each ${kind} needs a start and end hour.` };
      const [start, end] = pair;
      if (start < 0 || start > 23 || end <= start || end > 30) return { error: `A ${kind} must start between 0 and 23 and end after it (up to 30, which is 6 am the next day).` };
      if (end - start > 16) return { error: `A ${kind} can be at most 16 hours long.` };
      cleaned.push([start, end]);
    }
    cleaned.sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < cleaned.length; i += 1) {
      if (cleaned[i][0] < cleaned[i - 1][1]) return { error: `Your ${kind} times overlap.` };
    }
    out[kind] = cleaned;
  }
  if (!Object.keys(out).length) return { error: 'Add at least one shift or block.' };
  return { value: out };
}

function checkPrices(raw, slots, chairCount) {
  const out = {};
  for (const kind of Object.keys(slots)) {
    const table = raw && raw[kind];
    if (!table || typeof table !== 'object') return { error: `Set a price for your ${kind} rentals.` };
    const cleaned = {};
    for (const [count, cents] of Object.entries(table)) {
      const n = Number(count);
      if (!Number.isInteger(n) || n < 1 || n > chairCount) return { error: `A ${kind} price is set for ${count} chairs, but the suite has ${chairCount}.` };
      if (!isInt(cents) || cents < 100 || cents > 100000) return { error: 'Prices must be between $1 and $1,000.' };
      cleaned[n] = cents;
    }
    if (!Object.keys(cleaned).length) return { error: `Set a price for your ${kind} rentals.` };
    out[kind] = cleaned;
  }
  return { value: out };
}

// Checks an owner's form and returns the cleaned values the database stores, or an error to show.
function validateSuite(input) {
  const i = input || {};
  const venueType = i.venueType === 'salon' ? 'salon' : 'suite';
  const name = text(i.name, 80);
  if (name.length < 2) return { error: 'Give your suite a name.' };
  const addressLine = text(i.addressLine, 120);
  const city = text(i.city, 60);
  const state = text(i.state, 20).toUpperCase();
  const zip = text(i.zip, 20);
  if (!addressLine || !city) return { error: 'Add the street address and city.' };
  if (!/^[A-Z]{2}$/.test(state)) return { error: 'Use the two-letter state, such as FL.' };
  if (!/^\d{5}(-\d{4})?$/.test(zip)) return { error: 'Enter a 5-digit ZIP code.' };
  const timezone = text(i.timezone, 60) || 'America/New_York';
  if (!isTimeZone(timezone)) return { error: 'Pick a valid time zone, such as America/Chicago.' };
  const contactEmail = text(i.contactEmail, 120).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(contactEmail)) return { error: 'Enter an email professionals can write to for help.' };
  const chairCount = i.chairCount;
  if (!isInt(chairCount) || chairCount < 1 || chairCount > MAX_CHAIRS) return { error: `A suite can have 1 to ${MAX_CHAIRS} chairs.` };

  const slots = checkSlots(i.slots);
  if (slots.error) return { error: slots.error };
  const prices = checkPrices(i.prices, slots.value, chairCount);
  if (prices.error) return { error: prices.error };

  const policy = { ...DEFAULT_POLICY, ...(i.policy || {}) };
  const ranges = [['overtimeCents', 0, 50000, 'The overtime charge must be between $0 and $500.'],
    ['graceMinutes', 0, 120, 'The grace period must be 0 to 120 minutes.'],
    ['strikesToBan', 1, 10, 'Strikes before a ban must be 1 to 10.'],
    ['fullRefundHours', 0, 336, 'The full-refund window must be 0 to 336 hours.'],
    ['lateRefundPercent', 0, 100, 'The late refund must be 0 to 100 percent.']];
  for (const [key, min, max, message] of ranges) {
    if (!isInt(policy[key]) || policy[key] < min || policy[key] > max) return { error: message };
  }
  policy.requireInsurance = policy.requireInsurance !== false;
  policy.requireLicense = policy.requireLicense !== false;

  return {
    value: {
      name,
      venueType,
      description: text(i.description, 1500),
      addressLine, city, state, zip, timezone, contactEmail,
      chairCount,
      slots: slots.value,
      prices: prices.value,
      houseRules: text(i.houseRules, 3000),
      ...policy,
    },
  };
}

// Open to bookings: published, payouts connected, and the monthly fee paid (or waived).
function isBookable(suite) {
  return suite.status === 'active'
    && Boolean(suite.payoutsEnabled)
    && (Boolean(suite.comped) || ['active', 'trialing'].includes(suite.subscriptionStatus));
}

// What is still missing before a suite can go live, in plain words, for the owner's checklist.
// What a business owner pays Side Chair each month, by number of chairs. Professionals are free.
// 1-4 chairs $19.99, 5-8 chairs $35, 9 or more chairs $40.
function subscriptionCents(chairCount) {
  const n = Number(chairCount);
  if (n <= 4) return 1999;
  if (n <= 8) return 3500;
  return 4000;
}

function launchChecklist(suite, { photoCount = 0, subscriptionRequired = true } = {}) {
  const items = [];
  if (!suite.payoutsEnabled) items.push('Connect your bank account with Stripe so you can be paid.');
  if (subscriptionRequired && !suite.comped && !['active', 'trialing'].includes(suite.subscriptionStatus)) items.push('Start your monthly Side Chair subscription.');
  if (photoCount < 1) items.push('Add at least one photo of your suite.');
  if (suite.latitude === null || suite.longitude === null) items.push('We could not find your address on the map. Check the street, city and ZIP code and save again, so professionals nearby can find you.');
  return items;
}

// The price of one rental, or null when the owner does not offer it.
function priceFor(suite, kind, chairCount) {
  const price = suite.prices && suite.prices[kind] && suite.prices[kind][chairCount];
  return Number.isInteger(price) ? price : null;
}

// Every rental a professional can pick at this suite, for the booking page.
function rentalOptions(suite) {
  const options = [];
  for (const kind of KINDS) {
    if (!suite.slots[kind] || !suite.prices[kind]) continue;
    for (const [count, cents] of Object.entries(suite.prices[kind])) {
      options.push({ kind, chairs: Number(count), priceCents: cents, slots: suite.slots[kind].map(([start, end]) => ({ start, end })) });
    }
  }
  return options.sort((a, b) => (a.kind === b.kind ? a.chairs - b.chairs : KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind)));
}

// The terms frozen onto a booking when it is made.
function termsFor(suite) {
  return {
    overtimeCents: suite.overtimeCents,
    graceMinutes: suite.graceMinutes,
    fullRefundHours: suite.fullRefundHours,
    lateRefundPercent: suite.lateRefundPercent,
  };
}

// Turns a database row into the shape the API and the rest of the code use.
function fromRow(row) {
  return {
    id: row.id,
    ownerId: row.owner_id,
    slug: row.slug,
    name: row.name,
    venueType: row.venue_type,
    latitude: row.latitude,
    longitude: row.longitude,
    description: row.description,
    addressLine: row.address_line,
    city: row.city,
    state: row.state,
    zip: row.zip,
    timezone: row.timezone,
    contactEmail: row.contact_email,
    chairCount: row.chair_count,
    slots: row.slots,
    prices: row.prices,
    overtimeCents: row.overtime_cents,
    graceMinutes: row.grace_minutes,
    strikesToBan: row.strikes_to_ban,
    fullRefundHours: row.full_refund_hours,
    lateRefundPercent: row.late_refund_percent,
    requireInsurance: row.require_insurance,
    requireLicense: row.require_license,
    houseRules: row.house_rules,
    status: row.status,
    stripeAccountId: row.stripe_account_id,
    payoutsEnabled: row.payouts_enabled,
    subscriptionStatus: row.subscription_status,
    comped: row.comped,
  };
}

// What anyone browsing sees. The street address and the owner's Stripe details stay private
// until a professional has a booking there.
function publicView(suite, { photoIds = [], showAddress = false, distanceMiles = null } = {}) {
  return {
    id: suite.id,
    slug: suite.slug,
    name: suite.name,
    venueType: suite.venueType || 'suite',
    distanceMiles,
    description: suite.description,
    city: suite.city,
    state: suite.state,
    zip: suite.zip,
    addressLine: showAddress ? suite.addressLine : null,
    timezone: suite.timezone,
    contactEmail: suite.contactEmail,
    chairCount: suite.chairCount,
    options: rentalOptions(suite),
    policy: {
      overtimeCents: suite.overtimeCents,
      graceMinutes: suite.graceMinutes,
      strikesToBan: suite.strikesToBan,
      fullRefundHours: suite.fullRefundHours,
      lateRefundPercent: suite.lateRefundPercent,
      requireInsurance: suite.requireInsurance,
      requireLicense: suite.requireLicense,
    },
    houseRules: suite.houseRules,
    photos: photoIds,
    fromCents: rentalOptions(suite).reduce((lo, o) => Math.min(lo, o.priceCents), Infinity),
  };
}

// What the suite's owner sees: everything the public sees plus the raw settings, money setup and
// launch checklist.
function ownerView(suite, { photoIds = [], subscriptionRequired = true } = {}) {
  return {
    ...publicView(suite, { photoIds, showAddress: true }),
    slots: suite.slots,
    prices: suite.prices,
    status: suite.status,
    payoutsEnabled: suite.payoutsEnabled,
    hasStripeAccount: Boolean(suite.stripeAccountId),
    subscriptionStatus: suite.subscriptionStatus,
    subscriptionRequired,
    monthlyFeeCents: subscriptionCents(suite.chairCount),
    comped: suite.comped,
    bookable: isBookable(suite),
    checklist: launchChecklist(suite, { photoCount: photoIds.length, subscriptionRequired }),
  };
}

function sniffImage(buf) {
  if (!buf || buf.length < 8) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  return null;
}

module.exports = {
  MAX_CHAIRS, MAX_PHOTOS, MAX_PHOTO_BYTES, KINDS, DEFAULT_SLOTS, DEFAULT_PRICES, DEFAULT_POLICY,
  slugify, subscriptionCents, validateSuite, isBookable, launchChecklist, priceFor, rentalOptions, termsFor, fromRow, publicView, ownerView, sniffImage,
};
