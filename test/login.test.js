'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const login = require('../src/login');

const SECRET = 'test-secret';
const OWNER = '(561) 555-0100';

// In-memory stand-ins for the database and the text-message sender.
function fakeStore() {
  const s = { codes: [], users: [], sessions: [], texts: [], nextId: 1 };
  s.sms = { async send(to, body) { s.texts.push({ to, body }); } };
  Object.assign(s, {
    async recentCodeTimes(phone, since) { return s.codes.filter((c) => c.phone === phone && c.createdAt >= since).map((c) => c.createdAt); },
    async saveCode({ phone, codeHash, expiresAt }) { s.codes.push({ id: s.nextId++, phone, codeHash, expiresAt, attempts: 0, consumed: false, createdAt: s.clock || new Date() }); },
    async latestOpenCode(phone, now) {
      const open = s.codes.filter((c) => c.phone === phone && !c.consumed && c.expiresAt > now).pop();
      return open ? { id: open.id, codeHash: open.codeHash, attempts: open.attempts } : null;
    },
    async bumpAttempts(id) { s.codes.find((c) => c.id === id).attempts += 1; },
    async consumeCode(id) { const c = s.codes.find((x) => x.id === id); if (c.consumed) return false; c.consumed = true; return true; },
    async findUserByPhone(phone) { return s.users.find((u) => u.phone === phone) || null; },
    async createUser(u) { const user = { id: `u${s.nextId++}`, status: 'active', ...u, accountType: u.isOwner || u.accountType === 'owner' ? 'owner' : 'professional' }; s.users.push(user); return user; },
    async setOwner(id, v) { s.users.find((u) => u.id === id).isOwner = v; },
    async createSession(x) { s.sessions.push(x); },
  });
  return s;
}

function lastCode(store) { return store.texts[store.texts.length - 1].body.match(/\d{6}/)[0]; }

test('phone numbers are cleaned to +1 and bad ones are refused', () => {
  assert.equal(login.normalizePhone('(561) 555-0100'), '+15615550100');
  assert.equal(login.normalizePhone('1-561-555-0100'), '+15615550100');
  assert.equal(login.normalizePhone('555-0100'), null);
  assert.equal(login.normalizePhone('+44 20 7946 0958'), null);
});

test('a new person signs in with the texted code, and the code is only stored scrambled', async () => {
  const store = fakeStore();
  const now = new Date('2026-12-05T15:00:00Z');
  const sent = await login.issueCode({ store, sms: store.sms, phone: '561-555-0123', secret: SECRET, now, random: () => 123456 });
  assert.deepEqual(sent, { ok: true });
  assert.equal(store.texts[0].to, '+15615550123');
  assert.match(store.texts[0].body, /123456/);
  assert.ok(!JSON.stringify(store.codes).includes('123456'));

  const result = await login.verifyCode({ store, phone: '561-555-0123', code: '123456', name: 'Jada Brown', accountType: 'professional', email: 'Jada@Example.com', secret: SECRET, ownerPhone: OWNER, now, newToken: () => 'tok1' });
  assert.equal(result.ok, true);
  assert.equal(result.user.name, 'Jada Brown');
  assert.equal(result.user.email, 'jada@example.com');
  assert.equal(result.user.isOwner, false);
  assert.equal(store.sessions[0].tokenHash, login.hashToken('tok1'));
  assert.ok(!JSON.stringify(store.sessions).includes('tok1'));
});

test('a new number without name and email is asked for them, and the code is not used up', async () => {
  const store = fakeStore();
  const now = new Date('2026-12-05T15:00:00Z');
  await login.issueCode({ store, sms: store.sms, phone: '5615550123', secret: SECRET, now, random: () => 111111 });
  const first = await login.verifyCode({ store, phone: '5615550123', code: '111111', secret: SECRET, ownerPhone: OWNER, now });
  assert.equal(first.ok, false);
  assert.equal(first.needsProfile, true);
  assert.equal(store.users.length, 0);
  const second = await login.verifyCode({ store, phone: '5615550123', code: '111111', name: 'Jada Brown', accountType: 'professional', email: 'jada@example.com', secret: SECRET, ownerPhone: OWNER, now });
  assert.equal(second.ok, true);
  assert.equal(store.users.length, 1);
});

test('a wrong code fails and is counted, five wrong tries lock it, and the right code then fails too', async () => {
  const store = fakeStore();
  const now = new Date('2026-12-05T15:00:00Z');
  await login.issueCode({ store, sms: store.sms, phone: '5615550123', secret: SECRET, now, random: () => 222222 });
  for (let i = 0; i < login.MAX_ATTEMPTS; i += 1) {
    const bad = await login.verifyCode({ store, phone: '5615550123', code: '000000', name: 'Jada Brown', accountType: 'professional', email: 'j@e.com', secret: SECRET, ownerPhone: OWNER, now });
    assert.equal(bad.ok, false);
  }
  const locked = await login.verifyCode({ store, phone: '5615550123', code: '222222', name: 'Jada Brown', accountType: 'professional', email: 'j@e.com', secret: SECRET, ownerPhone: OWNER, now });
  assert.equal(locked.ok, false);
  assert.equal(locked.status, 429);
  assert.equal(store.users.length, 0);
});

test('an expired code, a used code and a code for another number all fail', async () => {
  const store = fakeStore();
  const now = new Date('2026-12-05T15:00:00Z');
  await login.issueCode({ store, sms: store.sms, phone: '5615550123', secret: SECRET, now, random: () => 333333 });
  const late = new Date(now.getTime() + login.CODE_TTL_MS + 1000);
  assert.equal((await login.verifyCode({ store, phone: '5615550123', code: '333333', name: 'Jada Brown', accountType: 'professional', email: 'j@e.com', secret: SECRET, ownerPhone: OWNER, now: late })).ok, false);

  const other = await login.verifyCode({ store, phone: '5615550999', code: '333333', name: 'Sam Lee', accountType: 'professional', email: 's@e.com', secret: SECRET, ownerPhone: OWNER, now });
  assert.equal(other.ok, false);

  const ok = await login.verifyCode({ store, phone: '5615550123', code: '333333', name: 'Jada Brown', accountType: 'professional', email: 'j@e.com', secret: SECRET, ownerPhone: OWNER, now });
  assert.equal(ok.ok, true);
  const again = await login.verifyCode({ store, phone: '5615550123', code: '333333', secret: SECRET, ownerPhone: OWNER, now });
  assert.equal(again.ok, false);
});

test('asking for codes is limited: 30 seconds apart, five an hour', async () => {
  const store = fakeStore();
  const start = new Date('2026-12-05T15:00:00Z');
  store.clock = start;
  assert.equal((await login.issueCode({ store, sms: store.sms, phone: '5615550123', secret: SECRET, now: start })).ok, true);
  const tooSoon = await login.issueCode({ store, sms: store.sms, phone: '5615550123', secret: SECRET, now: new Date(start.getTime() + 10000) });
  assert.equal(tooSoon.status, 429);
  for (let i = 1; i < login.MAX_CODES_PER_HOUR; i += 1) {
    const at = new Date(start.getTime() + i * 60000);
    store.clock = at;
    assert.equal((await login.issueCode({ store, sms: store.sms, phone: '5615550123', secret: SECRET, now: at })).ok, true);
  }
  const sixth = await login.issueCode({ store, sms: store.sms, phone: '5615550123', secret: SECRET, now: new Date(start.getTime() + 10 * 60000) });
  assert.equal(sixth.status, 429);
  assert.equal(store.texts.length, login.MAX_CODES_PER_HOUR);
});

test('the owner phone number makes the owner account, and an existing account is upgraded', async () => {
  const store = fakeStore();
  const now = new Date('2026-12-05T15:00:00Z');
  await login.issueCode({ store, sms: store.sms, phone: OWNER, secret: SECRET, now, random: () => 444444 });
  const made = await login.verifyCode({ store, phone: OWNER, code: '444444', name: 'Chanti Owner', accountType: 'professional', email: 'c@e.com', secret: SECRET, ownerPhone: OWNER, now });
  assert.equal(made.user.isOwner, true);

  const store2 = fakeStore();
  store2.users.push({ id: 'u1', name: 'Chanti Owner', email: 'c@e.com', phone: '+15615550100', status: 'active', isOwner: false });
  await login.issueCode({ store: store2, sms: store2.sms, phone: OWNER, secret: SECRET, now, random: () => 555555 });
  const up = await login.verifyCode({ store: store2, phone: OWNER, code: '555555', secret: SECRET, ownerPhone: OWNER, now });
  assert.equal(up.user.isOwner, true);
  assert.equal(store2.users[0].isOwner, true);
});

test('account details need a full name and a real-looking email', () => {
  assert.ok(login.validateNewAccount({ name: 'Jada', email: 'j@e.com' }).error);
  assert.ok(login.validateNewAccount({ name: 'Jada Brown', email: 'nope' }).error);
  assert.deepEqual(login.validateNewAccount({ name: '  Jada   Brown ', email: ' J@E.com ' }), { name: 'Jada Brown', email: 'j@e.com' });
});

test('cookies are read back, set safely, and other websites are refused', () => {
  assert.deepEqual(login.parseCookies('a=1; sid=abc%2Fdef; b=2'), { a: '1', sid: 'abc/def', b: '2' });
  const cookie = login.sessionCookie('tok');
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(login.sessionCookie('', 0), /Max-Age=0/);
  assert.equal(login.sameOrigin('https://app.example.com', 'https://app.example.com/'), true);
  assert.equal(login.sameOrigin('https://evil.example.net', 'https://app.example.com'), false);
  assert.equal(login.sameOrigin(undefined, 'https://app.example.com'), false);
});

test('a new account must say whether it is a professional or a business owner', async () => {
  const store = fakeStore();
  const now = new Date('2026-12-13T12:00:00Z');
  await login.issueCode({ store, sms: store.sms, phone: '561-555-0777', secret: SECRET, now, random: () => 123456 });
  const base = { store, phone: '561-555-0777', code: '123456', name: 'Pat Owner', email: 'p@e.com', secret: SECRET, ownerPhone: OWNER, now };
  const none = await login.verifyCode(base);
  assert.equal(none.ok, false);
  assert.equal(none.needsProfile, true);
  const owner = await login.verifyCode({ ...base, accountType: 'owner' });
  assert.equal(owner.ok, true);
  assert.equal(owner.user.accountType, 'owner');
});
