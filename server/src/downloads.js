'use strict';

// Build downloads are not static paths.
//
// The setup guide asks the server for a link when the button is pressed, the
// server mints a single-use ticket that lives for two minutes, and /d/<token>
// streams the file exactly once. There is no href in the markup to copy: the
// anchor is a button, and even a copied /d/... URL is dead after one use.
//
// Both the ticket and the loader module endpoints require an active license for
// the game being fetched. A signed-in account with no license gets a 403 before
// any file path is resolved, so the builds cannot be pulled anonymously.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');

const { db } = require('./db');
const { requireUser } = require('./auth');
const { licenseStatus } = require('./orders');
const { verifyToken } = require('./licensing');
const games = require('./games');

const router = express.Router();

// Kept outside the public site folder: the builds are never served by a static
// route, only through a ticket.
const buildDir = path.join(__dirname, '..', 'builds');

const BUILD_LABELS = {
  cs2: 'CS2',
  rust: 'Rust',
  roblox: 'Roblox',
};

const BUILDS = {
  cs2: { file: 'cs2.zip', game: 'cs2' },
  rust: { file: 'rust.zip', game: 'rust' },
  roblox: { file: 'roblox-external.zip', game: 'roblox' },
};

// Every download gets a fresh random attachment name. The file on disk keeps a
// stable name so a deploy can replace it in place, but the browser never sees
// that name and no two downloads share a zip filename.
function randomZipName() {
  return `${crypto.randomBytes(8).toString('hex')}.zip`;
}

// The Rust bundle is renamed on every package: the zip and the loader inside it
// carry a stem generated at build time, so the same file never covers two
// releases. downloads.js learns the current zip from manifest.json, which
// package.ps1 rewrites last - so a build is either fully staged and named, or
// the previous one keeps serving.
const manifestPath = path.join(buildDir, 'manifest.json');
let manifestCache = { stamp: -1, data: null };

function rustManifest() {
  try {
    const stat = fs.statSync(manifestPath);
    // Re-read whenever the file changes; the server is not restarted on deploy.
    if (manifestCache.data && manifestCache.stamp === stat.mtimeMs) return manifestCache.data;
    const data = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifestCache = { stamp: stat.mtimeMs, data };
    return data;
  } catch {
    manifestCache = { stamp: -1, data: null };
    return null;
  }
}

/* Resolves a product to the file actually on disk. Everything else keeps its
   static entry; Rust asks the manifest first and falls back to the old name so
   an un-rebuilt server still serves a bundle that was staged by hand. */
function buildEntry(product) {
  if (product === 'rust') {
    const entry = rustManifest()?.rust;
    if (entry && entry.zip) return { file: entry.zip, game: 'rust' };
  }
  return BUILDS[product] || null;
}

// What each loader pulls after sign in. CS2 needs one internal module; Rust
// needs its external client plus the kernel driver the loader maps.
const LOADER_BUILDS = {
  cs2: { client: 'cs2_internal.dll', driver: null },
  rust: { client: 'rust_client.exe', driver: 'rust_driver.sys' },
};

const LOADER_DLL = LOADER_BUILDS.cs2.client;

const TICKET_TTL_MS = 2 * 60 * 1000;
const tickets = new Map();

function pruneTickets() {
  const now = Date.now();
  for (const [token, ticket] of tickets) if (ticket.expiresAt <= now) tickets.delete(token);
}

function buildId(file) {
  const stat = fs.statSync(file);
  return crypto
    .createHash('sha256')
    .update(`${stat.size}:${Math.floor(stat.mtimeMs)}`)
    .digest('hex')
    .slice(0, 16);
}

// ── License checks ───────────────────────────────────────────────────────────

function licenseGame(row) {
  return String(row?.game || 'cs2').trim().toLowerCase();
}

/* An active, non-blacklisted key for exactly this game. A CS2 key must not
   unlock the Rust build, and a Rust key must not unlock the CS2 loader. */
function activeLicenseFor(userId, game) {
  const rows = db
    .prepare(
      `SELECT l.*, u.blacklisted AS user_blacklisted
         FROM licenses l
         LEFT JOIN users u ON u.id = l.user_id
        WHERE l.user_id = ?`
    )
    .all(String(userId));

  return (
    rows.find(
      (row) =>
        !row.user_blacklisted &&
        licenseGame(row) === game &&
        licenseStatus(row) === 'active'
    ) || null
  );
}

function bearerToken(req) {
  const match = String(req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  if (match) return match[1].trim();
  return String(req.query?.token || '').trim();
}

/* Missing game means the original CS2 client. Rust always asks for rust. */
function requestedLoaderGame(req) {
  const raw = String(req.query?.game || req.body?.game || '').trim().toLowerCase();
  if (!raw) return 'cs2';
  return games.isGame(raw) ? raw : null;
}

/* The desktop client authenticates with the license session token it got from
   /api/license/login; it has no site cookie. */
function requireLoaderLicense(req, res, next) {
  const game = requestedLoaderGame(req);
  if (!game) return res.status(400).json({ error: 'Unknown game.' });

  const claims = verifyToken(bearerToken(req));
  if (!claims) {
    return res.status(401).json({ error: 'Sign in with an active license to download the module.' });
  }

  const row = db.prepare('SELECT * FROM licenses WHERE id = ?').get(String(claims.lid));
  if (!row || licenseGame(row) !== game || licenseStatus(row) !== 'active') {
    return res.status(403).json({ error: `An active ${BUILD_LABELS[game]} license is required.` });
  }

  req.license = row;
  req.loaderGame = game;
  return next();
}

function loaderFile(req, kind) {
  const entry = LOADER_BUILDS[req.loaderGame] || null;
  const name = entry && entry[kind];
  return name ? path.join(buildDir, name) : null;
}

function sendLoaderFile(req, res, kind) {
  const file = loaderFile(req, kind);
  if (!file) {
    return res
      .status(404)
      .type('text/plain')
      .send(kind === 'driver' ? 'No driver build for this game' : 'No loader build for this game');
  }
  if (!fs.existsSync(file)) return res.status(503).type('text/plain').send('Build is not uploaded yet');

  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('X-Build-Id', buildId(file));
  return res.sendFile(file);
}

// ── Ticket issue ─────────────────────────────────────────────────────────────

router.get('/downloads/:product', requireUser, (req, res) => {
  const entry = buildEntry(String(req.params.product || '').toLowerCase());
  if (!entry) return res.status(404).json({ error: 'Unknown build' });

  const license = activeLicenseFor(req.user.id, entry.game);
  if (!license) {
    return res.status(403).json({
      error: `An active ${BUILD_LABELS[entry.game] || entry.game} license is required for this build.`,
    });
  }

  const file = path.join(buildDir, entry.file);
  if (!fs.existsSync(file)) return res.status(503).json({ error: 'Build is not uploaded yet' });

  pruneTickets();
  const token = crypto.randomBytes(24).toString('base64url');
  const name = randomZipName();
  tickets.set(token, {
    file,
    name,
    expiresAt: Date.now() + TICKET_TTL_MS,
  });

  res.setHeader('Cache-Control', 'no-store');
  return res.json({ url: `/d/${token}`, name, expiresIn: TICKET_TTL_MS });
});

// ── Ticket redemption ────────────────────────────────────────────────────────

function redeem(req, res) {
  const token = String(req.params.token || '');
  const ticket = tickets.get(token);
  tickets.delete(token);

  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');

  if (!ticket || ticket.expiresAt <= Date.now()) {
    return res
      .status(410)
      .type('text/plain')
      .send('This download link has expired or was already used. Start the download again from the setup guide.');
  }

  res.setHeader('Content-Disposition', `attachment; filename="${ticket.name}"`);
  return res.sendFile(ticket.file, (err) => {
    if (err && !res.headersSent) res.status(500).type('text/plain').send('Download failed.');
  });
}

// ── Loader build (the desktop client, not a browser download) ────────────────

router.get('/loader/version', requireLoaderLicense, (req, res) => {
  const file = loaderFile(req, 'client');
  if (!file) return res.status(404).json({ error: 'No loader build for this game' });
  if (!fs.existsSync(file)) return res.status(503).json({ error: 'No loader build uploaded' });

  const stat = fs.statSync(file);
  const payload = { id: buildId(file), size: stat.size };
  const driver = loaderFile(req, 'driver');
  if (driver && fs.existsSync(driver)) {
    const driverStat = fs.statSync(driver);
    payload.driver = { id: buildId(driver), size: driverStat.size };
  }

  res.setHeader('Cache-Control', 'no-store');
  return res.json(payload);
});

router.get('/loader/build', requireLoaderLicense, (req, res) => {
  return sendLoaderFile(req, res, 'client');
});

router.get('/loader/driver', requireLoaderLicense, (req, res) => {
  return sendLoaderFile(req, res, 'driver');
});

module.exports = { router, redeem, LOADER_DLL, LOADER_BUILDS };
