const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const auth = require('./auth');
const express = require('express');
const config = require('../config');
const logger = require('../logger');
const {mountMetrics} = require('../metrics');
const statusRoutes = require('./routes/status');
const configRoutes = require('./routes/config');
const tradesRoutes = require('./routes/trades');
const imagesRoutes = require('./routes/images');
const eventsRoutes = require('./routes/events');
const offersRoutes = require('./routes/offers');
const inventoryRoutes = require('./routes/inventory');
const {router: wishlistRoutes} = require('./routes/wishlist');
const extRoutes = require('./routes/ext');
const userscriptRoutes = require('./routes/userscript');

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

// Lockout after too many wrong passwords or tokens from one IP.
const MAX_FAILED_LOGINS = 10;
const LOCKOUT_MS = 15 * 60 * 1000;

// One lockout per secret: a correct API token does not reset failed logins, and the other way round.
// label: name in the log.
function createLockout(label) {
  const failed = new Map(); // ip -> { count, resetAt }

  function isLockedOut(ip) {
    const entry = failed.get(ip);
    if (!entry) {
      return false;
    }
    if (entry.resetAt <= Date.now()) {
      failed.delete(ip);
      return false;
    }
    return entry.count >= MAX_FAILED_LOGINS;
  }

  function recordFailure(ip) {
    const now = Date.now();
    // Remove old entries, so the map does not grow forever.
    for (const [key, entry] of failed) {
      if (entry.resetAt <= now) {
        failed.delete(key);
      }
    }
    const entry = failed.get(ip) || {count: 0, resetAt: now + LOCKOUT_MS};
    entry.count++;
    failed.set(ip, entry);
    if (entry.count === MAX_FAILED_LOGINS) {
      logger.warn(`${label}: too many failed attempts from ${ip}, locked for ${LOCKOUT_MS / 60000} min`);
    }
  }

  return {isLockedOut, recordFailure, clear: (ip) => failed.delete(ip)};
}

const loginLockout = createLockout('Web UI');
const apiLockout = createLockout('Wishlist API');

// Compare in constant time. Hashing first gives both buffers the same length.
function safeEqual(a, b) {
  const hash = (s) => crypto.createHash('sha256').update(String(s)).digest();
  return crypto.timingSafeEqual(hash(a), hash(b));
}

// Auth middleware for the web UI.
// With WEB_AUTH_TOKEN: a session cookie from the login page. Basic auth in the
// Authorization header still works for scripts, but the server never asks for it.
// So the browser never shows its own login dialog.
// Without token: only requests with a loopback Host header. This blocks DNS
// rebinding, where a foreign website sends requests to 127.0.0.1 in the browser.
function requireAuth(req, res, next) {
  const token = config.web_auth_token;
  if (!token) {
    if (LOOPBACK_HOSTS.has(req.hostname)) {
      return next();
    }
    return res.status(403).send('Forbidden: set WEB_AUTH_TOKEN to allow access via this host name');
  }

  const ip = req.ip;
  if (loginLockout.isLockedOut(ip)) {
    return res.status(429).json({error: 'Too many wrong passwords. Try again in 15 minutes.'});
  }

  if (auth.verifySession(token, auth.readCookie(req))) {
    return next();
  }

  const header = req.headers.authorization || '';
  const [scheme, encoded] = header.split(' ');
  if (scheme === 'Basic' && encoded) {
    const decoded = Buffer.from(encoded, 'base64').toString('utf8');
    const pass = decoded.slice(decoded.indexOf(':') + 1);
    if (safeEqual(pass, token)) {
      loginLockout.clear(ip);
      return next();
    }
    loginLockout.recordFailure(ip);
  }

  // API calls get JSON, the web UI then opens the login page. Pages redirect directly.
  if (req.originalUrl.startsWith('/api/') || req.originalUrl.startsWith('/images/')) {
    return res.status(401).json({error: 'Sign in required'});
  }
  return res.redirect(303, '/login');
}

// ---- Login page ----
// Server-rendered, so it works without JavaScript. Messages come from fixed codes,
// never from user input.
const LOGIN_TEMPLATE = fs.readFileSync(path.join(__dirname, 'login.html'), 'utf8');
const LOGIN_MESSAGES = {
  wrong: 'Wrong password. Use the value of WEB_AUTH_TOKEN from your .env file.',
  locked: 'Too many wrong passwords. Try again in 15 minutes.',
  out: 'You are signed out.',
};

function renderLogin(code) {
  const message = LOGIN_MESSAGES[code];
  const isError = code === 'wrong' || code === 'locked';
  return LOGIN_TEMPLATE
      .replace('<!--MESSAGE-->', message
          ? `<p id="loginMessage" class="login-message${isError ? ' is-error' : ''}" role="${isError ? 'alert' : 'status'}">${message}</p>`
          : '')
      .replace('data-invalid', isError ? 'aria-invalid="true" aria-describedby="loginMessage passwordHint"'
          : 'aria-describedby="passwordHint"');
}

function mountLogin(app) {
  // Login page assets need no session. Fonts are public files (SIL OFL).
  app.get('/login.css', (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.css')));
  app.get('/login.js', (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.js')));
  app.get('/tokens.css', (req, res) => res.sendFile(path.join(__dirname, 'public', 'tokens.css')));
  app.use('/fonts', express.static(path.join(__dirname, 'public', 'fonts'), {maxAge: '30d', immutable: true}));

  app.get('/login', (req, res) => {
    const token = config.web_auth_token;
    if (!token || auth.verifySession(token, auth.readCookie(req))) {
      return res.redirect(303, '/');
    }
    res.type('html').send(renderLogin(String(req.query.m || '')));
  });

  app.post('/login', express.urlencoded({extended: false, limit: '2kb'}), (req, res) => {
    const token = config.web_auth_token;
    if (!token) {
      return res.redirect(303, '/');
    }
    const ip = req.ip;
    if (loginLockout.isLockedOut(ip)) {
      return res.redirect(303, '/login?m=locked');
    }
    if (!safeEqual(String(req.body?.password ?? ''), token)) {
      loginLockout.recordFailure(ip);
      return res.redirect(303, loginLockout.isLockedOut(ip) ? '/login?m=locked' : '/login?m=wrong');
    }
    loginLockout.clear(ip);
    const session = auth.createSession(token);
    res.cookie(auth.COOKIE_NAME, session.value, auth.cookieOptions(req, session.maxAgeMs));
    logger.info(`Web UI: sign in from ${ip}`);
    return res.redirect(303, '/');
  });

  // Plain form POST. A forged sign out from another site only signs you out.
  app.post('/logout', (req, res) => {
    res.clearCookie(auth.COOKIE_NAME, auth.cookieOptions(req));
    return res.redirect(303, config.web_auth_token ? '/login?m=out' : '/');
  });
}

// Auth for the external wishlist API (userscript). Token in "Authorization: Bearer <token>".
// Without WISHLIST_API_TOKEN the API is off. No Host check: a foreign page does not know the token,
// and browsers never send this header by themselves. So DNS rebinding and CSRF do not work here.
function requireApiToken(req, res, next) {
  const token = config.wishlist_api_token;
  if (!token) {
    return res.status(404).json({error: 'Wishlist API is off. Set WISHLIST_API_TOKEN in the config.'});
  }
  const ip = req.ip;
  if (apiLockout.isLockedOut(ip)) {
    return res.status(429).json({error: 'Too many wrong tokens. Try again in 15 minutes.'});
  }
  const [scheme, value] = (req.headers.authorization || '').split(' ');
  if (scheme === 'Bearer' && value && safeEqual(value, token)) {
    apiLockout.clear(ip);
    return next();
  }
  apiLockout.recordFailure(ip);
  return res.status(401).json({error: 'Wrong or missing token. Set the token in the Tampermonkey menu.'});
}

// CSRF guard for write requests. A foreign website can send a simple POST
// (form, text/plain) without a CORS preflight. application/json needs a preflight,
// and this server allows no CORS. The SameSite=Strict cookie is a second guard.
function requireJson(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    return next();
  }
  if (!req.is('application/json')) {
    return res.status(415).json({error: 'Content-Type must be application/json'});
  }
  return next();
}

function startServer() {
  const app = express();
  app.use(express.json());

  // /metrics stays open always (Prometheus scraping, part of headless mode).
  mountMetrics(app);

  if (config.web_ui_enabled) {
    mountLogin(app);
    // Userscript API and the script file. Own auth, so before the session check.
    app.use('/ext', requireApiToken, requireJson, extRoutes);
    app.use('/userscript', userscriptRoutes);
    app.use('/api', requireAuth, requireJson);
    // Tells the web UI if sign out makes sense
    app.get('/api/session', (req, res) => res.json({authEnabled: !!config.web_auth_token}));
    app.use('/api/status', statusRoutes);
    app.use('/api/config', configRoutes);
    app.use('/api/events', eventsRoutes);
    app.use('/api/offers', offersRoutes);
    app.use('/api/inventory', inventoryRoutes);
    app.use('/api/wishlist', wishlistRoutes);
    app.use('/api', tradesRoutes);
    app.use('/images', requireAuth, imagesRoutes);

    app.use(requireAuth, express.static(path.join(__dirname, 'public')));
    logger.info('Web UI enabled');
    if (!config.web_auth_token) {
      logger.warn('Web UI has no WEB_AUTH_TOKEN. Access only via localhost/127.0.0.1.');
    }
  } else {
    logger.info('Web UI disabled (headless mode). Only /metrics is served');
  }

  const port = parseInt(config.port);
  const host = config.web_host || '127.0.0.1';
  return app.listen(port, host,
      () => logger.info(`Server running on ${host}:${port}`));
}

module.exports = {startServer};
