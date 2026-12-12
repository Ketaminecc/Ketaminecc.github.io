'use strict';

/* Persistent abuse controls for the account endpoints. The in-memory limiter
   still stops bursts, but these checks survive restarts and cover a whole
   subnet, so rotating the last IPv4 octet or IPv6 host does not reset them. */

const crypto = require('crypto');
const { db, isBlacklisted } = require('./db');
const { clientIp, ipSubnet, normalizeEmail, hmac } = require('./security');

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

function envInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

const LIMITS = Object.freeze({
  signupIp24h: envInt('SECURITY_SIGNUP_IP_24H', 3),
  signupIp7d: envInt('SECURITY_SIGNUP_IP_7D', 6),
  signupSubnet24h: envInt('SECURITY_SIGNUP_SUBNET_24H', 12),
  signupSubnet7d: envInt('SECURITY_SIGNUP_SUBNET_7D', 30),
  signupEmail30d: envInt('SECURITY_SIGNUP_EMAIL_30D', 2),
  signupGlobalHour: envInt('SECURITY_SIGNUP_GLOBAL_HOUR', 20),
  signupGlobalDay: envInt('SECURITY_SIGNUP_GLOBAL_DAY', 100),
  signupAttemptsIp24h: envInt('SECURITY_SIGNUP_ATTEMPTS_IP_24H', 12),
  signupAttemptsSubnet24h: envInt('SECURITY_SIGNUP_ATTEMPTS_SUBNET_24H', 40),
  loginIpEmail15m: envInt('SECURITY_LOGIN_IP_EMAIL_15M', 8),
  loginIp15m: envInt('SECURITY_LOGIN_IP_15M', 20),
  loginSubnet15m: envInt('SECURITY_LOGIN_SUBNET_15M', 60),
});

function canonicalEmail(email) {
  const value = normalizeEmail(email);
  const at = value.lastIndexOf('@');
  if (at <= 0 || at === value.length - 1) return value;
  let local = value.slice(0, at);
  const domain = value.slice(at + 1) === 'googlemail.com' ? 'gmail.com' : value.slice(at + 1);
  const plus = local.indexOf('+');
  if (plus > 0) local = local.slice(0, plus);
  if (domain === 'gmail.com') local = local.replace(/\./g, '');
  return `${local}@${domain}`;
}

function emailAbuseKey(email) {
  return hmac(`signup-email:${canonicalEmail(email)}`);
}

function newAttemptId() {
  return `sec_${crypto.randomBytes(12).toString('hex')}`;
}

function insertAttempt({ kind, outcome, ip, subnet, emailKey, userId = null, detail = null }) {
  const id = newAttemptId();
  db.prepare(
    `INSERT INTO security_attempts
       (id, kind, outcome, ip, subnet, email_key, user_id, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    kind,
    outcome,
    ip || null,
    subnet || null,
    emailKey || null,
    userId || null,
    detail ? JSON.stringify(detail) : null,
    Date.now()
  );
  return id;
}

function countSignups(field, value, since) {
  if (!['ip', 'subnet', 'email_key'].includes(field)) throw new Error('Invalid security field');
  return db
    .prepare(
      `SELECT COUNT(*) AS n
         FROM security_attempts
        WHERE kind = 'signup'
          AND outcome IN ('created', 'pending')
          AND ${field} = ?
          AND created_at >= ?`
    )
    .get(value, since).n;
}

function countAttempts(field, value, since) {
  if (!['ip', 'subnet'].includes(field)) throw new Error('Invalid security field');
  return db
    .prepare(
      `SELECT COUNT(*) AS n
         FROM security_attempts
        WHERE kind = 'signup' AND ${field} = ? AND created_at >= ?`
    )
    .get(value, since).n;
}

function countGlobalSignups(since) {
  return db
    .prepare(
      `SELECT COUNT(*) AS n
         FROM security_attempts
        WHERE kind = 'signup'
          AND outcome IN ('created', 'pending')
          AND created_at >= ?`
    )
    .get(since).n;
}

function signupLimitError(reason, retryAfter) {
  const error = new Error(
    'Too many accounts have been created from this connection. Try again later or contact support.'
  );
  error.status = 429;
  error.code = 'SIGNUP_LIMITED';
  error.retryAfter = Math.max(1, Math.ceil(retryAfter));
  error.reason = reason;
  return error;
}

function notEligibleError(message = 'This account is not eligible for registration.') {
  const error = new Error(message);
  error.status = 403;
  error.code = 'SIGNUP_BLOCKED';
  return error;
}

function loginLimitError(retryAfter) {
  const error = new Error('Too many failed sign-in attempts. Try again later.');
  error.status = 429;
  error.code = 'LOGIN_LIMITED';
  error.retryAfter = Math.max(1, Math.ceil(retryAfter));
  return error;
}

function sendError(res, err) {
  const status = Number(err.status) || 500;
  const retryAfter = Number(err.retryAfter) || 0;
  if (retryAfter > 0) res.setHeader('Retry-After', String(retryAfter));
  return res.status(status).json({
    error: err.message || 'Request blocked.',
    code: err.code || null,
    retryAfter: retryAfter || null,
  });
}

/* Checks and reserves a signup slot in one transaction. The reservation is
   counted as a pending account so two concurrent requests cannot both take
   the last slot. A rejected request releases it. */
function beginSignup(req, email) {
  const ip = clientIp(req);
  const subnet = ipSubnet(ip);
  const emailKey = emailAbuseKey(email);
  const now = Date.now();
  let attemptId = null;
  let blocked = null;

  db.exec('BEGIN IMMEDIATE');
  try {
    if (isBlacklisted('ip', ip) || isBlacklisted('email', normalizeEmail(email))) {
      insertAttempt({
        kind: 'signup',
        outcome: 'blocked',
        ip,
        subnet,
        emailKey,
        detail: { reason: 'blacklist' },
      });
      blocked = notEligibleError();
    } else {
      const checks = [
        {
          name: 'ip24h',
          count: countSignups('ip', ip, now - DAY),
          limit: LIMITS.signupIp24h,
          retryAfter: DAY,
        },
        {
          name: 'ip7d',
          count: countSignups('ip', ip, now - 7 * DAY),
          limit: LIMITS.signupIp7d,
          retryAfter: 7 * DAY,
        },
        {
          name: 'subnet24h',
          count: countSignups('subnet', subnet, now - DAY),
          limit: LIMITS.signupSubnet24h,
          retryAfter: DAY,
        },
        {
          name: 'subnet7d',
          count: countSignups('subnet', subnet, now - 7 * DAY),
          limit: LIMITS.signupSubnet7d,
          retryAfter: 7 * DAY,
        },
        {
          name: 'email30d',
          count: countSignups('email_key', emailKey, now - 30 * DAY),
          limit: LIMITS.signupEmail30d,
          retryAfter: 30 * DAY,
        },
        {
          name: 'globalHour',
          count: countGlobalSignups(now - HOUR),
          limit: LIMITS.signupGlobalHour,
          retryAfter: HOUR,
        },
        {
          name: 'globalDay',
          count: countGlobalSignups(now - DAY),
          limit: LIMITS.signupGlobalDay,
          retryAfter: DAY,
        },
        {
          name: 'attemptsIp24h',
          count: countAttempts('ip', ip, now - DAY),
          limit: LIMITS.signupAttemptsIp24h,
          retryAfter: DAY,
        },
        {
          name: 'attemptsSubnet24h',
          count: countAttempts('subnet', subnet, now - DAY),
          limit: LIMITS.signupAttemptsSubnet24h,
          retryAfter: DAY,
        },
      ];
      const over = checks.find((check) => check.count >= check.limit);
      if (over) {
        insertAttempt({
          kind: 'signup',
          outcome: 'blocked',
          ip,
          subnet,
          emailKey,
          detail: { reason: over.name, count: over.count, limit: over.limit },
        });
        blocked = signupLimitError(over.name, over.retryAfter / 1000);
      } else {
        attemptId = insertAttempt({ kind: 'signup', outcome: 'pending', ip, subnet, emailKey });
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* already rolled back */
    }
    throw err;
  }

  if (blocked) throw blocked;
  return { id: attemptId, ip, subnet, emailKey };
}

function finishSignup(attemptId, outcome, userId = null) {
  if (!attemptId) return;
  try {
    db.prepare('UPDATE security_attempts SET outcome = ?, user_id = ? WHERE id = ?').run(
      outcome,
      userId || null,
      attemptId
    );
  } catch (err) {
    console.error('[security] could not finish signup attempt:', err.message);
  }
}

function assertLoginAllowed(req, email) {
  const ip = clientIp(req);
  const subnet = ipSubnet(ip);
  const emailKey = emailAbuseKey(email);
  const now = Date.now();
  const since = now - 15 * MINUTE;

  if (isBlacklisted('ip', ip)) {
    throw notEligibleError('Sign-in is restricted for this connection.');
  }

  const byIpEmail = db
    .prepare(
      `SELECT COUNT(*) AS n
         FROM security_attempts
        WHERE kind = 'login' AND outcome = 'failed'
          AND ip = ? AND email_key = ? AND created_at >= ?`
    )
    .get(ip, emailKey, since).n;
  const byIp = db
    .prepare(
      `SELECT COUNT(*) AS n
         FROM security_attempts
        WHERE kind = 'login' AND outcome = 'failed'
          AND ip = ? AND created_at >= ?`
    )
    .get(ip, since).n;
  const bySubnet = db
    .prepare(
      `SELECT COUNT(*) AS n
         FROM security_attempts
        WHERE kind = 'login' AND outcome = 'failed'
          AND subnet = ? AND created_at >= ?`
    )
    .get(subnet, since).n;

  const over =
    byIpEmail >= LIMITS.loginIpEmail15m ||
    byIp >= LIMITS.loginIp15m ||
    bySubnet >= LIMITS.loginSubnet15m;
  if (!over) return { ip, subnet, emailKey };

  insertAttempt({
    kind: 'login',
    outcome: 'blocked',
    ip,
    subnet,
    emailKey,
    detail: { byIpEmail, byIp, bySubnet },
  });
  throw loginLimitError((15 * MINUTE) / 1000);
}

function recordLoginFailure(req, email) {
  const ip = clientIp(req);
  insertAttempt({
    kind: 'login',
    outcome: 'failed',
    ip,
    subnet: ipSubnet(ip),
    emailKey: emailAbuseKey(email),
  });
}

function recordLoginSuccess(req, email) {
  const ip = clientIp(req);
  const emailKey = emailAbuseKey(email);
  db.prepare(
    `DELETE FROM security_attempts
      WHERE kind = 'login' AND outcome = 'failed'
        AND ip = ? AND email_key = ? AND created_at >= ?`
  ).run(ip, emailKey, Date.now() - 15 * MINUTE);
  insertAttempt({
    kind: 'login',
    outcome: 'success',
    ip,
    subnet: ipSubnet(ip),
    emailKey,
  });
}

function overview() {
  const now = Date.now();
  const since = now - DAY;
  const count = (sql, ...params) => db.prepare(sql).get(...params).n;
  return {
    limits: LIMITS,
    signups24h: countGlobalSignups(since),
    blockedSignups24h: count(
      "SELECT COUNT(*) AS n FROM security_attempts WHERE kind = 'signup' AND outcome = 'blocked' AND created_at >= ?",
      since
    ),
    failedLogins24h: count(
      "SELECT COUNT(*) AS n FROM security_attempts WHERE kind = 'login' AND outcome = 'failed' AND created_at >= ?",
      since
    ),
    blockedLogins24h: count(
      "SELECT COUNT(*) AS n FROM security_attempts WHERE kind = 'login' AND outcome = 'blocked' AND created_at >= ?",
      since
    ),
    recent: db
      .prepare(
        `SELECT kind, outcome, ip, subnet, user_id, detail, created_at
           FROM security_attempts
          WHERE outcome IN ('blocked', 'failed')
          ORDER BY created_at DESC LIMIT 50`
      )
      .all(),
  };
}

function cleanup() {
  const now = Date.now();
  db.prepare('DELETE FROM security_attempts WHERE created_at < ?').run(now - 30 * DAY);
  db.prepare(
    "DELETE FROM security_attempts WHERE kind = 'signup' AND outcome = 'pending' AND created_at < ?"
  ).run(now - 2 * HOUR);
}

cleanup();
setInterval(cleanup, HOUR).unref();

module.exports = {
  LIMITS,
  canonicalEmail,
  emailAbuseKey,
  beginSignup,
  finishSignup,
  assertLoginAllowed,
  recordLoginFailure,
  recordLoginSuccess,
  sendError,
  overview,
};
