'use strict';

const crypto = require('crypto');
const net = require('net');
const { promisify } = require('util');
const config = require('./config');
const { keyPrefix } = require('./games');

const scrypt = promisify(crypto.scrypt);
const KEY = Buffer.from(config.encKey, 'hex');

// ── Tokens & hashes ──────────────────────────────────────────────────────────

function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function hmac(value, secret = config.encKey) {
  return crypto.createHmac('sha256', secret).update(String(value)).digest('hex');
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// ── Passwords (scrypt, no native deps) ───────────────────────────────────────

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scrypt(password, salt, 64, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt}$${derived.toString('hex')}`;
}

async function verifyPassword(password, stored) {
  try {
    const [scheme, n, r, p, salt, hash] = String(stored).split('$');
    if (scheme !== 'scrypt') return false;
    const derived = await scrypt(password, salt, 64, { N: Number(n), r: Number(r), p: Number(p) });
    const expected = Buffer.from(hash, 'hex');
    if (expected.length !== derived.length) return false;
    return crypto.timingSafeEqual(expected, derived);
  } catch {
    return false;
  }
}

// ── AES-256-GCM ──────────────────────────────────────────────────────────────

function encryptText(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const ct = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString('base64url')}.${tag.toString('base64url')}.${ct.toString('base64url')}`;
}

function decryptText(payload) {
  if (typeof payload !== 'string' || !payload.startsWith('v1.')) {
    throw new Error('Unsupported ciphertext');
  }
  const [, ivB64, tagB64, ctB64] = payload.split('.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', KEY, Buffer.from(ivB64, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64url')), decipher.final()]).toString('utf8');
}

function encryptJSON(value) {
  return encryptText(JSON.stringify(value));
}

function decryptJSON(payload) {
  return JSON.parse(decryptText(payload));
}

// ── Identifiers ──────────────────────────────────────────────────────────────

const KEY_ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';

function randomChars(length, alphabet = KEY_ALPHABET) {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i += 1) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

function generateLicenseKey(game = 'cs2') {
  const groups = Array.from({ length: 4 }, () => randomChars(5));
  return `${keyPrefix(game)}-${groups.join('-')}`;
}

function normalizeLicenseKey(key) {
  return String(key || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .replace(/^KET/, '');
}

function licenseHash(key) {
  return hmac(`license:${normalizeLicenseKey(key)}`);
}

function keyPreview(key) {
  const value = String(key || '');
  const prefix = value.split('-')[0] || 'KET';
  const clean = value.replace(/^[A-Z]+-/, '');
  return `${prefix}-•••••-•••••-•••••-${clean.slice(-5)}`;
}

function generateVerifyCode() {
  const raw = randomChars(8);
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

function normalizeVerifyCode(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function verifyCodeHash(code) {
  return hmac(`verify:${normalizeVerifyCode(code)}`);
}

const ORDER_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateOrderNumber() {
  const d = new Date();
  const y = String(d.getUTCFullYear()).slice(2);
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `KT-${y}${m}${day}-${randomChars(5, ORDER_ALPHABET)}`;
}

function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
}

// ── Email ────────────────────────────────────────────────────────────────────

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function validEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) && email.length <= 254;
}

// ── Cookies ──────────────────────────────────────────────────────────────────

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  header.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx === -1) return;
    const name = part.slice(0, idx).trim();
    if (!name) return;
    try {
      out[name] = decodeURIComponent(part.slice(idx + 1).trim());
    } catch {
      out[name] = part.slice(idx + 1).trim();
    }
  });
  return out;
}

// ── Client IPs ───────────────────────────────────────────────────────────────

function normalizeIp(value) {
  let ip = String(value || '').trim();
  if (!ip) return '';
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  const zone = ip.indexOf('%');
  if (zone !== -1) ip = ip.slice(0, zone);
  if (ip.toLowerCase().startsWith('::ffff:')) {
    const v4 = ip.slice(7);
    if (net.isIP(v4) === 4) return v4;
  }
  const version = net.isIP(ip);
  if (version === 4) return ip;
  if (version === 6) return ip.toLowerCase();
  return '';
}

function isLocalPeer(ip) {
  const version = net.isIP(ip);
  if (version === 4) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  if (version === 6) {
    if (ip === '::1') return true;
    const first = parseInt(ip.split(':')[0] || '0', 16);
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
  }
  return false;
}

/* The tunnel connects from loopback, so Cloudflare's client header is trusted
   only for local peers. A direct public connection cannot spoof it; its socket
   address is used instead of the proxy-derived req.ip. */
function clientIp(req) {
  const peer = normalizeIp(req.socket?.remoteAddress);
  if (peer && isLocalPeer(peer)) {
    const cf = normalizeIp(req.headers?.['cf-connecting-ip']);
    if (cf) return cf;
    const real = normalizeIp(req.headers?.['x-real-ip']);
    if (real) return real;
    return normalizeIp(req.ip) || peer;
  }
  return peer || normalizeIp(req.ip) || 'unknown';
}

function expandIpv6(ip) {
  let value = ip.toLowerCase();
  if (value.includes('.')) {
    const index = value.lastIndexOf(':');
    const v4 = value.slice(index + 1).split('.').map(Number);
    if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    value =
      value.slice(0, index + 1) +
      ((v4[0] << 8) | v4[1]).toString(16) +
      ':' +
      ((v4[2] << 8) | v4[3]).toString(16);
  }
  const halves = value.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  const groups = [...left, ...Array(missing).fill('0'), ...right];
  const nums = groups.map((group) => parseInt(group || '0', 16));
  if (nums.length !== 8 || nums.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null;
  return nums;
}

/* One IPv4 /24 or IPv6 /64. This makes cheap IP rotation inside the same
   provider block hit the same bucket instead of resetting it. */
function ipSubnet(ip) {
  const normalized = normalizeIp(ip);
  const version = net.isIP(normalized);
  if (version === 4) return `${normalized.split('.').slice(0, 3).join('.')}.0/24`;
  if (version === 6) {
    const groups = expandIpv6(normalized);
    if (groups) return `${groups.slice(0, 4).map((n) => n.toString(16)).join(':')}::/64`;
  }
  return 'unknown';
}

// ── Rate limiting (in-memory, single process) ───────────────────────────────

const buckets = new Map();

function rateLimit({ windowMs, max, key = 'default' }) {
  return (req, res, next) => {
    const now = Date.now();
    const ip = clientIp(req);
    const bucketKey = `${key}:${ip}`;
    let bucket = buckets.get(bucketKey);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(bucketKey, bucket);
    }
    bucket.count += 1;
    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, max - bucket.count)));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(bucket.resetAt / 1000)));
    if (bucket.count > max) {
      res.setHeader('Retry-After', String(Math.ceil((bucket.resetAt - now) / 1000)));
      return res.status(429).json({
        error: 'Too many requests. Please slow down.',
        code: 'RATE_LIMITED',
      });
    }
    return next();
  };
}

setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key);
  }
}, 60_000).unref();

// ── CSRF / origin guard ──────────────────────────────────────────────────────

function cors(req, res, next) {
  const origin = req.headers.origin;
  const allowed = Boolean(origin && config.allowedOrigins.includes(origin));
  if (allowed) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, Authorization');
    res.setHeader('Access-Control-Max-Age', '86400');
  }
  if (req.method === 'OPTIONS') {
    if (origin && !allowed) return res.status(403).json({ error: 'Origin not allowed' });
    return res.status(204).end();
  }
  return next();
}

function originGuard(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.headers.origin;
  if (!origin) return next(); // non-browser clients (bot, curl) do not send cookies
  let host;
  try {
    host = new URL(origin).host;
  } catch {
    return res.status(403).json({ error: 'Invalid origin' });
  }
  const allowed = new Set([req.headers.host, ...config.allowedOrigins.map((value) => new URL(value).host)]);
  if (!allowed.has(host)) return res.status(403).json({ error: 'Cross-origin request blocked' });
  return next();
}

module.exports = {
  randomToken,
  sha256,
  hmac,
  safeEqual,
  hashPassword,
  verifyPassword,
  encryptText,
  decryptText,
  encryptJSON,
  decryptJSON,
  generateLicenseKey,
  normalizeLicenseKey,
  licenseHash,
  keyPreview,
  generateVerifyCode,
  normalizeVerifyCode,
  verifyCodeHash,
  generateOrderNumber,
  newId,
  normalizeEmail,
  validEmail,
  parseCookies,
  normalizeIp,
  clientIp,
  ipSubnet,
  rateLimit,
  cors,
  originGuard,
};
