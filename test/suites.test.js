'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const suites = require('../src/suites');

const good = () => ({
  name: 'Studio 9', description: 'Bright suite', addressLine: '1 Main St', city: 'Austin', state: 'tx', zip: '78701',
  timezone: 'America/Chicago', contactEmail: 'Owner@Studio9.com', chairCount: 3,
  slots: { shift: [[9, 17]], block: [[9, 14], [15, 20]] },
  prices: { shift: { 1: 7000, 3: 18000 }, block: { 1: 4000 } },
});

test('a complete form is accepted, cleaned up, and gets the house policy by default', () => {
  const { value, error } = suites.validateSuite(good());
  assert.equal(error, undefined);
  assert.equal(value.state, 'TX');
  assert.equal(value.contactEmail, 'owner@studio9.com');
  assert.equal(value.overtimeCents, 2500);
  assert.equal(value.graceMinutes, 15);
  assert.equal(value.requireLicense, true);
});

test('the owner can set their own rules', () => {
  const { value } = suites.validateSuite({ ...good(), policy: { overtimeCents: 4000, graceMinutes: 10, strikesToBan: 3, fullRefundHours: 48, lateRefundPercent: 0, requireLicense: false } });
  assert.deepEqual([value.overtimeCents, value.graceMinutes, value.strikesToBan, value.fullRefundHours, value.lateRefundPercent, value.requireLicense], [4000, 10, 3, 48, 0, false]);
});

test('bad forms say what to fix', () => {
  const bad = (patch) => suites.validateSuite({ ...good(), ...patch }).error;
  assert.match(bad({ name: ' ' }), /name/);
  assert.match(bad({ state: 'Texas' }), /two-letter/);
  assert.match(bad({ zip: '7870' }), /ZIP/);
  assert.match(bad({ timezone: 'Mars/Base' }), /time zone/);
  assert.match(bad({ contactEmail: 'nope' }), /email/);
  assert.match(bad({ chairCount: 0 }), /chairs/);
  assert.match(bad({ chairCount: 13 }), /chairs/);
  assert.match(bad({ slots: { shift: [[9, 9]] } }), /start between/);
  assert.match(bad({ slots: { shift: [[8, 16], [15, 23]] } }), /overlap/);
  assert.match(bad({ slots: { shift: [[0, 20]] } }), /16 hours/);
  assert.match(bad({ slots: {} }), /at least one/);
  assert.match(bad({ prices: { shift: { 4: 7000 }, block: { 1: 4000 } } }), /4 chairs/);
  assert.match(bad({ prices: { shift: { 1: 50 }, block: { 1: 4000 } } }), /\$1 and \$1,000/);
  assert.match(bad({ prices: { shift: { 1: 7000 } } }), /block/); // block times exist but no block price
  assert.match(bad({ policy: { graceMinutes: 500 } }), /grace/);
  assert.match(bad({ policy: { overtimeCents: -1 } }), /overtime/);
});

test('a suite with only blocks, or only shifts, is fine', () => {
  const blocksOnly = suites.validateSuite({ ...good(), slots: { block: [[9, 14]] }, prices: { block: { 1: 4000 } } });
  assert.equal(blocksOnly.error, undefined);
  assert.deepEqual(Object.keys(blocksOnly.value.slots), ['block']);
});

test('slugs are url-safe', () => {
  assert.equal(suites.slugify("Chanti's Hair & Co. — Suite #4"), 'chanti-s-hair-co-suite-4');
  assert.equal(suites.slugify('***'), 'suite');
});

test('a suite is bookable only when published, payable and paid up', () => {
  const live = { status: 'active', payoutsEnabled: true, subscriptionStatus: 'active', comped: false };
  assert.equal(suites.isBookable(live), true);
  assert.equal(suites.isBookable({ ...live, subscriptionStatus: 'trialing' }), true);
  assert.equal(suites.isBookable({ ...live, subscriptionStatus: 'past_due' }), false);
  assert.equal(suites.isBookable({ ...live, subscriptionStatus: 'canceled' }), false);
  assert.equal(suites.isBookable({ ...live, subscriptionStatus: null, comped: true }), true); // waived by the platform
  assert.equal(suites.isBookable({ ...live, payoutsEnabled: false }), false);
  assert.equal(suites.isBookable({ ...live, status: 'paused' }), false);
  assert.equal(suites.isBookable({ ...live, status: 'suspended' }), false);
  assert.equal(suites.isBookable({ ...live, status: 'draft' }), false);
});

test('the launch checklist tells the owner exactly what is left', () => {
  const todo = suites.launchChecklist({ payoutsEnabled: false, subscriptionStatus: null, comped: false }, { photoCount: 0 });
  assert.equal(todo.length, 3);
  assert.deepEqual(suites.launchChecklist({ payoutsEnabled: true, subscriptionStatus: 'active' }, { photoCount: 2 }), []);
  assert.equal(suites.launchChecklist({ payoutsEnabled: true, subscriptionStatus: null, comped: true }, { photoCount: 1 }).length, 0);
  assert.equal(suites.launchChecklist({ payoutsEnabled: true, subscriptionStatus: null }, { photoCount: 1, subscriptionRequired: false }).length, 0);
});

test('prices and rental options come from the suite, and missing combinations are not offered', () => {
  const suite = suites.validateSuite(good()).value;
  assert.equal(suites.priceFor(suite, 'shift', 3), 18000);
  assert.equal(suites.priceFor(suite, 'shift', 2), null);
  assert.equal(suites.priceFor(suite, 'block', 3), null);
  const options = suites.rentalOptions(suite);
  assert.deepEqual(options.map((o) => [o.kind, o.chairs, o.priceCents]), [['shift', 1, 7000], ['shift', 3, 18000], ['block', 1, 4000]]);
  assert.deepEqual(options[2].slots, [{ start: 9, end: 14 }, { start: 15, end: 20 }]);
});

test('the terms frozen on a booking are the suite terms at that moment', () => {
  const suite = { ...suites.validateSuite(good()).value };
  const terms = suites.termsFor(suite);
  suite.overtimeCents = 9999; // the owner changes the fee later
  assert.equal(terms.overtimeCents, 2500);
  assert.deepEqual(Object.keys(terms).sort(), ['fullRefundHours', 'graceMinutes', 'lateRefundPercent', 'overtimeCents']);
});

test('browsers see the city but not the street, and never the payout account', () => {
  const row = { id: 's1', owner_id: 'u1', slug: 'studio-9', name: 'Studio 9', description: '', address_line: '1 Main St', city: 'Austin', state: 'TX', zip: '78701', timezone: 'America/Chicago', contact_email: 'a@b.co', chair_count: 3, slots: { shift: [[9, 17]] }, prices: { shift: { 1: 7000 } }, overtime_cents: 2500, grace_minutes: 15, strikes_to_ban: 2, full_refund_hours: 24, late_refund_percent: 50, require_insurance: true, require_license: true, house_rules: '', status: 'active', stripe_account_id: 'acct_secret', payouts_enabled: true, subscription_status: 'active', comped: false };
  const suite = suites.fromRow(row);
  const open = suites.publicView(suite, { photoIds: ['ph1'] });
  assert.equal(open.addressLine, null);
  assert.equal(open.fromCents, 7000);
  assert.equal(JSON.stringify(open).includes('acct_secret'), false);
  assert.equal(JSON.stringify(open).includes('ownerId'), false);
  assert.equal(suites.publicView(suite, { showAddress: true }).addressLine, '1 Main St');
});

test('photos are checked by their first bytes', () => {
  assert.equal(suites.sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0])), 'image/jpeg');
  assert.equal(suites.sniffImage(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'image/png');
  assert.equal(suites.sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), null); // no scripts hidden in an "image"
  assert.equal(suites.sniffImage(Buffer.from('GIF89a......')), null);
});

test('business owners pay by chair count: up to 4 is $19.99, up to 8 is $35, more is $40', () => {
  const cents = (n) => suites.subscriptionCents(n);
  assert.deepEqual([1, 4].map(cents), [1999, 1999]);
  assert.deepEqual([5, 8].map(cents), [3500, 3500]);
  assert.deepEqual([9, 10, 12].map(cents), [4000, 4000, 4000]);
});

test('a suite whose address could not be placed on the map is not ready to go live', () => {
  const todo = suites.launchChecklist({ payoutsEnabled: true, subscriptionStatus: 'active', latitude: null, longitude: null }, { photoCount: 1 });
  assert.equal(todo.length, 1);
  assert.match(todo[0], /address/);
  assert.deepEqual(suites.launchChecklist({ payoutsEnabled: true, subscriptionStatus: 'active', latitude: 26.6, longitude: -80 }, { photoCount: 1 }), []);
});
