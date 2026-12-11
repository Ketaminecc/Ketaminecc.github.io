'use strict';

const { db, getProduct } = require('./db');
const {
  generateLicenseKey,
  licenseHash,
  keyPreview,
  generateOrderNumber,
  newId,
  encryptText,
  decryptText,
} = require('./security');
const { sendPurchaseLog } = require('./discord');
const { normalizeGame } = require('./games');
const { licenseTable } = require('./license-tables');
const holiday = require('./holiday');

const DAY = 86_400_000;

function getOrderByNumber(number) {
  return db.prepare('SELECT * FROM orders WHERE number = ?').get(String(number));
}

function getOrderById(id) {
  return db.prepare('SELECT * FROM orders WHERE id = ?').get(String(id));
}

function getOrderBySession(sessionId) {
  return db.prepare('SELECT * FROM orders WHERE stripe_session_id = ?').get(String(sessionId));
}

function licenseForOrder(orderId) {
  return db.prepare('SELECT * FROM licenses WHERE order_id = ? ORDER BY issued_at DESC LIMIT 1').get(String(orderId));
}

function userForOrder(order) {
  return db.prepare('SELECT * FROM users WHERE id = ?').get(order.user_id);
}

function licenseStatus(license) {
  if (!license) return 'missing';
  if (license.status === 'revoked' || license.status === 'blacklisted') return license.status;
  if (license.status === 'stock' || license.status === 'reseller') return license.status;
  if (!license.order_id && !license.user_id && !license.email) return 'stock';
  if (license.expires_at && license.expires_at < Date.now()) return 'expired';
  return 'active';
}

function createOrder(
  user,
  product,
  {
    status = 'pending',
    paymentMethod = null,
    game = 'cs2',
    amountCents = null,
    subtotalCents = null,
    saleDiscountCents = 0,
    couponCode = null,
    couponDiscountCents = 0,
    balanceAppliedCents = 0,
    meta = null,
  } = {}
) {
  const number = generateOrderNumber();
  const id = newId('ord');
  const createdAt = Date.now();
  const targetGame = normalizeGame((product && product.game) || game);
  const subtotal = Number.isFinite(subtotalCents) ? Math.max(0, Math.round(subtotalCents)) : product.priceCents;
  const total = Number.isFinite(amountCents) ? Math.max(0, Math.round(amountCents)) : product.priceCents;
  const balance = Math.max(0, Math.round(Number(balanceAppliedCents) || 0));
  const details = {
    ...(meta && typeof meta === 'object' ? meta : {}),
    ...(saleDiscountCents ? { saleDiscountCents: Math.round(saleDiscountCents) } : {}),
    ...(couponDiscountCents ? { couponDiscountCents: Math.round(couponDiscountCents) } : {}),
    ...(balance ? { balanceAppliedCents: balance } : {}),
  };
  db.prepare(
    `INSERT INTO orders
       (id, number, user_id, product_id, product_name, amount_cents, currency, status, customer_email,
        payment_method, game, subtotal_cents, sale_discount_cents, coupon_code, coupon_discount_cents,
        balance_applied_cents, meta, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    number,
    user.id,
    product.id,
    product.name,
    total,
    product.currency,
    status,
    user.email,
    paymentMethod,
    targetGame,
    subtotal,
    Math.max(0, Math.round(Number(saleDiscountCents) || 0)),
    couponCode ? String(couponCode).slice(0, 32) : null,
    Math.max(0, Math.round(Number(couponDiscountCents) || 0)),
    balance,
    Object.keys(details).length ? JSON.stringify(details) : null,
    createdAt
  );

  if (balance) {
    try {
      holiday.reserveBalanceForOrder(user.id, id, balance);
    } catch (error) {
      db.prepare("UPDATE orders SET status = 'failed' WHERE id = ?").run(id);
      throw error;
    }
  }

  return getOrderById(id);
}

function createLicenseRecord({
  order,
  product,
  key,
  issuedAt,
  expiresAt,
  durationDays = null,
  note = null,
  userId = null,
  email = null,
  status = 'active',
  game = null,
}) {
  const id = newId('lic');
  const hash = licenseHash(key);
  const ownerEmail = email || (order ? order.customer_email : null);
  // The product owns the game. An explicit game is only a fallback for
  // hand-built records; it can never retag a Rust product as CS2 stock.
  const ownerGame = normalizeGame(
    (product && product.game) || game || (order && order.game) || 'cs2'
  );
  const table = licenseTable(ownerGame);
  db.prepare(
    `INSERT INTO ${table} (id, order_id, user_id, product_id, email, key_enc, key_hash, key_preview, status, issued_at, expires_at, duration_days, game, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    order ? order.id : null,
    userId || (order ? order.user_id : null),
    product ? product.id : null,
    ownerEmail,
    encryptText(key),
    hash,
    keyPreview(key),
    status,
    issuedAt,
    expiresAt,
    durationDays,
    ownerGame,
    note
  );
  return db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
}

function generateUniqueKey(game = 'cs2') {
  let key = generateLicenseKey(game);
  let attempts = 0;
  while (db.prepare('SELECT 1 AS hit FROM licenses WHERE key_hash = ?').get(licenseHash(key)) && attempts < 6) {
    key = generateLicenseKey(game);
    attempts += 1;
  }
  return key;
}

function issueKey({ product, order = null, userId = null, durationDays, note = null, email = null, game = null }) {
  const targetGame = normalizeGame((product && product.game) || game || (order && order.game) || 'cs2');
  const key = generateUniqueKey(targetGame);
  const issuedAt = Date.now();
  const days = durationDays === undefined ? product.durationDays : durationDays;
  const expiresAt = days === null || days === undefined ? null : issuedAt + Number(days) * DAY;
  const license = createLicenseRecord({
    order,
    product,
    key,
    issuedAt,
    expiresAt,
    durationDays: days ?? null,
    note,
    userId,
    email,
    game: targetGame,
  });
  return { license, key };
}

function issueStockKey({ product, durationDays, note = null, status = 'stock', game = null }) {
  const targetGame = normalizeGame((product && product.game) || game || 'cs2');
  const key = generateUniqueKey(targetGame);
  const days = durationDays === undefined ? product.durationDays : durationDays;
  const license = createLicenseRecord({
    product,
    key,
    issuedAt: Date.now(),
    expiresAt: null,
    durationDays: days ?? null,
    note,
    status,
    game: targetGame,
  });
  return { license, key };
}

function claimStockKey(order, product) {
  const targetGame = normalizeGame((product && product.game) || order.game || 'cs2');
  const table = licenseTable(targetGame);
  const row = db
    .prepare(
      `SELECT * FROM ${table}
        WHERE product_id = ? AND game = ? AND status = 'stock'
        ORDER BY issued_at ASC LIMIT 1`
    )
    .get(product.id, targetGame);
  if (!row) return null;
  const issuedAt = Date.now();
  const days = row.duration_days === undefined ? product.durationDays : row.duration_days;
  const expiresAt = days === null || days === undefined ? null : issuedAt + Number(days) * DAY;
  const result = db
    .prepare(
      `UPDATE ${table}
          SET status = 'active', order_id = ?, user_id = ?, email = ?, issued_at = ?, expires_at = ?,
              game = ?
        WHERE id = ? AND status = 'stock' AND game = ?`
    )
    .run(
      order.id,
      order.user_id,
      order.customer_email,
      issuedAt,
      expiresAt,
      targetGame,
      row.id,
      targetGame
    );
  if (!result.changes) return null;
  const license = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(row.id);
  return { license, key: decryptText(license.key_enc) };
}

async function fulfillOrder(order, { paymentIntent = null, sessionId = null, ip = null, source = 'stripe' } = {}) {
  const fresh = getOrderById(order.id);
  if (!fresh) throw new Error('Order not found');
  if (fresh.status === 'paid') {
    // A previous fulfillment may have died after marking the order paid but
    // before settling the balance hold. Committing is idempotent.
    try {
      holiday.commitBalanceForOrder(fresh.id);
    } catch (err) {
      console.error('[holiday] balance commit failed:', err.message);
    }
    const existing = licenseForOrder(fresh.id);
    return {
      order: fresh,
      license: existing,
      key: existing ? decryptText(existing.key_enc) : null,
      alreadyFulfilled: true,
    };
  }

  const product = getProduct(fresh.product_id) || {
    id: fresh.product_id,
    game: fresh.game || 'cs2',
    durationDays: 30,
    name: fresh.product_name,
  };
  const { license, key } =
    claimStockKey(fresh, product) ||
    issueKey({
      product,
      order: fresh,
      durationDays: product.durationDays,
      email: fresh.customer_email,
      game: fresh.game,
    });
  const paidAt = Date.now();

  db.prepare(
    `UPDATE orders SET status = 'paid', paid_at = ?, expires_at = ?, stripe_payment_intent = COALESCE(?, stripe_payment_intent),
     stripe_session_id = COALESCE(?, stripe_session_id) WHERE id = ?`
  ).run(paidAt, license.expires_at, paymentIntent, sessionId, fresh.id);

  const updated = getOrderById(fresh.id);
  try {
    holiday.commitBalanceForOrder(updated.id);
    holiday.markCouponUsed(updated);
  } catch (err) {
    console.error('[holiday] order settlement failed:', err.message);
  }
  const user = userForOrder(updated);
  let discord = { sent: false, reason: 'not_configured' };
  try {
    discord = await sendPurchaseLog({ order: updated, license, key, user, ip, source });
  } catch (err) {
    discord = { sent: false, reason: 'error', detail: String(err.message || err) };
  }
  db.prepare('UPDATE orders SET discord_status = ? WHERE id = ?').run(
    discord.sent ? 'sent' : `failed:${discord.reason || 'unknown'}`,
    updated.id
  );

  return { order: getOrderById(fresh.id), license, key, discord };
}

function serializeOrderForUser(order) {
  const license = licenseForOrder(order.id);
  let key = null;
  if (license) {
    try {
      key = decryptText(license.key_enc);
    } catch {
      key = null;
    }
  }
  return {
    number: order.number,
    status: order.status,
    productName: order.product_name,
    game: order.game || 'cs2',
    amountCents: order.amount_cents,
    subtotalCents: order.subtotal_cents ?? order.amount_cents,
    saleDiscountCents: order.sale_discount_cents || 0,
    couponCode: order.coupon_code || null,
    couponDiscountCents: order.coupon_discount_cents || 0,
    balanceAppliedCents: order.balance_applied_cents || 0,
    currency: order.currency,
    paymentMethod: order.payment_method || null,
    paymentRef: order.payment_ref || null,
    paymentClaimedAt: order.payment_claimed_at || null,
    createdAt: order.created_at,
    paidAt: order.paid_at,
    expiresAt: license ? license.expires_at : order.expires_at,
    license: license
      ? {
          id: license.id,
          key,
          preview: license.key_preview,
          status: licenseStatus(license),
          game: license.game || order.game || 'cs2',
          issuedAt: license.issued_at,
          expiresAt: license.expires_at,
        }
      : null,
  };
}

function serializeLicenseAdmin(row) {
  let key = null;
  try {
    key = decryptText(row.key_enc);
  } catch {
    key = null;
  }
  return {
    id: row.id,
    productId: row.product_id,
    productName: row.product_name || null,
    game: row.game || 'cs2',
    userId: row.user_id,
    email: row.email || null,
    orderNumber: row.order_number || null,
    key,
    preview: row.key_preview,
    status: licenseStatus(row),
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    durationDays: row.duration_days ?? null,
    revokedAt: row.revoked_at,
    note: row.note,
  };
}

function serializeLicenseForUser(row) {
  let key = null;
  try {
    key = decryptText(row.key_enc);
  } catch {
    key = null;
  }
  return {
    id: row.id,
    productName: row.product_name || null,
    game: row.game || 'cs2',
    email: row.email || null,
    orderNumber: row.order_number || null,
    key,
    preview: row.key_preview,
    status: licenseStatus(row),
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
  };
}

function revokeLicensesForOrder(orderId, reason = 'revoked') {
  const order = getOrderById(orderId);
  if (!order) return 0;
  const table = licenseTable(order.game);
  const now = Date.now();
  const rows = db.prepare(`SELECT * FROM ${table} WHERE order_id = ?`).all(orderId);
  db.prepare(
    `UPDATE ${table}
        SET status = 'revoked', revoked_at = ?
      WHERE order_id = ? AND status != 'blacklisted'`
  ).run(now, orderId);
  db.prepare('UPDATE orders SET meta = ? WHERE id = ?').run(
    JSON.stringify({ revokeReason: reason, revokedAt: now }),
    orderId
  );
  return rows.length;
}

function findOrCreateStandaloneUser(email) {
  return db.prepare('SELECT * FROM users WHERE email = ?').get(email) || null;
}

module.exports = {
  DAY,
  getOrderByNumber,
  getOrderById,
  getOrderBySession,
  licenseForOrder,
  licenseStatus,
  createOrder,
  createLicenseRecord,
  issueKey,
  issueStockKey,
  fulfillOrder,
  serializeOrderForUser,
  serializeLicenseAdmin,
  serializeLicenseForUser,
  revokeLicensesForOrder,
  findOrCreateStandaloneUser,
};
