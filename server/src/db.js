'use strict';

const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');
const {
  LICENSE_COLUMNS,
  LICENSE_COLUMN_SQL,
  LICENSE_TABLES,
  LICENSE_TABLE_LIST,
} = require('./license-tables');

const db = new DatabaseSync(path.join(config.dataDir, 'store.db'));

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    display_name TEXT,
    role TEXT NOT NULL DEFAULT 'customer',
    blacklisted INTEGER NOT NULL DEFAULT 0,
    store_balance_cents INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    last_login_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    role TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    ip TEXT,
    user_agent TEXT
  );

  CREATE TABLE IF NOT EXISTS products (
    id TEXT PRIMARY KEY,
    game TEXT NOT NULL DEFAULT 'cs2',
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    tagline TEXT,
    description TEXT,
    price_cents INTEGER NOT NULL,
    currency TEXT NOT NULL DEFAULT 'usd',
    duration_days INTEGER,
    features TEXT NOT NULL DEFAULT '[]',
    badge TEXT,
    note TEXT,
    sort INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    number TEXT NOT NULL UNIQUE,
    user_id TEXT NOT NULL,
    product_id TEXT,
    product_name TEXT NOT NULL,
    amount_cents INTEGER NOT NULL,
    currency TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    customer_email TEXT,
    stripe_session_id TEXT UNIQUE,
    stripe_payment_intent TEXT,
    created_at INTEGER NOT NULL,
    paid_at INTEGER,
    refunded_at INTEGER,
    expires_at INTEGER,
    discord_status TEXT,
    payment_method TEXT,
    payment_ref TEXT,
    payment_claimed_at INTEGER,
    meta TEXT
  );

  CREATE TABLE IF NOT EXISTS license_bindings (
    license_id TEXT PRIMARY KEY,
    hwid_hash TEXT NOT NULL,
    hwid_preview TEXT,
    email TEXT,
    first_ip TEXT,
    last_ip TEXT,
    bound_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    login_count INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS verify_codes (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL,
    code_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    used_by TEXT
  );

  CREATE TABLE IF NOT EXISTS blacklist (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    value TEXT NOT NULL UNIQUE,
    reason TEXT,
    created_at INTEGER NOT NULL,
    created_by TEXT
  );

  CREATE TABLE IF NOT EXISTS audit (
    id TEXT PRIMARY KEY,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT,
    detail TEXT,
    created_at INTEGER NOT NULL
  );

  /* Persistent abuse counters. Signup and login checks survive restarts and
     cover a whole subnet, not just the latest IP. */
  CREATE TABLE IF NOT EXISTS security_attempts (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    outcome TEXT NOT NULL,
    ip TEXT,
    subnet TEXT,
    email_key TEXT,
    user_id TEXT,
    detail TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT
  );

  /* Holiday economy. Balance movements are a ledger first: a checkout only
     reserves a pending debit, and the debit is posted when the order is paid.
     That way an abandoned checkout can never spend the same balance twice. */
  CREATE TABLE IF NOT EXISTS balance_ledger (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    order_id TEXT,
    delta_cents INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'posted',
    reason TEXT,
    meta TEXT,
    created_at INTEGER NOT NULL,
    posted_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS coupons (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    user_id TEXT,
    kind TEXT NOT NULL,
    value INTEGER NOT NULL,
    min_subtotal_cents INTEGER NOT NULL DEFAULT 0,
    max_uses INTEGER NOT NULL DEFAULT 1,
    uses INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    expires_at INTEGER,
    created_at INTEGER NOT NULL,
    used_at INTEGER,
    used_order_id TEXT,
    note TEXT
  );

  CREATE TABLE IF NOT EXISTS advent_claims (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    day INTEGER NOT NULL,
    claim_date TEXT NOT NULL,
    prize_type TEXT NOT NULL,
    prize_value INTEGER,
    prize_label TEXT NOT NULL,
    detail TEXT,
    status TEXT NOT NULL DEFAULT 'fulfilled',
    coupon_code TEXT,
    license_id TEXT,
    cash_id TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE(user_id, day)
  );

  CREATE TABLE IF NOT EXISTS advent_cash_prizes (
    id TEXT PRIMARY KEY,
    claim_id TEXT NOT NULL UNIQUE,
    user_id TEXT NOT NULL,
    amount_cents INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    method TEXT,
    handle TEXT,
    requested_at INTEGER,
    paid_at INTEGER,
    paid_ref TEXT,
    credited_at INTEGER,
    created_at INTEGER NOT NULL,
    meta TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id);
  CREATE INDEX IF NOT EXISTS idx_orders_created ON orders(created_at);
  CREATE INDEX IF NOT EXISTS idx_bindings_hwid ON license_bindings(hwid_hash);
  CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);
  CREATE INDEX IF NOT EXISTS idx_audit_created ON audit(created_at);
  CREATE INDEX IF NOT EXISTS idx_security_kind_time ON security_attempts(kind, created_at);
  CREATE INDEX IF NOT EXISTS idx_security_ip_time ON security_attempts(kind, ip, created_at);
  CREATE INDEX IF NOT EXISTS idx_security_subnet_time ON security_attempts(kind, subnet, created_at);
  CREATE INDEX IF NOT EXISTS idx_security_email_time ON security_attempts(kind, email_key, created_at);
  CREATE INDEX IF NOT EXISTS idx_balance_user ON balance_ledger(user_id, status);
  CREATE INDEX IF NOT EXISTS idx_balance_order ON balance_ledger(order_id);
  CREATE INDEX IF NOT EXISTS idx_coupons_user ON coupons(user_id, active);
  CREATE INDEX IF NOT EXISTS idx_coupons_code ON coupons(code);
  CREATE INDEX IF NOT EXISTS idx_advent_user ON advent_claims(user_id, day);
  CREATE INDEX IF NOT EXISTS idx_advent_cash_status ON advent_cash_prizes(status, created_at);
`);

function objectType(name) {
  const row = db.prepare('SELECT type FROM sqlite_master WHERE name = ?').get(name);
  return row ? row.type : null;
}

/* The key tables are deliberately separate. Each one can only hold its own
   game, so a bad write cannot put a Rust key in the CS2 pool or the reverse. */
function createLicenseTable(table, game) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${table} (
      id TEXT PRIMARY KEY,
      order_id TEXT,
      user_id TEXT,
      product_id TEXT,
      email TEXT,
      key_enc TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      key_preview TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      issued_at INTEGER NOT NULL,
      expires_at INTEGER,
      duration_days INTEGER,
      revoked_at INTEGER,
      note TEXT,
      game TEXT NOT NULL DEFAULT '${game}' CHECK (game = '${game}')
    );
    CREATE INDEX IF NOT EXISTS idx_${table}_user ON ${table}(user_id);
    CREATE INDEX IF NOT EXISTS idx_${table}_order ON ${table}(order_id);
    CREATE INDEX IF NOT EXISTS idx_${table}_email ON ${table}(email);
    CREATE INDEX IF NOT EXISTS idx_${table}_product_status ON ${table}(product_id, status);
  `);
}

/* The first advent build allowed only one door per UTC day. That rule was
   removed so players can catch up on every missed door, but SQLite cannot drop
   a table constraint in place. Rebuild once and keep every existing claim. */
function ensureAdventStorage() {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'advent_claims'")
    .get();
  if (!row || !/UNIQUE\s*\(\s*user_id\s*,\s*claim_date\s*\)/i.test(row.sql)) return;

  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`
      ALTER TABLE advent_claims RENAME TO advent_claims_old;
      CREATE TABLE advent_claims (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        day INTEGER NOT NULL,
        claim_date TEXT NOT NULL,
        prize_type TEXT NOT NULL,
        prize_value INTEGER,
        prize_label TEXT NOT NULL,
        detail TEXT,
        status TEXT NOT NULL DEFAULT 'fulfilled',
        coupon_code TEXT,
        license_id TEXT,
        cash_id TEXT,
        created_at INTEGER NOT NULL,
        UNIQUE(user_id, day)
      );
      INSERT INTO advent_claims
        (id, user_id, day, claim_date, prize_type, prize_value, prize_label, detail, status,
         coupon_code, license_id, cash_id, created_at)
      SELECT id, user_id, day, claim_date, prize_type, prize_value, prize_label, detail, status,
             coupon_code, license_id, cash_id, created_at
        FROM advent_claims_old;
      DROP TABLE advent_claims_old;
      DROP INDEX IF EXISTS idx_advent_user;
      CREATE INDEX idx_advent_user ON advent_claims(user_id, day);
    `);
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* already rolled back */
    }
    throw err;
  }
}

/* One-time move from the old shared licenses table. The copy is transactional:
   every old id must exist in one of the new tables before the old table is
   dropped, otherwise the whole migration rolls back and the server refuses to
   start with a half-migrated key store. */
function ensureLicenseStorage() {
  const legacy = objectType('licenses') === 'table';
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const [game, table] of Object.entries(LICENSE_TABLES)) createLicenseTable(table, game);

    if (legacy) {
      const oldCount = db.prepare('SELECT COUNT(*) AS c FROM licenses').get().c;
      const selectFor = (game) =>
        LICENSE_COLUMNS.map((column) => (column === 'game' ? `'${game}'` : `"${column}"`)).join(', ');
      db.exec(`
        INSERT OR IGNORE INTO cs2_licenses (${LICENSE_COLUMN_SQL})
        SELECT ${selectFor('cs2')} FROM licenses
         WHERE lower(COALESCE(game, '')) <> 'rust';
        INSERT OR IGNORE INTO rust_licenses (${LICENSE_COLUMN_SQL})
        SELECT ${selectFor('rust')} FROM licenses
         WHERE lower(COALESCE(game, '')) = 'rust';
      `);
      const missing = db
        .prepare(
          `SELECT COUNT(*) AS c
             FROM licenses old
            WHERE NOT EXISTS (SELECT 1 FROM cs2_licenses n WHERE n.id = old.id)
              AND NOT EXISTS (SELECT 1 FROM rust_licenses n WHERE n.id = old.id)`
        )
        .get().c;
      if (missing) throw new Error(`license split missed ${missing} row(s) of ${oldCount}`);
      db.exec('DROP TABLE licenses');
    }

    db.exec(`
      UPDATE cs2_licenses SET game = 'cs2' WHERE game IS NULL OR game <> 'cs2';
      UPDATE rust_licenses SET game = 'rust' WHERE game IS NULL OR game <> 'rust';
    `);

    // Existing reports read the combined name. It is a view, not a table:
    // writes must go through licenseTable() in license-tables.js.
    db.exec('DROP VIEW IF EXISTS licenses');
    db.exec(`
      CREATE VIEW licenses AS
      SELECT ${LICENSE_COLUMN_SQL} FROM cs2_licenses
      UNION ALL
      SELECT ${LICENSE_COLUMN_SQL} FROM rust_licenses
    `);
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* already rolled back */
    }
    throw err;
  }

  try {
    for (const table of LICENSE_TABLE_LIST) {
      db.exec(`
        UPDATE ${table}
           SET email = (SELECT customer_email FROM orders WHERE orders.id = ${table}.order_id)
         WHERE email IS NULL AND order_id IS NOT NULL;
        UPDATE ${table}
           SET email = (SELECT email FROM users WHERE users.id = ${table}.user_id)
         WHERE email IS NULL AND user_id IS NOT NULL;
      `);
    }
  } catch (err) {
    console.error('License email migration failed:', err.message);
  }

  const cs2 = db.prepare('SELECT COUNT(*) AS c FROM cs2_licenses').get().c;
  const rust = db.prepare('SELECT COUNT(*) AS c FROM rust_licenses').get().c;
  console.log(`[licenses] storage ready: cs2=${cs2} rust=${rust}`);
}

const legacyLicenses = objectType('licenses') === 'table';
if (legacyLicenses) {
  for (const sql of [
    'ALTER TABLE licenses ADD COLUMN email TEXT',
    'ALTER TABLE licenses ADD COLUMN duration_days INTEGER',
    'ALTER TABLE licenses ADD COLUMN game TEXT',
  ]) {
    try {
      db.exec(sql);
    } catch {
      /* column already exists */
    }
  }
}

for (const sql of [
  'ALTER TABLE orders ADD COLUMN payment_method TEXT',
  'ALTER TABLE orders ADD COLUMN payment_ref TEXT',
  'ALTER TABLE orders ADD COLUMN payment_claimed_at INTEGER',
  // The game a product or order belongs to. Added after the first live rows,
  // so every read falls back to cs2 for rows that predate it.
  'ALTER TABLE products ADD COLUMN game TEXT',
  'ALTER TABLE orders ADD COLUMN game TEXT',
  // Holiday pricing snapshot. Existing rows keep NULL and are read as the
  // plain product price, so reports stay correct for old orders.
  'ALTER TABLE orders ADD COLUMN subtotal_cents INTEGER',
  'ALTER TABLE orders ADD COLUMN sale_discount_cents INTEGER',
  'ALTER TABLE orders ADD COLUMN coupon_code TEXT',
  'ALTER TABLE orders ADD COLUMN coupon_discount_cents INTEGER',
  'ALTER TABLE orders ADD COLUMN balance_applied_cents INTEGER',
  'ALTER TABLE users ADD COLUMN store_balance_cents INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE advent_cash_prizes ADD COLUMN credited_at INTEGER',
]) {
  try {
    db.exec(sql);
  } catch {
    /* column already exists */
  }
}

/* Advent coupons are short-lived: seven days from issue. Cap any unused
   coupon created before this rule too, so nobody can sit on one until later. */
try {
  db.exec(`
    UPDATE coupons
       SET expires_at = created_at + ${7 * 86_400_000}
     WHERE active = 1
       AND uses < max_uses
       AND (expires_at IS NULL OR expires_at > created_at + ${7 * 86_400_000});
  `);
} catch (err) {
  console.error('Coupon expiry migration failed:', err.message);
}
try {
  db.exec(`
    UPDATE products
       SET game = 'rust'
     WHERE (game IS NULL OR game = '')
       AND (slug LIKE 'rust-%' OR id GLOB 'prd_rust_*');
    UPDATE products SET game = 'cs2' WHERE game IS NULL OR game = '' OR game NOT IN ('cs2', 'rust');
    UPDATE orders SET game = 'cs2' WHERE game IS NULL OR game = '' OR game NOT IN ('cs2', 'rust');
    CREATE INDEX IF NOT EXISTS idx_products_game ON products(game);
  `);
} catch (err) {
  console.error('Game migration failed:', err.message);
}

ensureAdventStorage();
ensureLicenseStorage();

// ── Settings ─────────────────────────────────────────────────────────────────

function getSetting(key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

function setSetting(key, value) {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, value === null || value === undefined ? null : String(value));
}

const defaults = {
  brand: config.brand,
  support_email: config.supportEmail,
  discord_invite: '',
  discord_webhook_url: '',
  discord_ticket_url: '',
  manual_payments: '0',
  manual_cashapp: '',
  manual_paypal: '',
  manual_btc: '',
  manual_eth: '',
  manual_usdt: '',
  manual_crypto: '',
  manual_instructions:
    'Pay the exact amount, include your order number in the note, then submit the transaction ID or open a Discord ticket.',
};
for (const [key, value] of Object.entries(defaults)) {
  if (getSetting(key) === null) setSetting(key, value);
}

// ── Products ─────────────────────────────────────────────────────────────────

const now = Date.now();
const seedProducts = [
  {
    id: 'prd_weekly',
    game: 'cs2',
    slug: 'weekly',
    name: 'Weekly License',
    tagline: 'Short cycle access, delivered instantly.',
    price_cents: 599,
    duration_days: 7,
    badge: 'STARTER',
    note: '≈ €5.44 EUR / £4.54 GBP',
    features: [
      'Full access to core features',
      'Instant encrypted key delivery',
      'Standard support channel',
    ],
    sort: 1,
  },
  {
    id: 'prd_monthly',
    game: 'cs2',
    slug: 'monthly',
    name: 'Monthly License',
    tagline: 'The working plan for daily use.',
    price_cents: 1599,
    duration_days: 30,
    badge: 'MOST POPULAR',
    note: '≈ €14.52 EUR / £12.11 GBP',
    features: [
      'Full access to core features',
      'Instant encrypted key delivery',
      'Priority support channel',
      'Free minor updates',
    ],
    sort: 2,
  },
  {
    id: 'prd_lifetime',
    game: 'cs2',
    slug: 'lifetime',
    name: 'Lifetime License',
    tagline: 'One payment. Permanent access.',
    price_cents: 3000,
    duration_days: null,
    badge: 'BEST VALUE',
    note: '≈ €27.24 EUR / £22.72 GBP',
    features: [
      'Full access to core features',
      'All future updates included',
      '1-on-1 private developer line',
      'Direct help & priority fixes',
    ],
    sort: 3,
  },
];

/* Rust has its own product rows, prices, and key namespace. It deliberately
   does not share the CS2 rows: a product id is the authority for which game a
   key is minted for. */
const rustSeedProducts = [
  {
    id: 'prd_rust_weekly',
    game: 'rust',
    slug: 'rust-weekly',
    name: 'Rust Weekly License',
    tagline: 'Short cycle access to the Rust external.',
    price_cents: 599,
    duration_days: 7,
    badge: 'STARTER',
    note: '≈ €5.44 EUR / £4.54 GBP',
    features: [
      'Full access to the Rust external',
      'Instant encrypted key delivery',
      'Standard support channel',
    ],
    sort: 1,
  },
  {
    id: 'prd_rust_monthly',
    game: 'rust',
    slug: 'rust-monthly',
    name: 'Rust Monthly License',
    tagline: 'The working plan for daily Rust use.',
    price_cents: 1599,
    duration_days: 30,
    badge: 'MOST POPULAR',
    note: '≈ €14.52 EUR / £12.11 GBP',
    features: [
      'Full access to the Rust external',
      'Instant encrypted key delivery',
      'Priority support channel',
      'Free minor updates',
    ],
    sort: 2,
  },
  {
    id: 'prd_rust_lifetime',
    game: 'rust',
    slug: 'rust-lifetime',
    name: 'Rust Lifetime License',
    tagline: 'One payment. Permanent Rust access.',
    price_cents: 3000,
    duration_days: null,
    badge: 'BEST VALUE',
    note: '≈ €27.24 EUR / £22.72 GBP',
    features: [
      'Full access to the Rust external',
      'All future updates included',
      '1-on-1 private developer line',
      'Direct help & priority fixes',
    ],
    sort: 3,
  },
];

const insertSeedProduct = db.prepare(`
  INSERT OR IGNORE INTO products
    (id, game, slug, name, tagline, description, price_cents, currency, duration_days, features, badge, note, sort, active, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
`);

function seedProductRow(p) {
  insertSeedProduct.run(
    p.id,
    p.game,
    p.slug,
    p.name,
    p.tagline,
    p.tagline,
    p.price_cents,
    'usd',
    p.duration_days,
    JSON.stringify(p.features),
    p.badge,
    p.note,
    p.sort,
    now
  );
}

if (db.prepare('SELECT COUNT(*) AS c FROM products').get().c === 0) {
  for (const p of seedProducts) seedProductRow(p);
}
for (const p of rustSeedProducts) seedProductRow(p);

// Rename the original "Pass" products in place (idempotent).
db.prepare("UPDATE products SET name = 'Weekly License' WHERE slug = 'weekly' AND name = 'Weekly Pass'").run();
db.prepare("UPDATE products SET name = 'Monthly License' WHERE slug = 'monthly' AND name = 'Monthly Pass'").run();
// Keep historical order snapshots consistent with the renamed catalog.
db.prepare("UPDATE orders SET product_name = 'Weekly License' WHERE product_name = 'Weekly Pass'").run();
db.prepare("UPDATE orders SET product_name = 'Monthly License' WHERE product_name = 'Monthly Pass'").run();

function mapProduct(row) {
  if (!row) return null;
  let features = [];
  try {
    features = JSON.parse(row.features || '[]');
  } catch {
    features = [];
  }
  return {
    id: row.id,
    game: row.game || 'cs2',
    slug: row.slug,
    name: row.name,
    tagline: row.tagline,
    description: row.description,
    priceCents: row.price_cents,
    currency: row.currency,
    durationDays: row.duration_days,
    features,
    badge: row.badge,
    note: row.note,
    sort: row.sort,
    active: Boolean(row.active),
    updatedAt: row.updated_at,
  };
}

function listProducts({ includeInactive = false, game = null } = {}) {
  const clauses = [];
  const params = [];
  if (!includeInactive) clauses.push('active = 1');
  if (game) {
    clauses.push('game = ?');
    params.push(String(game).trim().toLowerCase());
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return db
    .prepare(`SELECT * FROM products ${where} ORDER BY game ASC, sort ASC, price_cents ASC`)
    .all(...params)
    .map(mapProduct);
}

function stockCounts() {
  const counts = Object.create(null);
  for (const table of LICENSE_TABLE_LIST) {
    const rows = db
      .prepare(
        `SELECT product_id, COUNT(*) AS c
           FROM ${table}
          WHERE status = 'stock' AND product_id IS NOT NULL
          GROUP BY product_id`
      )
      .all();
    for (const row of rows) {
      counts[row.product_id] = (counts[row.product_id] || 0) + (Number(row.c) || 0);
    }
  }
  return counts;
}

function getProduct(idOrSlug) {
  const row = db
    .prepare('SELECT * FROM products WHERE id = ? OR slug = ?')
    .get(String(idOrSlug), String(idOrSlug));
  return mapProduct(row);
}

// ── Misc helpers ─────────────────────────────────────────────────────────────

function audit(actor, action, target, detail) {
  db.prepare('INSERT INTO audit (id, actor, action, target, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    `aud_${require('crypto').randomBytes(10).toString('hex')}`,
    actor,
    action,
    target || null,
    detail ? JSON.stringify(detail) : null,
    Date.now()
  );
}

function isBlacklisted(kind, value) {
  return Boolean(
    db.prepare('SELECT 1 AS hit FROM blacklist WHERE kind = ? AND value = ?').get(kind, String(value))
  );
}

setInterval(() => {
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
}, 30 * 60_000).unref();

module.exports = {
  db,
  getSetting,
  setSetting,
  listProducts,
  getProduct,
  stockCounts,
  audit,
  isBlacklisted,
};
