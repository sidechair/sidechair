'use strict';

// Sign in with a text-message code. No passwords. Everything outside the process (database,
// text messages, clock, randomness) is passed in, so the tests run this whole flow with fakes.

const crypto = require('node:crypto');

const CODE_TTL_MS = 10 * 60 * 1000;
const RESEND_MS = 30 * 1000;
const MAX_CODES_PER_HOUR = 5;
const MAX_ATTEMPTS = 5;
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;

// US numbers only. Returns +1XXXXXXXXXX or null.
function normalizePhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits[0] === '1') return `+${digits}`;
  return null;
}

// The code is only ever stored scrambled, tied to the phone number and a secret.
function hashCode(phone, code, secret) {
  return crypto.createHmac('sha256', secret).update(`${phone}:${code}`).digest('hex');
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function validateNewAccount({ name, email }) {
  const cleanName = String(name || '').trim().replace(/\s+/g, ' ');
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (cleanName.length < 3 || !cleanName.includes(' ')) return { error: 'Enter your full name (first and last).' };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) return { error: 'Enter a valid email address.' };
  return { name: cleanName, email: cleanEmail };
}

// Texts a 6-digit code. Limits how often a number can ask, so nobody can run up text charges.
async function issueCode({ store, sms, phone, secret, now = new Date(), random = crypto.randomInt }) {
  const normalized = normalizePhone(phone);
  if (!normalized) return { ok: false, status: 400, error: 'Enter a 10-digit US phone number.' };

  const recent = await store.recentCodeTimes(normalized, new Date(now.getTime() - 60 * 60 * 1000));
  if (recent.length >= MAX_CODES_PER_HOUR) {
    return { ok: false, status: 429, error: 'Too many codes requested. Try again in an hour.' };
  }
  const newest = recent.reduce((max, time) => Math.max(max, new Date(time).getTime()), 0);
  if (newest && now.getTime() - newest < RESEND_MS) {
    return { ok: false, status: 429, error: 'Wait 30 seconds before asking for another code.' };
  }

  const code = String(random(0, 1000000)).padStart(6, '0');
  await store.saveCode({
    phone: normalized,
    codeHash: hashCode(normalized, code, secret),
    expiresAt: new Date(now.getTime() + CODE_TTL_MS),
  });
  await sms.send(normalized, `Your Side Chair code is ${code}. It expires in 10 minutes.`);
  return { ok: true };
}

// Checks the code. A new phone number also needs a name and email to make the account; if
// those are missing the code is NOT used up, so the person can add them and try again.
async function verifyCode({ store, phone, code, name, email, accountType, secret, ownerPhone, now = new Date(), newToken }) {
  const normalized = normalizePhone(phone);
  if (!normalized || !/^\d{6}$/.test(String(code || ''))) {
    return { ok: false, status: 400, error: 'Enter the 6-digit code from your text.' };
  }
  const open = await store.latestOpenCode(normalized, now);
  if (!open) return { ok: false, status: 400, error: 'That code has expired. Ask for a new one.' };
  if (open.attempts >= MAX_ATTEMPTS) return { ok: false, status: 429, error: 'Too many wrong tries. Ask for a new code.' };

  if (!safeEqual(open.codeHash, hashCode(normalized, String(code), secret))) {
    await store.bumpAttempts(open.id);
    return { ok: false, status: 400, error: 'That code is not right.' };
  }

  const isOwner = Boolean(ownerPhone) && normalized === normalizePhone(ownerPhone);
  let user = await store.findUserByPhone(normalized);
  if (!user) {
    const account = validateNewAccount({ name, email });
    if (!account.error && !isOwner && !['professional', 'owner'].includes(accountType)) {
      return { ok: false, status: 409, needsProfile: true, error: 'Choose whether you are a professional renting a chair or a business owner.' };
    }
    if (account.error) return { ok: false, status: 409, needsProfile: true, error: account.error };
    // Uses up the code first, so two quick requests can never create two accounts.
    if (!(await store.consumeCode(open.id))) return { ok: false, status: 400, error: 'That code was already used.' };
    user = await store.createUser({ name: account.name, email: account.email, phone: normalized, isOwner, accountType });
  } else {
    if (!(await store.consumeCode(open.id))) return { ok: false, status: 400, error: 'That code was already used.' };
    if (isOwner && !user.isOwner) {
      await store.setOwner(user.id, true);
      user = { ...user, isOwner: true, accountType: 'owner' };
    }
  }

  const token = (newToken || (() => crypto.randomBytes(32).toString('base64url')))();
  await store.createSession({ userId: user.id, tokenHash: hashToken(token), expiresAt: new Date(now.getTime() + SESSION_MS) });
  return { ok: true, token, user };
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0) out[part.slice(0, at).trim()] = decodeURIComponent(part.slice(at + 1).trim());
  }
  return out;
}

function sessionCookie(token, maxAgeMs = SESSION_MS) {
  return `sid=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${Math.floor(maxAgeMs / 1000)}`;
}

// A request that changes something must come from our own page, never another website.
function sameOrigin(origin, appUrl) {
  if (!origin) return false;
  try { return new URL(origin).origin === new URL(appUrl).origin; } catch (err) { return false; }
}

module.exports = {
  CODE_TTL_MS, RESEND_MS, MAX_CODES_PER_HOUR, MAX_ATTEMPTS, SESSION_MS,
  normalizePhone, hashCode, hashToken, validateNewAccount,
  issueCode, verifyCode, parseCookies, sessionCookie, sameOrigin,
};
