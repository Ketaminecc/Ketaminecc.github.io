'use strict';

const express = require('express');
const config = require('./config');
const games = require('./games');
const { LICENSE_TABLE_LIST, licenseTable } = require('./license-tables');
const { db, getProduct, listProducts, getSetting, isBlacklisted, audit, stockCounts } = require('./db');
const {
  normalizeEmail,
  validEmail,
  hashPassword,
  verifyPassword,
  rateLimit,
  safeEqual,
  normalizeVerifyCode,
  verifyCodeHash,
  normalizeLicenseKey,
  licenseHash,
  decryptText,
  clientIp,
  ipSubnet,
} = require('./security');
const { issueSession, clearSession, requireUser, optionalUser, USER_COOKIE } = require('./auth');
const {
  getOrderByNumber,
  createOrder,
  fulfillOrder,
  serializeOrderForUser,
  serializeLicenseForUser,
  licenseForOrder,
  licenseStatus,
} = require('./orders');
const { createCheckoutSession, retrieveCheckoutSession, stripeConfigured } = require('./stripe');
const { manualConfig, publicManualConfig, publicPaymentMode } = require('./payments');
const { cryptoRates, cryptoAmounts } = require('./rates');
const { sendPaymentClaim } = require('./discord');
const holiday = require('./holiday');
const shield = require('./shield');

const router = express.Router();

function mePayload(user) {
  return {
    id: user.id,
    email: user.email,
    displayName: user.display_name || user.displayName || null,
    createdAt: user.created_at || user.createdAt,
  };
}

function claimEmailLicenses(user) {
  for (const table of LICENSE_TABLE_LIST) {
    db.prepare(
      `UPDATE ${table}
          SET user_id = ?
        WHERE user_id IS NULL AND lower(email) = lower(?)`
    ).run(user.id, user.email);
  }
}

function publicProduct(p, stock = 0) {
  const product = holiday.decorateProduct(p);
  return {
    id: product.id,
    game: product.game || 'cs2',
    slug: product.slug,
    name: product.name,
    tagline: product.tagline,
    priceCents: product.priceCents,
    compareAtPriceCents: product.compareAtPriceCents,
    saleActive: product.saleActive,
    salePercent: product.salePercent,
    saleEndsAt: product.saleEndsAt,
    saleLabel: product.saleLabel,
    currency: product.currency,
    durationDays: product.durationDays,
    features: product.features,
    badge: product.badge,
    note: product.note,
    stock: Number(stock) || 0,
  };
}

// ── Site metadata ────────────────────────────────────────────────────────────

router.get('/site', rateLimit({ windowMs: 60_000, max: 120, key: 'site' }), (_req, res) => {
  res.json({
    brand: getSetting('brand', config.brand),
    supportEmail: getSetting('support_email', config.supportEmail),
    discordInvite: getSetting('discord_invite', ''),
    payments: publicPaymentMode(),
    stripeConfigured: stripeConfigured(),
    manual: publicManualConfig(),
    sale: holiday.saleInfo(),
    holiday: {
      adventUrl: '/advent.html',
      advent: holiday.adventInfo(),
    },
  });
});

router.get('/health', (_req, res) => {
  const row = db.prepare('SELECT 1 AS ok').get();
  res.json({ ok: row?.ok === 1, time: Date.now() });
});

/* USD → crypto quote for the manual payment page. The buyer still sends the
   payment externally; this only translates the order total at a live rate. */
router.get('/crypto/rates', rateLimit({ windowMs: 60_000, max: 60, key: 'crypto-rates' }), async (req, res) => {
  const manual = manualConfig();
  if (!manual.methods.includes('crypto')) {
    return res.status(404).json({ error: 'Crypto payments are not configured.' });
  }
  const amountCents = Number(req.query.amountCents);
  if (!Number.isFinite(amountCents) || amountCents < 50 || amountCents > 5_000_000) {
    return res.status(400).json({ error: 'Enter a valid order total.' });
  }
  try {
    const rates = await cryptoRates();
    return res.json({
      updatedAt: rates.updatedAt,
      stale: Boolean(rates.stale),
      assets: cryptoAmounts(Math.round(amountCents), manual.crypto, rates),
    });
  } catch (err) {
    console.error('[crypto] rate fetch failed:', err.message);
    return res.status(503).json({ error: 'Live crypto rates are unavailable right now.' });
  }
});

router.get('/products', rateLimit({ windowMs: 60_000, max: 120, key: 'products' }), (req, res) => {
  const requested = String(req.query.game || '').trim().toLowerCase();
  if (requested && !games.isGame(requested)) {
    return res.status(400).json({ error: 'Unknown game.' });
  }
  const counts = stockCounts();
  const products = listProducts(requested ? { game: requested } : {});
  return res.json({ products: products.map((p) => publicProduct(p, counts[p.id] || 0)) });
});

// ── Auth ─────────────────────────────────────────────────────────────────────

const authLimiter = rateLimit({ windowMs: 15 * 60_000, max: 20, key: 'auth' });
const registerLimiter = rateLimit({ windowMs: 60 * 60_000, max: 8, key: 'register' });

router.post('/auth/register', registerLimiter, async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  const password = String(req.body?.password || '');
  const displayName = String(req.body?.displayName || '').trim().slice(0, 60);
  const ip = clientIp(req);

  if (!validEmail(email)) return res.status(400).json({ error: 'Enter a valid email address.' });
  if (password.length < 8 || password.length > 200) {
    return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  }
  if (isBlacklisted('email', email) || (ip && isBlacklisted('ip', ip))) {
    return res.status(403).json({ error: 'This account is not eligible for registration.' });
  }

  let attempt;
  try {
    attempt = shield.beginSignup(req, email);
  } catch (err) {
    if (err.status) return shield.sendError(res, err);
    throw err;
  }

  let created = false;
  try {
    const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
    if (existing) {
      shield.finishSignup(attempt.id, 'rejected');
      return res.status(409).json({ error: 'An account with this email already exists. Sign in instead.' });
    }

    const id = `usr_${require('crypto').randomBytes(12).toString('hex')}`;
    const now = Date.now();
    const passwordHash = await hashPassword(password);
    try {
      db.prepare(
        'INSERT INTO users (id, email, password_hash, display_name, role, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run(id, email, passwordHash, displayName || email.split('@')[0], 'customer', now, now);
    } catch (err) {
      shield.finishSignup(attempt.id, 'rejected');
      if (/unique|constraint/i.test(String(err.message || ''))) {
        return res.status(409).json({ error: 'An account with this email already exists. Sign in instead.' });
      }
      throw err;
    }
    created = true;
    shield.finishSignup(attempt.id, 'created', id);

    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    claimEmailLicenses(user);
    const session = issueSession(req, res, { userId: id, role: 'user', cookieName: USER_COOKIE, ttl: 14 * 24 * 60 * 60 * 1000 });
    audit(`user:${email}`, 'account.register', id, { ip, subnet: ipSubnet(ip) });
    return res.status(201).json({ user: mePayload(user), token: session.token });
  } catch (err) {
    if (!created) shield.finishSignup(attempt.id, 'rejected');
    console.error('[auth] register failed:', err.message);
    if (!res.headersSent) {
      return res.status(500).json({ error: 'Could not create the account. Try again.' });
    }
    return;
  }
});

router.post('/auth/login', authLimiter, async (req, res) => {
  const email = normalizeEmail(req.body?.email);
  const password = String(req.body?.password || '');
  if (!email || !password) return res.status(400).json({ error: 'Email and password are required.' });

  let guard;
  try {
    guard = shield.assertLoginAllowed(req, email);
  } catch (err) {
    if (err.status) return shield.sendError(res, err);
    throw err;
  }

  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!user) {
    shield.recordLoginFailure(req, email);
    await new Promise((resolve) => setTimeout(resolve, 120));
    return res.status(401).json({ error: 'Incorrect email or password.' });
  }
  if (user.blacklisted) {
    shield.recordLoginFailure(req, email);
    return res.status(403).json({ error: 'This account has been suspended.' });
  }
  const ok = await verifyPassword(password, user.password_hash);
  if (!ok) {
    shield.recordLoginFailure(req, email);
    await new Promise((resolve) => setTimeout(resolve, 120));
    return res.status(401).json({ error: 'Incorrect email or password.' });
  }

  db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(Date.now(), user.id);
  claimEmailLicenses(user);
  const session = issueSession(req, res, { userId: user.id, role: 'user', cookieName: USER_COOKIE, ttl: 14 * 24 * 60 * 60 * 1000 });
  shield.recordLoginSuccess(req, email);
  audit(`user:${user.email}`, 'account.login', user.id, { ip: guard.ip, subnet: guard.subnet });
  return res.json({ user: mePayload(user), token: session.token });
});

router.post('/auth/logout', rateLimit({ windowMs: 60_000, max: 30, key: 'logout' }), (req, res) => {
  clearSession(req, res, USER_COOKIE);
  res.json({ ok: true });
});

router.get('/me', rateLimit({ windowMs: 60_000, max: 180, key: 'me' }), optionalUser, (req, res) => {
  res.json({
    user: req.user ? mePayload(req.user) : null,
    payments: publicPaymentMode(),
  });
});

router.post(
  '/auth/password',
  rateLimit({ windowMs: 15 * 60_000, max: 6, key: 'password-change' }),
  requireUser,
  async (req, res) => {
    const current = String(req.body?.currentPassword || '');
    const next = String(req.body?.newPassword || '');
    if (next.length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters.' });
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    if (!(await verifyPassword(current, user.password_hash))) {
      return res.status(401).json({ error: 'Current password is incorrect.' });
    }
    const hash = await hashPassword(next);
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, user.id);
    db.prepare("DELETE FROM sessions WHERE user_id = ? AND role = 'user'").run(user.id);
    const session = issueSession(req, res, {
      userId: user.id,
      role: 'user',
      cookieName: USER_COOKIE,
      ttl: 14 * 24 * 60 * 60 * 1000,
    });
    audit(`user:${user.email}`, 'account.password_change', user.id, { ip: clientIp(req) });
    res.json({ ok: true, token: session.token });
  }
);

// ── Checkout & orders ────────────────────────────────────────────────────────

function holidayError(res, err) {
  const status = Number(err?.status) || 400;
  return res.status(status).json({
    error: err?.message || 'Could not complete that request.',
    code: err?.code || null,
  });
}

router.get('/balance', requireUser, rateLimit({ windowMs: 60_000, max: 60, key: 'balance' }), (req, res) => {
  res.json({
    balance: holiday.getBalance(req.user.id),
    ledger: holiday.listLedger(req.user.id, 50),
  });
});

router.get('/coupons', requireUser, rateLimit({ windowMs: 60_000, max: 60, key: 'coupons' }), (req, res) => {
  res.json({ coupons: holiday.listUserCoupons(req.user.id) });
});

/* Checkout uses this to preview the exact server price before the buyer hits
   pay. The same quote is recomputed inside POST /checkout. */
router.post(
  '/coupons/preview',
  requireUser,
  rateLimit({ windowMs: 60_000, max: 60, key: 'coupon-preview' }),
  (req, res) => {
    const product = getProduct(req.body?.productId || req.body?.slug || '');
    if (!product || !product.active) return res.status(404).json({ error: 'Product not available.' });
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    try {
      const quote = holiday.quoteOrder(user, product, {
        couponCode: req.body?.couponCode,
        useBalance: req.body?.useBalance,
      });
      return res.json({ quote });
    } catch (err) {
      return holidayError(res, err);
    }
  }
);

router.get('/holiday', rateLimit({ windowMs: 60_000, max: 120, key: 'holiday' }), optionalUser, (req, res) => {
  const sale = holiday.saleInfo();
  const base = holiday.adventInfo();
  if (!req.user) {
    return res.json({ sale, advent: base, user: null });
  }
  return res.json({
    sale,
    advent: { ...base, ...holiday.adventStatus(req.user.id) },
    user: { balance: holiday.getBalance(req.user.id) },
  });
});

router.get('/holiday/advent', requireUser, rateLimit({ windowMs: 60_000, max: 60, key: 'advent' }), (req, res) => {
  res.json({
    sale: holiday.saleInfo(),
    advent: holiday.adventStatus(req.user.id),
  });
});

router.post(
  '/holiday/advent/claim',
  requireUser,
  rateLimit({ windowMs: 60 * 60_000, max: 30, key: 'advent-claim' }),
  (req, res) => {
    const day = Number(req.body?.day);
    try {
      const result = holiday.claimAdvent(req.user.id, day, { ip: clientIp(req) });
      return res.json({ ok: true, ...result });
    } catch (err) {
      return holidayError(res, err);
    }
  }
);

router.get('/holiday/cash', requireUser, rateLimit({ windowMs: 60_000, max: 60, key: 'cash-list' }), (req, res) => {
  res.json({ prizes: holiday.listUserCashPrizes(req.user.id) });
});

router.post(
  '/holiday/cash/:id',
  requireUser,
  rateLimit({ windowMs: 60 * 60_000, max: 20, key: 'advent-cash' }),
  (req, res) => {
    try {
      const prize = holiday.submitCashPayout(req.user.id, req.params.id, {
        method: req.body?.method,
        handle: req.body?.handle,
      });
      return res.json({ ok: true, prize });
    } catch (err) {
      return holidayError(res, err);
    }
  }
);

router.post(
  '/holiday/cash/:id/credit',
  requireUser,
  rateLimit({ windowMs: 60 * 60_000, max: 20, key: 'advent-cash-credit' }),
  (req, res) => {
    try {
      const result = holiday.convertCashToCredit(req.user.id, req.params.id);
      return res.json({ ok: true, ...result });
    } catch (err) {
      return holidayError(res, err);
    }
  }
);

router.post('/checkout', requireUser, rateLimit({ windowMs: 10 * 60_000, max: 15, key: 'checkout' }), async (req, res) => {
  const product = getProduct(req.body?.productId || req.body?.slug || '');
  if (!product || !product.active) return res.status(404).json({ error: 'Product not available.' });
  if (isBlacklisted('email', req.user.email) || (clientIp(req) && isBlacklisted('ip', clientIp(req)))) {
    return res.status(403).json({ error: 'Checkout is restricted for this account.' });
  }

  // The product is the source of truth. An omitted game is fine for older
  // clients, but an explicit mismatch is rejected so a Rust product can never
  // be bought into the CS2 namespace (or the reverse).
  const requestedGame = String(req.body?.game || '').trim().toLowerCase();
  if (requestedGame && !games.isGame(requestedGame)) {
    return res.status(400).json({ error: 'Unknown game.' });
  }
  const productGame = product.game || 'cs2';
  if (requestedGame && requestedGame !== productGame) {
    return res.status(409).json({ error: 'That plan belongs to a different game.' });
  }

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  const mode = publicPaymentMode();

  let method = null;
  if (mode === 'manual') {
    const manual = manualConfig();
    method = String(req.body?.method || '').trim().toLowerCase() || manual.methods[0];
    if (!manual.methods.includes(method)) {
      return res.status(400).json({ error: 'Choose a valid payment method.' });
    }
  }

  let quote;
  try {
    quote = holiday.quoteOrder(user, product, {
      couponCode: req.body?.couponCode,
      useBalance: req.body?.useBalance,
    });
  } catch (err) {
    return holidayError(res, err);
  }

  let order;
  try {
    order = createOrder(user, product, {
      status: mode === 'manual' ? 'awaiting_payment' : 'pending',
      paymentMethod: method,
      game: productGame,
      amountCents: quote.totalCents,
      subtotalCents: quote.subtotalCents,
      saleDiscountCents: quote.saleDiscountCents,
      couponCode: quote.couponCode,
      couponDiscountCents: quote.couponDiscountCents,
      balanceAppliedCents: quote.balanceAppliedCents,
      meta: {
        holidayPricing: true,
        saleActive: quote.saleActive,
        salePercent: quote.salePercent,
        priceAfterSaleCents: quote.priceAfterSaleCents,
      },
    });
  } catch (err) {
    return holidayError(res, err);
  }

  if (mode === 'disabled') {
    db.prepare("UPDATE orders SET status = 'failed' WHERE id = ?").run(order.id);
    holiday.releaseBalanceForOrder(order.id, 'payments-disabled');
    return res.status(503).json({ error: 'Payments are not configured yet. Contact support.' });
  }

  /* If the sale, a coupon, and store balance cover the whole order, there is
     nothing for Stripe or a manual payment to collect. Issue the key now. */
  if (quote.totalCents === 0) {
    const result = await fulfillOrder(order, {
      ip: clientIp(req),
      source: quote.balanceAppliedCents > 0 ? 'store-balance' : 'coupon',
    });
    return res.json({
      mode: quote.balanceAppliedCents > 0 ? 'balance' : 'credit',
      url: `/checkout-success.html?order=${encodeURIComponent(order.number)}`,
      order: serializeOrderForUser(result.order),
    });
  }

  if (mode === 'manual') {
    return res.json({ mode: 'manual', order: serializeOrderForUser(order), quote });
  }

  if (mode === 'demo') {
    const result = await fulfillOrder(order, { ip: clientIp(req), source: 'demo' });
    return res.json({
      mode: 'demo',
      url: `/checkout-success.html?order=${encodeURIComponent(order.number)}`,
      order: serializeOrderForUser(result.order),
    });
  }

  try {
    const session = await createCheckoutSession({ order, product, user });
    db.prepare('UPDATE orders SET stripe_session_id = ? WHERE id = ?').run(session.id, order.id);
    return res.json({ mode: 'stripe', url: session.url });
  } catch (err) {
    db.prepare("UPDATE orders SET status = 'failed' WHERE id = ?").run(order.id);
    holiday.releaseBalanceForOrder(order.id, 'stripe-failed');
    console.error('[stripe] checkout failed:', err.message);
    return res.status(502).json({ error: 'Could not start checkout. Please try again.' });
  }
});

router.get('/orders', requireUser, rateLimit({ windowMs: 60_000, max: 60, key: 'orders' }), (req, res) => {
  const rows = db
    .prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 100')
    .all(req.user.id);
  res.json({ orders: rows.map(serializeOrderForUser) });
});

router.get('/licenses', requireUser, rateLimit({ windowMs: 60_000, max: 60, key: 'licenses' }), (req, res) => {
  const rows = db
    .prepare(
      `SELECT l.*, p.name AS product_name, o.number AS order_number
       FROM licenses l
       LEFT JOIN products p ON p.id = l.product_id
       LEFT JOIN orders o ON o.id = l.order_id
       WHERE l.user_id = ? OR (l.email IS NOT NULL AND lower(l.email) = lower(?))
       ORDER BY l.issued_at DESC LIMIT 300`
    )
    .all(req.user.id, req.user.email);
  res.json({ licenses: rows.map(serializeLicenseForUser) });
});

/* Giveaway and reseller keys are issued unowned. The customer signs in,
   pastes the key here, and the key is activated onto their account. A key
   that is already active on another account stays where it is. */
router.post(
  '/licenses/redeem',
  requireUser,
  rateLimit({ windowMs: 60_000, max: 10, key: 'license-redeem' }),
  (req, res) => {
    const key = normalizeLicenseKey(String(req.body?.key || ''));
    if (key.length < 16) {
      return res.status(400).json({ error: 'Enter the full license key.' });
    }

    const row = db
      .prepare(
        `SELECT l.*, p.name AS product_name, o.number AS order_number,
                u.blacklisted AS user_blacklisted
         FROM licenses l
         LEFT JOIN products p ON p.id = l.product_id
         LEFT JOIN orders o ON o.id = l.order_id
         LEFT JOIN users u ON u.id = l.user_id
         WHERE l.key_hash = ?`
      )
      .get(licenseHash(key));
    if (!row) {
      return res.status(404).json({ error: 'That license key was not found.' });
    }
    if (isBlacklisted('key', row.key_hash)) {
      return res.status(403).json({ error: 'This license key has been blocked.' });
    }
    if (row.user_blacklisted) {
      return res.status(403).json({ error: 'This account is suspended.' });
    }

    const accountEmail = normalizeEmail(req.user.email);
    const ownerEmail = row.email ? normalizeEmail(row.email) : '';
    const mine =
      (row.user_id && row.user_id === req.user.id) ||
      (!row.user_id && ownerEmail && ownerEmail === accountEmail);

    if (row.status === 'active') {
      if (!mine) {
        return res.status(409).json({ error: 'This license has already been redeemed.' });
      }
      return res.json({
        ok: true,
        already: true,
        source: 'stock',
        license: serializeLicenseForUser(row),
      });
    }
    if (row.status === 'revoked' || row.status === 'blacklisted') {
      return res.status(403).json({ error: 'This license is no longer valid.' });
    }
    const source = row.status === 'reseller' ? 'reseller' : 'stock';
    if (row.status !== 'stock' && row.status !== 'reseller') {
      return res.status(409).json({ error: 'This license cannot be redeemed.' });
    }
    if (row.user_id || (ownerEmail && ownerEmail !== accountEmail)) {
      return res.status(409).json({ error: 'This license has already been redeemed.' });
    }

    const now = Date.now();
    const days = row.duration_days;
    const expiresAt = days === null || days === undefined
      ? null
      : now + Number(days) * 86_400_000;
    const table = licenseTable(row.game);
    const result = db
      .prepare(
        `UPDATE ${table}
            SET status = 'active', user_id = ?, email = ?, issued_at = ?, expires_at = ?
          WHERE id = ? AND status IN ('stock', 'reseller')`
      )
      .run(req.user.id, req.user.email, now, expiresAt, row.id);
    if (!result.changes) {
      return res.status(409).json({ error: 'This license was just redeemed.' });
    }

    const fresh = db
      .prepare(
        `SELECT l.*, p.name AS product_name, o.number AS order_number
         FROM licenses l
         LEFT JOIN products p ON p.id = l.product_id
         LEFT JOIN orders o ON o.id = l.order_id
         WHERE l.id = ?`
      )
      .get(row.id);
    audit(`user:${req.user.email}`, 'license.redeem', row.id, {
      preview: row.key_preview,
      product: row.product_id,
      source,
      ip: clientIp(req),
    });
    let plain = null;
    try {
      plain = decryptText(fresh.key_enc);
    } catch {
      plain = null;
    }
    return res.json({
      ok: true,
      already: false,
      source,
      license: serializeLicenseForUser(fresh),
      key: plain,
    });
  }
);

router.get('/orders/:number', requireUser, rateLimit({ windowMs: 60_000, max: 60, key: 'order-detail' }), (req, res) => {
  const order = getOrderByNumber(req.params.number);
  if (!order || order.user_id !== req.user.id) return res.status(404).json({ error: 'Order not found.' });
  res.json({ order: serializeOrderForUser(order) });
});

/* Reconcile a pending Stripe order without waiting for a webhook. The success
   page calls this so a rotated tunnel or a missed webhook cannot strand a paid
   order. */
router.post(
  '/orders/:number/sync',
  requireUser,
  rateLimit({ windowMs: 60_000, max: 40, key: 'order-sync' }),
  async (req, res) => {
    let order = getOrderByNumber(req.params.number);
    if (!order || order.user_id !== req.user.id) return res.status(404).json({ error: 'Order not found.' });

    if (order.status === 'pending' && order.stripe_session_id && stripeConfigured()) {
      try {
        const session = await retrieveCheckoutSession(order.stripe_session_id);
        const paymentIntent =
          typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id;
        if (session.payment_status === 'paid') {
          await fulfillOrder(order, { paymentIntent, sessionId: session.id, source: 'stripe-sync' });
          order = getOrderByNumber(order.number);
        } else if (session.status === 'expired') {
          db.prepare("UPDATE orders SET status = 'expired' WHERE id = ? AND status = 'pending'").run(order.id);
          holiday.releaseBalanceForOrder(order.id, 'expired');
          order = getOrderByNumber(order.number);
        }
      } catch (err) {
        console.error('[stripe] order sync failed:', err.message);
      }
    }

    return res.json({ order: serializeOrderForUser(order) });
  }
);

/* Buyer says they sent a manual payment. The owner still verifies and confirms
   from the admin console; this only records the reference and pings Discord. */
router.post(
  '/orders/:number/claim',
  requireUser,
  rateLimit({ windowMs: 60 * 60_000, max: 20, key: 'order-claim' }),
  async (req, res) => {
    const order = getOrderByNumber(req.params.number);
    if (!order || order.user_id !== req.user.id) return res.status(404).json({ error: 'Order not found.' });
    if (order.status !== 'awaiting_payment') {
      return res.status(409).json({ error: 'This order is not awaiting payment.' });
    }
    const manual = manualConfig();
    const method = String(req.body?.method || order.payment_method || '').trim().toLowerCase();
    if (!manual.methods.includes(method)) {
      return res.status(400).json({ error: 'Choose a valid payment method.' });
    }
    const reference = String(req.body?.reference || '').trim().slice(0, 200);
    const firstClaim = !order.payment_claimed_at;
    db.prepare('UPDATE orders SET payment_method = ?, payment_ref = ?, payment_claimed_at = ? WHERE id = ?').run(
      method,
      reference || null,
      Date.now(),
      order.id
    );
    const updated = getOrderByNumber(order.number);
    if (firstClaim) {
      try {
        await sendPaymentClaim({ order: updated, method, reference });
      } catch (err) {
        console.error('[manual] claim notification failed:', err.message);
      }
    }
    return res.json({ ok: true, order: serializeOrderForUser(updated) });
  }
);

// ── Public license validation (for your software client) ─────────────────────

router.get('/license/validate', rateLimit({ windowMs: 60_000, max: 90, key: 'validate' }), (req, res) => {
  const key = String(req.query.key || '');
  const requestedGame = String(req.query.game || '').trim().toLowerCase();
  if (requestedGame && !games.isGame(requestedGame)) {
    return res.status(400).json({ valid: false, error: 'Unknown game.' });
  }
  if (!normalizeLicenseKey(key)) return res.status(400).json({ valid: false, error: 'Missing license key.' });
  const row = db
    .prepare(
      `SELECT l.*, p.name AS product_name, o.number AS order_number, u.email, u.blacklisted AS user_blacklisted
       FROM licenses l
       LEFT JOIN products p ON p.id = l.product_id
       LEFT JOIN orders o ON o.id = l.order_id
       LEFT JOIN users u ON u.id = l.user_id
       WHERE l.key_hash = ?`
    )
    .get(licenseHash(key));

  if (!row) return res.json({ valid: false, status: 'not_found' });
  if (isBlacklisted('key', row.key_hash)) {
    return res.json({ valid: false, status: 'blacklisted', product: row.product_name });
  }
  const licenseGame = row.game || 'cs2';
  if (requestedGame && requestedGame !== licenseGame) {
    return res.json({
      valid: false,
      status: 'wrong_product',
      product: row.product_name,
      game: licenseGame,
      requestedGame,
    });
  }
  const status = row.user_blacklisted ? 'revoked' : licenseStatus(row);
  return res.json({
    valid: status === 'active',
    status,
    product: row.product_name,
    game: row.game || 'cs2',
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    order: row.order_number,
    preview: row.key_preview,
  });
});

// ── Discord bot: HWID reset ──────────────────────────────────────────────────
/*
   `!resethwid` in the bot posts here with the shared secret. A reset only
   deletes the binding row: the license, its email and its expiry are untouched,
   and the next successful sign in binds whatever machine presents the key.
   Owner-only by construction - the secret never leaves the bot's .env.
*/
router.post(
  '/internal/hwid-reset',
  rateLimit({ windowMs: 60_000, max: 30, key: 'hwid-reset' }),
  (req, res) => {
    if (!safeEqual(req.headers['x-bot-secret'] || '', config.botSecret)) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const key = normalizeLicenseKey(String(req.body?.key || ''));
    if (key.length < 16) {
      return res.status(400).json({ error: 'Paste the full license key.' });
    }

    const row = db
      .prepare(
        `SELECT l.*, p.name AS product_name
           FROM licenses l
           LEFT JOIN products p ON p.id = l.product_id
          WHERE l.key_hash = ?`
      )
      .get(licenseHash(key));
    if (!row) return res.status(404).json({ error: 'That license key was not found.' });

    const licensing = require('./licensing');
    const binding = licensing.bindingForLicense(row.id);
    const removed = licensing.resetBinding(row.id);

    audit(`discord:${String(req.body?.actor || 'bot').slice(0, 60)}`, 'license.hwid_reset', row.id, {
      preview: row.key_preview,
      bound: binding ? binding.hwid_preview : null,
      ip: binding ? binding.last_ip : null,
    });

    return res.json({
      ok: true,
      removed,
      keyPreview: row.key_preview,
      product: row.product_name || null,
      game: row.game || 'cs2',
      email: row.email || null,
      status: row.user_blacklisted ? 'revoked' : licenseStatus(row),
      expiresAt: row.expires_at,
      previous: binding
        ? {
            hwidPreview: binding.hwid_preview,
            boundAt: binding.bound_at,
            lastSeenAt: binding.last_seen_at,
            lastIp: binding.last_ip,
            loginCount: Number(binding.login_count) || 0,
          }
        : null,
      nextStep: removed
        ? 'The next sign in binds a new machine.'
        : 'This key had no hardware binding; the next sign in will create one.',
    });
  }
);

// ── Discord bot: one-time reveal of encrypted purchase records ───────────────

router.post('/internal/reveal', rateLimit({ windowMs: 60_000, max: 30, key: 'bot' }), (req, res) => {
  if (!safeEqual(req.headers['x-bot-secret'] || '', config.botSecret)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const code = normalizeVerifyCode(req.body?.code || '');
  if (code.length !== 8) return res.status(400).json({ error: 'Verification code must be 8 characters.' });

  const row = db
    .prepare('SELECT * FROM verify_codes WHERE code_hash = ?')
    .get(verifyCodeHash(code));
  if (!row) return res.status(404).json({ error: 'Verification code not found.' });
  if (row.used_at) return res.status(409).json({ error: 'This code has already been used.', usedAt: row.used_at });
  if (row.expires_at < Date.now()) return res.status(410).json({ error: 'This verification code has expired.' });

  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(row.order_id);
  if (!order) return res.status(404).json({ error: 'Order record missing.' });
  const license = licenseForOrder(order.id);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(order.user_id);
  let licenseKey = null;
  if (license) {
    try {
      licenseKey = require('./security').decryptText(license.key_enc);
    } catch {
      licenseKey = null;
    }
  }

  db.prepare('UPDATE verify_codes SET used_at = ?, used_by = ? WHERE id = ?').run(
    Date.now(),
    String(req.body?.actor || 'discord:owner').slice(0, 100),
    row.id
  );
  audit('discord-owner', 'purchase.reveal', order.number, { codeId: row.id });

  return res.json({
    purchaseId: order.number,
    status: order.status,
    product: order.product_name,
    game: order.game || 'cs2',
    amountCents: order.amount_cents,
    currency: order.currency,
    customerEmail: order.customer_email,
    customerName: user?.display_name || null,
    customerId: order.user_id,
    licenseKey,
    licenseStatus: license ? licenseStatus(license) : null,
    issuedAt: license?.issued_at || null,
    expiresAt: license?.expires_at || null,
    stripeSessionId: order.stripe_session_id,
    paymentIntent: order.stripe_payment_intent,
    createdAt: order.created_at,
    paidAt: order.paid_at,
    revealedAt: Date.now(),
  });
});

module.exports = router;
