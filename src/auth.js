'use strict';

// Reads the sign-in cookie set by POST /api/auth/verify and sets  req.user = { id, isOwner, status }.
// A missing, expired or unknown session gets 401. The cookie holds a random token; only its hash
// is stored, so a copy of the database cannot be used to sign in.

const { hashToken, parseCookies, sameOrigin } = require('./login');

function makeAuthenticate(store) {
  return async function authenticate(req, res, next) {
    try {
      const token = parseCookies(req.headers.cookie).sid;
      const user = token ? await store.userForSession(hashToken(token), new Date()) : null;
      if (!user) {
        res.status(401).json({ error: 'Sign in required.' });
        return;
      }
      req.user = { id: user.id, isOwner: user.isOwner, accountType: user.accountType, status: user.status };
      next();
    } catch (err) {
      next(err);
    }
  };
}

function requireOwner(req, res, next) {
  if (!req.user || !req.user.isOwner) {
    res.status(403).json({ error: 'Owner only.' });
    return;
  }
  next();
}

// Anything that changes data must come from our own page (blocks other sites from using a
// signed-in browser).
function makeSameOriginGuard(appUrl) {
  return function guard(req, res, next) {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') { next(); return; }
    if (!sameOrigin(req.headers.origin, appUrl)) {
      res.status(403).json({ error: 'Request not allowed.' });
      return;
    }
    next();
  };
}

module.exports = { makeAuthenticate, requireOwner, makeSameOriginGuard };
