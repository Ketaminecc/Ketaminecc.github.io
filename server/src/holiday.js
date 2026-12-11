'use strict';

/* Christmas 2026: one sale, one advent calendar, one balance ledger.
   Every price, coupon, and prize is decided here on the server. The browser
   only paints what this module returns, and the checkout route recomputes the
   quote before it creates an order. */

const crypto = require('crypto');
const { db, getProduct, audit } = require('./db');
const { newId, decryptText } = require('./security');
const { licenseTable } = require('./license-tables');
const { normalizeGame, gameLabel } = require('./games');

const DAY = 86_400_000;
const HOUR = 3_600_000;

const SALE_START = Date.UTC(2026, 11, 11, 0, 0, 0); // Dec 11 2026 00:00 UTC
const SALE_END = Date.UTC(2026, 11, 26, 0, 0, 0); // Dec 26 2026 00:00 UTC
const SALE_PERCENT = 20;

const ADVENT_START = Date.UTC(2026, 11, 1, 0, 0, 0); // Dec 1 2026 00:00 UTC
const ADVENT_END = Date.UTC(2026, 11, 26, 0, 0, 0); // Dec 26 2026 00:00 UTC
const ADVENT_LAST_DAY = 25;

// Coupons are deliberately short-lived so a prize cannot be banked for weeks.
const COUPON_TTL = 7 * DAY;
const COUPON_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const PRIZE_ROWS = [
  { type: 'coal', weight: 300 },
  { type: 'balance', weight: 270 },
  { type: 'coupon', weight: 220 },
  { type: 'license_time', weight: 120, requiresLicense: true },
  { type: 'cash', weight: 70 },
  { type: 'license', weight: 20 },
];

const BALANCE_VALUES = [
  [100, 30],
  [250, 30],
  [500, 25],
  [1000, 15],
];

const COUPON_VALUES = [
  [{ kind: 'percent', value: 10 }, 40],
  [{ kind: 'percent', value: 15 }, 30],
  [{ kind: 'percent', value: 20 }, 20],
  [{ kind: 'fixed', value: 500 }, 10],
];

const LICENSE_TIME_VALUES = [
  [1, 50],
  [3, 35],
  [7, 15],
];

const CASH_VALUES = [
  [100, 40],
  [250, 30],
  [500, 20],
  [1000, 10],
];

const LICENSE_TERMS = [
  ['weekly', 70],
  ['monthly', 30],
];

// ── Small helpers ────────────────────────────────────────────────────────────

function cents(value) {
  return Math.max(0, Math.round(Number(value) || 0));
}

function formatCents(value) {
  const amount = cents(value) / 100;
  return amount % 1 === 0 ? `$${amount}` : `$${amount.toFixed(2)}`;
}

function pickWeighted(rows) {
  const total = rows.reduce((sum, row) => sum + Math.max(0, Number(row[1]) || 0), 0);
  if (!total) return null;
  let roll = crypto.randomInt(0, total);
  for (const row of rows) {
    roll -= Math.max(0, Number(row[1]) || 0);
    if (roll < 0) return row[0];
  }
  return rows[rows.length - 1][0];
}

function makeError(message, status = 400, code = null) {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  return error;
}

function boolean(value) {
  return value === true || value === 1 || value === '1' || value === 'true' || value === 'on';
}

// ── Sale pricing ─────────────────────────────────────────────────────────────

function saleInfo(now = Date.now()) {
  const active = now >= SALE_START && now < SALE_END;
  return {
    active,
    label: 'Holiday sale',
    badge: active ? `${SALE_PERCENT}% off` : null,
    percent: active ? SALE_PERCENT : 0,
    startsAt: SALE_START,
    endsAt: SALE_END,
  };
}

function salePriceCents(priceCents, now = Date.now()) {
  const price = cents(priceCents);
  if (!saleInfo(now).active) return price;
  return cents(Math.round((price * (100 - SALE_PERCENT)) / 100));
}

function decorateProduct(product, now = Date.now()) {
  if (!product) return product;
  const compareAtPriceCents = cents(product.priceCents);
  const priceCents = salePriceCents(compareAtPriceCents, now);
  const sale = saleInfo(now);
  return {
    ...product,
    priceCents,
    compareAtPriceCents,
    saleActive: sale.active && compareAtPriceCents > priceCents,
    salePercent: sale.active ? SALE_PERCENT : 0,
    saleEndsAt: SALE_END,
    saleLabel: sale.active ? sale.label : null,
  };
}

// ── Balance ledger ───────────────────────────────────────────────────────────

function getBalance(userId) {
  const user = db.prepare('SELECT store_balance_cents FROM users WHERE id = ?').get(String(userId));
  const balanceCents = cents(user?.store_balance_cents);
  const pending = db
    .prepare(
      `SELECT COALESCE(SUM(delta_cents), 0) AS total
         FROM balance_ledger
        WHERE user_id = ? AND status = 'pending'`
    )
    .get(String(userId));
  const pendingCents = Math.abs(Math.round(Number(pending?.total) || 0));
  return {
    balanceCents,
    pendingCents,
    availableCents: Math.max(0, balanceCents - pendingCents),
  };
}

function listLedger(userId, limit = 100) {
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 100));
  return db
    .prepare(
      `SELECT id, delta_cents, status, reason, order_id, meta, created_at, posted_at
         FROM balance_ledger
        WHERE user_id = ?
        ORDER BY created_at DESC
        LIMIT ${safeLimit}`
    )
    .all(String(userId))
    .map((row) => ({
      id: row.id,
      deltaCents: row.delta_cents,
      status: row.status,
      reason: row.reason,
      orderId: row.order_id,
      meta: safeJson(row.meta),
      createdAt: row.created_at,
      postedAt: row.posted_at,
    }));
}

function safeJson(value) {
  if (!value) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function creditBalanceUnsafe(userId, amountCents, reason, meta = null) {
  const value = cents(amountCents);
  if (!value) return;
  const now = Date.now();
  db.prepare(
    `INSERT INTO balance_ledger (id, user_id, order_id, delta_cents, status, reason, meta, created_at, posted_at)
     VALUES (?, ?, ?, ?, 'posted', ?, ?, ?, ?)`
  ).run(
    newId('bal'),
    String(userId),
    meta?.orderId || null,
    value,
    reason || 'credit',
    meta ? JSON.stringify(meta) : null,
    now,
    now
  );
  db.prepare('UPDATE users SET store_balance_cents = store_balance_cents + ? WHERE id = ?').run(
    value,
    String(userId)
  );
}

function creditBalance(userId, amountCents, reason, meta = null) {
  const value = cents(amountCents);
  if (!value) return getBalance(userId);
  db.exec('BEGIN IMMEDIATE');
  try {
    creditBalanceUnsafe(userId, value, reason, meta);
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* already rolled back */
    }
    throw error;
  }
  return getBalance(userId);
}

function reserveBalanceForOrder(userId, orderId, amountCents) {
  const value = cents(amountCents);
  if (!value) return;
  const available = getBalance(userId).availableCents;
  if (available < value) {
    throw makeError('Your store balance changed. Refresh checkout and try again.', 409, 'BALANCE_CHANGED');
  }
  db.prepare(
    `INSERT INTO balance_ledger (id, user_id, order_id, delta_cents, status, reason, meta, created_at)
     VALUES (?, ?, ?, ?, 'pending', 'order', ?, ?)`
  ).run(newId('bal'), String(userId), String(orderId), -value, JSON.stringify({ orderId }), Date.now());
}

function commitBalanceForOrder(orderId) {
  const rows = db
    .prepare(
      `SELECT * FROM balance_ledger
        WHERE order_id = ? AND status = 'pending' AND delta_cents < 0`
    )
    .all(String(orderId));
  if (!rows.length) return 0;
  const now = Date.now();
  let posted = 0;
  for (const row of rows) {
    const result = db
      .prepare(
        `UPDATE balance_ledger
            SET status = 'posted', posted_at = ?
          WHERE id = ? AND status = 'pending'`
      )
      .run(now, row.id);
    if (!result.changes) continue;
    db.prepare('UPDATE users SET store_balance_cents = store_balance_cents + ? WHERE id = ?').run(
      row.delta_cents,
      row.user_id
    );
    posted += 1;
  }
  return posted;
}

function releaseBalanceForOrder(orderId, reason = 'released') {
  const result = db
    .prepare(
      `UPDATE balance_ledger
          SET status = 'released', meta = ?
        WHERE order_id = ? AND status = 'pending'`
    )
    .run(JSON.stringify({ released: reason, at: Date.now() }), String(orderId));
  return result.changes || 0;
}

function refundBalanceForOrder(order) {
  if (!order || !cents(order.balance_applied_cents) || !order.user_id) return 0;
  const existing = db
    .prepare(
      `SELECT 1 AS hit FROM balance_ledger
        WHERE order_id = ? AND reason = 'refund' AND status = 'posted'`
    )
    .get(String(order.id));
  if (existing) return 0;
  creditBalance(order.user_id, order.balance_applied_cents, 'refund', { orderId: order.id });
  return cents(order.balance_applied_cents);
}

// ── Coupons ──────────────────────────────────────────────────────────────────

function normalizeCouponCode(code) {
  return String(code || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, '')
    .slice(0, 32);
}

function randomCouponPart(length = 4) {
  let out = '';
  for (let index = 0; index < length; index += 1) {
    out += COUPON_ALPHABET[crypto.randomInt(0, COUPON_ALPHABET.length)];
  }
  return out;
}

function generateCouponCode() {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const code = `XMAS-${randomCouponPart(4)}-${randomCouponPart(4)}`;
    if (!findCoupon(code)) return code;
  }
  throw new Error('Could not generate a unique coupon code');
}

function findCoupon(code) {
  const normalized = normalizeCouponCode(code);
  if (!normalized) return null;
  return db.prepare('SELECT * FROM coupons WHERE code = ?').get(normalized) || null;
}

function serializeCoupon(row, now = Date.now()) {
  if (!row) return null;
  const label =
    row.kind === 'fixed'
      ? `${formatCents(row.value)} off`
      : `${Number(row.value) || 0}% off`;
  const expired = Boolean(row.expires_at && row.expires_at <= now);
  const used = Number(row.uses) >= Number(row.max_uses);
  const available = Boolean(row.active) && !expired && !used;
  return {
    code: row.code,
    kind: row.kind,
    value: row.value,
    label,
    minSubtotalCents: row.min_subtotal_cents,
    expiresAt: row.expires_at,
    expired,
    used,
    available,
    uses: row.uses,
    maxUses: row.max_uses,
    active: Boolean(row.active),
  };
}

function createCoupon({ userId = null, kind, value, minSubtotalCents = 0, maxUses = 1, expiresAt = Date.now() + COUPON_TTL, note = null }) {
  const normalizedKind = kind === 'fixed' ? 'fixed' : 'percent';
  const normalizedValue =
    normalizedKind === 'fixed'
      ? cents(value)
      : Math.min(100, Math.max(1, Math.round(Number(value) || 0)));
  if (!normalizedValue) throw new Error('Coupon value must be positive');
  const code = generateCouponCode();
  const id = newId('cpn');
  db.prepare(
    `INSERT INTO coupons
       (id, code, user_id, kind, value, min_subtotal_cents, max_uses, uses, active, expires_at, created_at, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?)`
  ).run(
    id,
    code,
    userId ? String(userId) : null,
    normalizedKind,
    normalizedValue,
    cents(minSubtotalCents),
    Math.max(1, Number(maxUses) || 1),
    expiresAt || null,
    Date.now(),
    note
  );
  return db.prepare('SELECT * FROM coupons WHERE id = ?').get(id);
}

function couponDiscountCents(coupon, subtotalCents) {
  if (!coupon) return 0;
  const subtotal = cents(subtotalCents);
  if (coupon.kind === 'fixed') return Math.min(subtotal, cents(coupon.value));
  return Math.min(subtotal, cents(Math.round((subtotal * Number(coupon.value || 0)) / 100)));
}

function couponProblem(coupon, user, subtotalCents, now = Date.now()) {
  if (!coupon) return 'That coupon code was not found.';
  if (!coupon.active) return 'That coupon is no longer active.';
  if (coupon.expires_at && coupon.expires_at <= now) return 'That coupon has expired.';
  if (coupon.user_id && coupon.user_id !== user.id) return 'That coupon belongs to another account.';
  if (coupon.uses >= coupon.max_uses) return 'That coupon has already been used.';
  if (cents(subtotalCents) < cents(coupon.min_subtotal_cents)) {
    return `That coupon needs an order of at least ${formatCents(coupon.min_subtotal_cents)}.`;
  }
  const activeOrders = db
    .prepare(
      `SELECT COUNT(*) AS count FROM orders
        WHERE coupon_code = ? AND status IN ('pending', 'awaiting_payment', 'paid')`
    )
    .get(coupon.code);
  if ((activeOrders?.count || 0) >= coupon.max_uses) {
    return 'That coupon is already attached to another order.';
  }
  return null;
}

function markCouponUsed(order) {
  if (!order || !order.coupon_code) return 0;
  const coupon = findCoupon(order.coupon_code);
  if (!coupon) return 0;
  if (coupon.uses >= coupon.max_uses) return 0;
  const result = db
    .prepare(
      `UPDATE coupons
          SET uses = uses + 1,
              used_at = COALESCE(used_at, ?),
              used_order_id = COALESCE(used_order_id, ?)
        WHERE code = ? AND uses < max_uses`
    )
    .run(Date.now(), order.id, coupon.code);
  return result.changes || 0;
}

function listUserCoupons(userId) {
  return db
    .prepare(
      `SELECT * FROM coupons
        WHERE (user_id = ? OR user_id IS NULL)
          AND active = 1
          AND uses < max_uses
          AND (expires_at IS NULL OR expires_at > ?)
        ORDER BY created_at DESC`
    )
    .all(String(userId), Date.now())
    .map(serializeCoupon);
}

// ── Checkout quote ───────────────────────────────────────────────────────────

function quoteOrder(user, product, { couponCode = null, useBalance = false } = {}, now = Date.now()) {
  if (!user || !product) throw makeError('Could not price this order.', 400);
  const subtotalCents = cents(product.priceCents);
  const sale = saleInfo(now);
  const priceAfterSaleCents = salePriceCents(subtotalCents, now);
  const saleDiscountCents = Math.max(0, subtotalCents - priceAfterSaleCents);

  let coupon = null;
  let couponDiscount = 0;
  const code = normalizeCouponCode(couponCode);
  if (code) {
    coupon = findCoupon(code);
    const problem = couponProblem(coupon, user, priceAfterSaleCents, now);
    if (problem) throw makeError(problem, 400, 'COUPON_INVALID');
    couponDiscount = couponDiscountCents(coupon, priceAfterSaleCents);
  }

  const afterCouponCents = Math.max(0, priceAfterSaleCents - couponDiscount);
  const balance = getBalance(user.id);
  const balanceAppliedCents = boolean(useBalance)
    ? Math.min(balance.availableCents, afterCouponCents)
    : 0;
  const totalCents = Math.max(0, afterCouponCents - balanceAppliedCents);

  return {
    subtotalCents,
    saleActive: sale.active,
    salePercent: sale.active ? SALE_PERCENT : 0,
    saleEndsAt: SALE_END,
    saleDiscountCents,
    priceAfterSaleCents,
    couponCode: coupon ? coupon.code : null,
    coupon: serializeCoupon(coupon),
    couponDiscountCents: couponDiscount,
    balanceAvailableCents: balance.availableCents,
    balanceAppliedCents,
    totalCents,
    currency: product.currency || 'usd',
  };
}

// ── Advent calendar ──────────────────────────────────────────────────────────

function adventActive(now = Date.now()) {
  return now >= ADVENT_START && now < ADVENT_END;
}

function adventCurrentDay(now = Date.now()) {
  if (now < ADVENT_START) return 0;
  if (now >= ADVENT_END) return ADVENT_LAST_DAY;
  return Math.min(ADVENT_LAST_DAY, Math.floor((now - ADVENT_START) / DAY) + 1);
}

function utcDateKey(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}

function nextUtcMidnight(now = Date.now()) {
  const today = utcDateKey(now);
  return Date.parse(`${today}T00:00:00.000Z`) + DAY;
}

function adventInfo(now = Date.now()) {
  const active = adventActive(now);
  const currentDay = adventCurrentDay(now);
  return {
    active,
    startsAt: ADVENT_START,
    endsAt: ADVENT_END,
    lastDay: ADVENT_LAST_DAY,
    currentDay,
    today: utcDateKey(now),
    nextClaimAt: active && currentDay < ADVENT_LAST_DAY ? nextUtcMidnight(now) : null,
    prizeTypes: [
      { type: 'cash', label: 'Cash', hint: '$1–$10 sent manually, or convert it to store credit' },
      { type: 'balance', label: 'Store balance', hint: '$1–$10 added instantly at checkout' },
      { type: 'coupon', label: 'Coupon', hint: '10–20% off or $5 off — expires 7 days after you claim it' },
      { type: 'license_time', label: 'License time', hint: '1–7 days added to every active license' },
      { type: 'license', label: 'Free license', hint: 'A weekly or monthly CS2/Rust key' },
      { type: 'coal', label: 'Coal', hint: 'The elves have a sense of humour' },
    ],
  };
}

function pickBalanceValue() {
  return pickWeighted(BALANCE_VALUES);
}

function pickCouponValue() {
  return pickWeighted(COUPON_VALUES);
}

function pickLicenseTime() {
  return pickWeighted(LICENSE_TIME_VALUES);
}

function pickCashValue() {
  return pickWeighted(CASH_VALUES);
}

function pickLicenseTerm() {
  return pickWeighted(LICENSE_TERMS);
}

function activeExpiringLicenses(userId, now = Date.now()) {
  return db
    .prepare(
      `SELECT * FROM licenses
        WHERE user_id = ?
          AND status = 'active'
          AND expires_at IS NOT NULL
          AND expires_at > ?`
    )
    .all(String(userId), now);
}

function choosePrize(userId, now = Date.now()) {
  const expiring = activeExpiringLicenses(userId, now);
  const rows = PRIZE_ROWS.map((row) => [row.type, row.requiresLicense && !expiring.length ? 0 : row.weight]);
  const type = pickWeighted(rows) || 'coal';

  if (type === 'balance') {
    const value = pickBalanceValue();
    return {
      type,
      value,
      label: `${formatCents(value)} store balance`,
      detail: 'Added to your Ketamine.cc balance instantly. Use it at checkout.',
    };
  }

  if (type === 'coupon') {
    const coupon = pickCouponValue();
    const expiresAt = now + COUPON_TTL;
    const label = coupon.kind === 'fixed' ? `${formatCents(coupon.value)} off` : `${coupon.value}% off`;
    return {
      type,
      kind: coupon.kind,
      value: coupon.value,
      expiresAt,
      label: `${label} coupon`,
      detail: `A one-time coupon, expires ${new Date(expiresAt).toUTCString()}. Use it within 7 days.`,
    };
  }

  if (type === 'license_time') {
    const days = pickLicenseTime();
    return {
      type,
      value: days,
      label: `+${days} day${days === 1 ? '' : 's'} on every active license`,
      detail: 'Every active license on your account gets the extra time.',
    };
  }

  if (type === 'cash') {
    const value = pickCashValue();
    return {
      type,
      value,
      label: `${formatCents(value)} cash`,
      detail: 'Submit a Cash App, PayPal, or crypto payout address. The owner sends it manually.',
    };
  }

  if (type === 'license') {
    const term = pickLicenseTerm();
    const game = crypto.randomInt(0, 2) === 0 ? 'cs2' : 'rust';
    const product = getProduct(`prd_${game === 'cs2' ? '' : 'rust_'}${term}`);
    if (product) {
      return {
        type,
        value: term === 'monthly' ? 30 : 7,
        productId: product.id,
        game,
        term,
        label: `Free ${gameLabel(game)} ${term} license`,
        detail: 'A fresh key was added to your dashboard.',
      };
    }
  }

  return {
    type: 'coal',
    value: 0,
    label: 'A lump of coal',
    detail: 'The elves checked the list twice. Maybe tomorrow is your day.',
  };
}

function serializeCash(row) {
  if (!row) return null;
  return {
    id: row.id,
    amountCents: row.amount_cents,
    status: row.status,
    method: row.method,
    handle: row.handle,
    requestedAt: row.requested_at,
    paidAt: row.paid_at,
    paidRef: row.paid_ref,
    creditedAt: row.credited_at,
    createdAt: row.created_at,
    instructions:
      row.status === 'pending' || row.status === 'requested'
        ? 'Submit payout details below, or convert the full amount to store credit instantly.'
        : row.status === 'credited'
          ? 'This prize was converted to store credit.'
          : null,
  };
}

function serializeClaim(row, { includeKey = false } = {}) {
  if (!row) return null;
  const out = {
    id: row.id,
    day: row.day,
    claimDate: row.claim_date,
    prizeType: row.prize_type,
    prizeLabel: row.prize_label,
    value: row.prize_value,
    status: row.status,
    createdAt: row.created_at,
    detail: safeJson(row.detail),
  };

  if (row.coupon_code) {
    out.coupon = serializeCoupon(findCoupon(row.coupon_code));
  }

  if (row.cash_id) {
    out.cash = serializeCash(db.prepare('SELECT * FROM advent_cash_prizes WHERE id = ?').get(row.cash_id));
  }

  if (row.license_id) {
    const license = db.prepare('SELECT * FROM licenses WHERE id = ?').get(row.license_id);
    if (license) {
      out.license = {
        id: license.id,
        game: license.game,
        preview: license.key_preview,
        status: 'active',
        issuedAt: license.issued_at,
        expiresAt: license.expires_at,
      };
      if (includeKey) {
        try {
          out.key = decryptText(license.key_enc);
        } catch {
          out.key = null;
        }
      }
    }
  }

  return out;
}

function adventStatus(userId, now = Date.now()) {
  const claims = db
    .prepare('SELECT * FROM advent_claims WHERE user_id = ? ORDER BY day ASC')
    .all(String(userId));
  const byDay = new Map(claims.map((row) => [Number(row.day), row]));
  const today = utcDateKey(now);
  const currentDay = adventCurrentDay(now);
  const active = adventActive(now);
  const ended = now >= ADVENT_END;

  const days = [];
  for (let day = 1; day <= ADVENT_LAST_DAY; day += 1) {
    const claim = byDay.get(day);
    let state = 'locked';
    if (claim) state = 'claimed';
    else if (active && day <= currentDay) state = 'open';
    else if (ended) state = 'missed';
    days.push({
      day,
      state,
      claim: claim ? serializeClaim(claim) : null,
    });
  }

  const balance = getBalance(userId);
  const openCount = days.filter((entry) => entry.state === 'open').length;
  const canClaim = active && openCount > 0;
  return {
    active,
    ended,
    startsAt: ADVENT_START,
    endsAt: ADVENT_END,
    currentDay,
    today,
    lastDay: ADVENT_LAST_DAY,
    // Every unclaimed door up to today stays open, so a player who joined late
    // can claim the whole backlog in one session. There is no daily limit.
    canClaimToday: canClaim,
    claimedToday: claims.some((row) => row.claim_date === today),
    openCount,
    claimedCount: claims.length,
    nextClaimAt: !canClaim && active && currentDay < ADVENT_LAST_DAY ? nextUtcMidnight(now) : null,
    balance,
    days,
  };
}

function fulfillPrize(user, prize, claimId, day, now) {
  if (prize.type === 'balance') {
    creditBalanceUnsafe(user.id, prize.value, 'advent', { claimId, day });
    return { status: 'fulfilled' };
  }

  if (prize.type === 'coupon') {
    const coupon = createCoupon({
      userId: user.id,
      kind: prize.kind,
      value: prize.value,
      expiresAt: prize.expiresAt || now + COUPON_TTL,
      note: `Advent day ${day}`,
    });
    return { status: 'fulfilled', couponCode: coupon.code };
  }

  if (prize.type === 'license_time') {
    const licenses = activeExpiringLicenses(user.id, now);
    if (!licenses.length) {
      // The license may have expired between the draw and the write. The door
      // still pays something rather than failing the whole claim.
      creditBalanceUnsafe(user.id, 200, 'advent-fallback', { claimId, day });
      return {
        status: 'fulfilled',
        detail: { fallback: 'balance', value: 200, message: 'No active license was found, so $2.00 was added to your balance.' },
      };
    }
    for (const license of licenses) {
      const table = licenseTable(license.game);
      db.prepare(
        `UPDATE ${table}
            SET expires_at = expires_at + ?
          WHERE id = ?`
      ).run(Number(prize.value) * DAY, license.id);
    }
    return {
      status: 'fulfilled',
      detail: { licenseIds: licenses.map((license) => license.id), days: prize.value },
    };
  }

  if (prize.type === 'cash') {
    const cashId = newId('cash');
    db.prepare(
      `INSERT INTO advent_cash_prizes
         (id, claim_id, user_id, amount_cents, status, requested_at, created_at, meta)
       VALUES (?, ?, ?, ?, 'pending', NULL, ?, ?)`
    ).run(
      cashId,
      claimId,
      user.id,
      cents(prize.value),
      now,
      JSON.stringify({ day, email: user.email })
    );
    return { status: 'pending_cash', cashId };
  }

  if (prize.type === 'license') {
    const product = getProduct(prize.productId);
    if (product) {
      const orders = require('./orders');
      const issued = orders.issueKey({
        product,
        userId: user.id,
        email: user.email,
        note: `Advent calendar prize — day ${day}`,
      });
      return { status: 'fulfilled', licenseId: issued.license.id };
    }
    creditBalanceUnsafe(user.id, 500, 'advent-fallback', { claimId, day });
    return {
      status: 'fulfilled',
      detail: { fallback: 'balance', value: 500, message: 'The license prize was unavailable, so $5.00 was added to your balance.' },
    };
  }

  return { status: 'fulfilled' };
}

function claimAdvent(userId, day, { now = Date.now(), ip = null } = {}) {
  if (!Number.isInteger(day) || day < 1 || day > ADVENT_LAST_DAY) {
    throw makeError('Choose a valid advent door.', 400, 'BAD_DAY');
  }
  if (!adventActive(now)) {
    throw makeError('The advent calendar is closed. See you next Christmas.', 410, 'ADVENT_CLOSED');
  }
  if (day > adventCurrentDay(now)) {
    throw makeError('That door is still locked. Come back on its day.', 403, 'DOOR_LOCKED');
  }

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(String(userId));
  if (!user) throw makeError('Account not found.', 404);
  if (user.blacklisted) throw makeError('This account is suspended.', 403);

  const today = utcDateKey(now);
  const alreadyDay = db
    .prepare('SELECT 1 AS hit FROM advent_claims WHERE user_id = ? AND day = ?')
    .get(String(userId), day);
  if (alreadyDay) {
    throw makeError('That door is already open.', 409, 'ALREADY_DAY');
  }

  const prize = choosePrize(userId, now);
  const claimId = newId('adv');
  let fulfilled;

  db.exec('BEGIN IMMEDIATE');
  try {
    const racedDay = db
      .prepare('SELECT 1 AS hit FROM advent_claims WHERE user_id = ? AND day = ?')
      .get(String(userId), day);
    if (racedDay) throw makeError('That door is already open.', 409, 'ALREADY_DAY');

    fulfilled = fulfillPrize(user, prize, claimId, day, now);
    db.prepare(
      `INSERT INTO advent_claims
         (id, user_id, day, claim_date, prize_type, prize_value, prize_label, detail, status,
          coupon_code, license_id, cash_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      claimId,
      String(userId),
      day,
      today,
      prize.type,
      Number.isFinite(prize.value) ? prize.value : null,
      prize.label,
      JSON.stringify({ ...prize, ...(fulfilled.detail || {}), message: prize.detail }),
      fulfilled.status || 'fulfilled',
      fulfilled.couponCode || null,
      fulfilled.licenseId || null,
      fulfilled.cashId || null,
      now
    );
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* already rolled back */
    }
    throw error;
  }

  const row = db.prepare('SELECT * FROM advent_claims WHERE id = ?').get(claimId);
  audit(`user:${user.email}`, 'advent.claim', claimId, {
    day,
    prize: prize.type,
    label: prize.label,
    ip,
  });

  return {
    claim: serializeClaim(row, { includeKey: true }),
    balance: getBalance(userId),
    advent: adventStatus(userId, now),
  };
}

function submitCashPayout(userId, cashId, { method, handle } = {}) {
  const cash = db
    .prepare('SELECT * FROM advent_cash_prizes WHERE id = ? AND user_id = ?')
    .get(String(cashId), String(userId));
  if (!cash) throw makeError('Cash prize not found.', 404);
  if (!['pending', 'requested'].includes(cash.status)) {
    throw makeError('This cash prize is already closed.', 409);
  }
  const cleanMethod = String(method || '').trim().toLowerCase();
  if (!['cashapp', 'paypal', 'crypto', 'other'].includes(cleanMethod)) {
    throw makeError('Choose a payout method.', 400);
  }
  const cleanHandle = String(handle || '').trim().slice(0, 200);
  if (cleanHandle.length < 2) throw makeError('Enter the payout address or handle.', 400);

  db.prepare(
    `UPDATE advent_cash_prizes
        SET method = ?, handle = ?, status = 'requested', requested_at = ?, meta = ?
      WHERE id = ?`
  ).run(
    cleanMethod,
    cleanHandle,
    Date.now(),
    JSON.stringify({ ...(safeJson(cash.meta) || {}), method: cleanMethod, handle: cleanHandle }),
    cash.id
  );
  audit(`user:${userId}`, 'advent.cash_request', cash.id, { method: cleanMethod, amount: cash.amount_cents });
  return serializeCash(db.prepare('SELECT * FROM advent_cash_prizes WHERE id = ?').get(cash.id));
}

function convertCashToCredit(userId, cashId, { now = Date.now() } = {}) {
  const uid = String(userId);
  const id = String(cashId);
  let cash;
  db.exec('BEGIN IMMEDIATE');
  try {
    cash = db
      .prepare('SELECT * FROM advent_cash_prizes WHERE id = ? AND user_id = ?')
      .get(id, uid);
    if (!cash) throw makeError('Cash prize not found.', 404);
    if (cash.status === 'credited') {
      db.exec('COMMIT');
      return { prize: serializeCash(cash), balance: getBalance(uid), already: true };
    }
    if (!['pending', 'requested'].includes(cash.status)) {
      throw makeError('This cash prize can no longer be converted.', 409, 'CASH_CLOSED');
    }

    creditBalanceUnsafe(uid, cash.amount_cents, 'advent-cash-credit', {
      cashId: id,
      claimId: cash.claim_id,
    });
    const result = db
      .prepare(
        `UPDATE advent_cash_prizes
            SET status = 'credited', credited_at = ?, meta = ?
          WHERE id = ? AND status IN ('pending', 'requested')`
      )
      .run(
        now,
        JSON.stringify({
          ...(safeJson(cash.meta) || {}),
          convertedAt: now,
          creditedCents: cash.amount_cents,
        }),
        id
      );
    if (!result.changes) {
      throw makeError('This cash prize changed. Refresh and try again.', 409, 'CASH_CHANGED');
    }
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* already rolled back */
    }
    throw error;
  }

  audit(`user:${uid}`, 'advent.cash_credited', id, {
    amount: cash.amount_cents,
    claimId: cash.claim_id,
  });
  return {
    prize: serializeCash(db.prepare('SELECT * FROM advent_cash_prizes WHERE id = ?').get(id)),
    balance: getBalance(uid),
  };
}

function listUserCashPrizes(userId) {
  return db
    .prepare('SELECT * FROM advent_cash_prizes WHERE user_id = ? ORDER BY created_at DESC LIMIT 50')
    .all(String(userId))
    .map(serializeCash);
}

// ── Admin ────────────────────────────────────────────────────────────────────

function listCashPrizes(status = 'all') {
  const wanted = String(status || 'all').trim().toLowerCase();
  const rows =
    wanted === 'all'
      ? db
          .prepare(
            `SELECT c.*, u.email AS user_email, a.day AS door_day
               FROM advent_cash_prizes c
               LEFT JOIN users u ON u.id = c.user_id
               LEFT JOIN advent_claims a ON a.id = c.claim_id
              ORDER BY c.created_at DESC
              LIMIT 300`
          )
          .all()
      : db
          .prepare(
            `SELECT c.*, u.email AS user_email, a.day AS door_day
               FROM advent_cash_prizes c
               LEFT JOIN users u ON u.id = c.user_id
               LEFT JOIN advent_claims a ON a.id = c.claim_id
              WHERE c.status = ?
              ORDER BY c.created_at DESC
              LIMIT 300`
          )
          .all(wanted);
  return rows.map((row) => ({
    ...serializeCash(row),
    userEmail: row.user_email || null,
    doorDay: row.door_day || null,
    userId: row.user_id,
  }));
}

function markCashPaid(id, reference, actor = 'admin') {
  const cash = db.prepare('SELECT * FROM advent_cash_prizes WHERE id = ?').get(String(id));
  if (!cash) throw makeError('Cash prize not found.', 404);
  if (cash.status === 'paid') return serializeCash(cash);
  if (cash.status === 'rejected') throw makeError('This prize was rejected.', 409);
  if (cash.status === 'credited') throw makeError('This prize was already converted to store credit.', 409);
  const paidAt = Date.now();
  db.prepare(
    `UPDATE advent_cash_prizes
        SET status = 'paid', paid_at = ?, paid_ref = ?
      WHERE id = ?`
  ).run(paidAt, String(reference || '').slice(0, 200) || null, cash.id);
  audit(actor, 'advent.cash_paid', cash.id, {
    amount: cash.amount_cents,
    userId: cash.user_id,
    reference: reference || null,
  });
  return serializeCash(db.prepare('SELECT * FROM advent_cash_prizes WHERE id = ?').get(cash.id));
}

function rejectCash(id, reason, actor = 'admin') {
  const cash = db.prepare('SELECT * FROM advent_cash_prizes WHERE id = ?').get(String(id));
  if (!cash) throw makeError('Cash prize not found.', 404);
  if (cash.status === 'paid') throw makeError('This prize is already paid.', 409);
  if (cash.status === 'credited') throw makeError('This prize is already store credit.', 409);
  db.prepare(
    `UPDATE advent_cash_prizes
        SET status = 'rejected', paid_ref = ?
      WHERE id = ?`
  ).run(String(reason || '').slice(0, 200) || null, cash.id);
  audit(actor, 'advent.cash_rejected', cash.id, { reason: reason || null, userId: cash.user_id });
  return serializeCash(db.prepare('SELECT * FROM advent_cash_prizes WHERE id = ?').get(cash.id));
}

function adminOverview() {
  const claimCount = db.prepare('SELECT COUNT(*) AS count FROM advent_claims').get().count;
  const claimUsers = db.prepare('SELECT COUNT(DISTINCT user_id) AS count FROM advent_claims').get().count;
  const cashPending = db
    .prepare(
      `SELECT COALESCE(SUM(amount_cents), 0) AS total, COUNT(*) AS count
         FROM advent_cash_prizes
        WHERE status IN ('pending', 'requested')`
    )
    .get();
  const cashPaid = db
    .prepare(
      `SELECT COALESCE(SUM(amount_cents), 0) AS total, COUNT(*) AS count
         FROM advent_cash_prizes
        WHERE status = 'paid'`
    )
    .get();
  const cashCredited = db
    .prepare(
      `SELECT COALESCE(SUM(amount_cents), 0) AS total, COUNT(*) AS count
         FROM advent_cash_prizes
        WHERE status = 'credited'`
    )
    .get();
  const coupons = db
    .prepare('SELECT COUNT(*) AS issued, COALESCE(SUM(uses), 0) AS used FROM coupons')
    .get();
  const balance = db
    .prepare('SELECT COALESCE(SUM(store_balance_cents), 0) AS total FROM users')
    .get();
  const recent = db
    .prepare(
      `SELECT c.*, u.email AS user_email
         FROM advent_claims c
         LEFT JOIN users u ON u.id = c.user_id
        ORDER BY c.created_at DESC
        LIMIT 60`
    )
    .all()
    .map((row) => ({ ...serializeClaim(row), userEmail: row.user_email || null }));

  return {
    sale: saleInfo(),
    advent: adventInfo(),
    stats: {
      claims: claimCount,
      claimUsers,
      cashPendingCents: cashPending.total,
      cashPendingCount: cashPending.count,
      cashPaidCents: cashPaid.total,
      cashPaidCount: cashPaid.count,
      cashCreditedCents: cashCredited.total,
      cashCreditedCount: cashCredited.count,
      couponsIssued: coupons.issued,
      couponsUsed: coupons.used,
      balanceOutstandingCents: balance.total,
    },
    cashPrizes: listCashPrizes('all'),
    recentClaims: recent,
  };
}

// ── Maintenance ──────────────────────────────────────────────────────────────

function expireStaleOrders(now = Date.now()) {
  let count = 0;

  const pending = db
    .prepare("SELECT id FROM orders WHERE status = 'pending' AND created_at < ? LIMIT 200")
    .all(now - 90 * 60_000);
  for (const row of pending) {
    const result = db
      .prepare("UPDATE orders SET status = 'expired' WHERE id = ? AND status = 'pending'")
      .run(row.id);
    if (result.changes) {
      releaseBalanceForOrder(row.id, 'expired');
      count += 1;
    }
  }

  /* Manual orders can legitimately sit for a while, so only sweep the ones
     that hold holiday value: a pending balance reservation or a coupon. Old
     pre-holiday manual orders are left for the owner to handle. */
  const manual = db
    .prepare(
      `SELECT o.id
         FROM orders o
        WHERE o.status = 'awaiting_payment'
          AND o.created_at < ?
          AND (o.coupon_code IS NOT NULL
               OR EXISTS (SELECT 1 FROM balance_ledger l WHERE l.order_id = o.id AND l.status = 'pending'))
        LIMIT 200`
    )
    .all(now - 14 * DAY);
  for (const row of manual) {
    const result = db
      .prepare("UPDATE orders SET status = 'expired' WHERE id = ? AND status = 'awaiting_payment'")
      .run(row.id);
    if (result.changes) {
      releaseBalanceForOrder(row.id, 'expired');
      count += 1;
    }
  }

  return count;
}

module.exports = {
  DAY,
  SALE_START,
  SALE_END,
  SALE_PERCENT,
  ADVENT_START,
  ADVENT_END,
  ADVENT_LAST_DAY,
  COUPON_TTL,
  saleInfo,
  salePriceCents,
  decorateProduct,
  getBalance,
  listLedger,
  creditBalance,
  reserveBalanceForOrder,
  commitBalanceForOrder,
  releaseBalanceForOrder,
  refundBalanceForOrder,
  normalizeCouponCode,
  findCoupon,
  serializeCoupon,
  createCoupon,
  couponDiscountCents,
  couponProblem,
  markCouponUsed,
  listUserCoupons,
  quoteOrder,
  adventActive,
  adventCurrentDay,
  adventInfo,
  adventStatus,
  choosePrize,
  claimAdvent,
  fulfillPrize,
  serializeClaim,
  serializeCash,
  submitCashPayout,
  convertCashToCredit,
  listUserCashPrizes,
  listCashPrizes,
  markCashPaid,
  rejectCash,
  adminOverview,
  expireStaleOrders,
};
