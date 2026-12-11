'use strict';

(function () {
  const params = new URLSearchParams(window.location.search);
  const errorBox = document.getElementById('checkout-error');
  const payBtn = document.getElementById('pay-btn');
  const payLabel = document.getElementById('pay-label');
  const couponInput = document.getElementById('coupon-input');
  const couponApply = document.getElementById('coupon-apply');
  const couponNote = document.getElementById('coupon-note');
  const useBalanceInput = document.getElementById('use-balance');
  const balanceAmount = document.getElementById('balance-amount');
  const balanceNote = document.getElementById('balance-note');

  let product = null;
  let catalog = [];
  let payments = 'stripe';
  let manual = null;
  let payBlocked = false;
  let balance = { balanceCents: 0, pendingCents: 0, availableCents: 0 };
  let appliedCoupon = '';
  let couponError = '';
  let quote = null;
  let quoteSeq = 0;
  // Store credit is applied by default, but only once: if the buyer unchecks
  // it, later quote refreshes must not quietly turn it back on.
  let balanceTouched = false;
  let balanceAutoApplied = false;
  let paymentModeDefault = 'Stripe';
  let paymentNoteDefault = 'Encrypted in transit · signed payment webhook';

  // The key is minted for one game; the platform is part of the order, not an
  // afterthought. There is deliberately no default: a buyer has to pick the
  // game before the payment step unlocks.
  const GAMES = ['cs2', 'rust'];
  const GAME_LABEL = { cs2: 'Counter-Strike 2', rust: 'Rust' };
  const requested = String(params.get('game') || '').toLowerCase();
  const productSlug = String(params.get('product') || '');
  let game = GAMES.includes(requested) ? requested : null;

  const money = (cents, currency = 'usd') => window.KET.money(cents, currency);

  function paintPlatform() {
    document.querySelectorAll('[data-platform]').forEach((button) => {
      const active = button.dataset.platform === game;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    });

    const label = game ? GAME_LABEL[game] : 'Not selected';
    const summary = document.getElementById('summary-game');
    if (summary) summary.textContent = label;
    const mode = document.getElementById('game-mode');
    if (mode) mode.textContent = label;
  }

  function switchGame(next) {
    game = GAMES.includes(next) ? next : null;
    paintPlatform();
    paintProduct();
    const url = new URL(window.location.href);
    if (game) url.searchParams.set('game', game);
    else url.searchParams.delete('game');
    if (product) url.searchParams.set('product', product.slug);
    else url.searchParams.delete('product');
    window.history.replaceState({}, '', url);
    updatePay();
  }

  document.querySelectorAll('[data-platform]').forEach((button) => {
    button.addEventListener('click', () => switchGame(button.dataset.platform));
  });

  function showError(message) {
    errorBox.textContent = message;
    errorBox.classList.add('show');
  }

  function clearError() {
    errorBox.classList.remove('show');
    errorBox.textContent = '';
  }

  function baseLabel() {
    if (payments === 'disabled') return 'Payments offline';
    if (quote) {
      const total = Math.max(0, Number(quote.totalCents) || 0);
      const credit = Math.max(0, Number(quote.balanceAppliedCents) || 0);
      if (total === 0) {
        return credit > 0 ? 'Pay with store credit — $0' : 'Complete order — $0';
      }
      if (credit > 0) {
        const rest = money(total);
        if (payments === 'demo') return `Complete demo checkout — ${rest} after credit`;
        if (payments === 'manual') return `Create order — ${rest} after credit`;
        return `Pay ${rest} after store credit`;
      }
    }
    if (payments === 'demo') return 'Complete demo checkout';
    if (payments === 'manual') return 'Create order & pay';
    return 'Continue to Stripe';
  }

  // One place decides whether the button is live, so a late payment-mode
  // response cannot re-enable it before a game and plan are available.
  function updatePay() {
    payBtn.disabled = payBlocked || !product || !game;
    if (!game) payLabel.textContent = 'Select a game to continue';
    else if (!product) payLabel.textContent = 'No plan available';
    else payLabel.textContent = baseLabel();
  }

  function durationLabel(days) {
    if (days === null || days === undefined) return 'Lifetime';
    if (days % 30 === 0) return `${days / 30} month${days > 30 ? 's' : ''}`;
    return `${days} day${days === 1 ? '' : 's'}`;
  }

  function gameProducts() {
    if (!game) return [];
    return catalog.filter((item) => (item.game || 'cs2') === game);
  }

  function paintsBalance() {
    const available = Math.max(0, Number(balance.availableCents) || 0);
    balanceAmount.textContent = money(available);
    useBalanceInput.disabled = available <= 0;
    if (available <= 0) useBalanceInput.checked = false;
    paintBalanceNote();
  }

  function useBalanceWanted() {
    return Boolean(useBalanceInput.checked) && Number(balance.availableCents) > 0;
  }

  function autoApplyBalance() {
    if (balanceAutoApplied) return;
    balanceAutoApplied = true;
    if (!balanceTouched && Number(balance.availableCents) > 0) {
      useBalanceInput.checked = true;
    }
  }

  function paintBalanceNote() {
    if (!balanceNote) return;
    const available = Math.max(0, Number(balance.availableCents) || 0);
    if (available <= 0) {
      balanceNote.textContent =
        'No store credit yet — advent prizes and cash conversions are added here.';
      return;
    }
    if (!useBalanceWanted()) {
      balanceNote.textContent = `${money(
        available
      )} available — check the box to apply it to this order.`;
      return;
    }
    if (!quote) {
      balanceNote.textContent = `${money(available)} available — applying it to this order…`;
      return;
    }
    const credit = Math.max(0, Number(quote.balanceAppliedCents) || 0);
    const total = Math.max(0, Number(quote.totalCents) || 0);
    if (total === 0) {
      balanceNote.textContent =
        credit > 0
          ? `Your store credit covers the full order (${money(credit)} applied). No card needed.`
          : 'This order is fully covered — no card needed.';
      return;
    }
    balanceNote.textContent =
      credit > 0
        ? `${money(credit)} in store credit applied — ${money(total)} left to pay.`
        : `${money(available)} available and will be applied to this order.`;
  }

  function paintPaymentMode() {
    const modeEl = document.getElementById('payment-mode');
    const noteEl = document.getElementById('payment-note');
    const cardLine = document.getElementById('card-data-line');
    if (!modeEl) return;
    const hasQuote = Boolean(quote);
    const credit = hasQuote ? Math.max(0, Number(quote.balanceAppliedCents) || 0) : 0;
    const total = hasQuote ? Math.max(0, Number(quote.totalCents) || 0) : null;

    if (payments === 'disabled') {
      modeEl.textContent = paymentModeDefault;
      if (noteEl) noteEl.textContent = paymentNoteDefault;
      return;
    }
    if (hasQuote && total === 0 && credit > 0) {
      modeEl.textContent = 'Store credit';
      if (noteEl) noteEl.textContent = 'Paid in full with store credit · instant delivery';
      if (cardLine) cardLine.hidden = true;
      return;
    }
    if (hasQuote && credit > 0) {
      modeEl.textContent = `${paymentModeDefault} + credit`;
      if (noteEl) {
        noteEl.textContent = `${money(credit)} store credit applied · ${money(total)} due at checkout`;
      }
      if (cardLine) cardLine.hidden = payments === 'manual';
      return;
    }
    modeEl.textContent = paymentModeDefault;
    if (noteEl) noteEl.textContent = paymentNoteDefault;
    if (cardLine) cardLine.hidden = payments === 'manual';
  }

  function setCouponNote(text, isError) {
    couponNote.textContent = text || '';
    couponNote.hidden = !text;
    couponNote.classList.toggle('is-error', Boolean(isError));
  }

  /* Every price shown here comes from the server. The browser never computes a
     discount; it only requests a fresh quote and paints the result. */
  async function refreshQuote() {
    if (!product) {
      quote = null;
      paintQuote();
      return;
    }
    const seq = ++quoteSeq;
    const body = {
      productId: product.id,
      useBalance: useBalanceWanted(),
    };
    if (appliedCoupon) body.couponCode = appliedCoupon;

    try {
      const data = await window.KET.api('/api/coupons/preview', { method: 'POST', body });
      if (seq !== quoteSeq) return;
      quote = data.quote;
      if (quote && quote.couponCode) appliedCoupon = quote.couponCode;
      if (couponError) {
        setCouponNote(couponError, true);
      } else if (quote && quote.couponDiscountCents > 0) {
        const expires = quote.coupon?.expiresAt
          ? ` Expires ${window.KET.date(quote.coupon.expiresAt)}.`
          : '';
        setCouponNote(
          `Coupon ${quote.couponCode} applied — ${money(quote.couponDiscountCents)} off.${expires}`,
          false
        );
      } else {
        setCouponNote('', false);
      }
      paintQuote();
      updatePay();
    } catch (err) {
      if (seq !== quoteSeq) return;
      // A rejected coupon should not block the rest of the order: drop the
      // code, explain why, and fetch the plain price again.
      if (err.status === 400 && appliedCoupon) {
        appliedCoupon = '';
        couponError = err.message || 'That coupon could not be applied.';
        quote = null;
        refreshQuote();
        return;
      }
      quote = null;
      paintQuote();
      updatePay();
    }
  }

  function paintProduct() {
    const name = document.getElementById('summary-name');
    const tagline = document.getElementById('summary-tagline');
    const duration = document.getElementById('summary-duration');

    quote = null;
    if (!game) {
      product = null;
      name.textContent = 'Select a game';
      tagline.textContent = 'Choose CS2 or Rust to load that game’s plans.';
      duration.textContent = '—';
      document.title = 'Checkout — Ketamine.cc';
      paintQuote();
      return;
    }

    const pool = gameProducts();
    product = pool.find((item) => item.slug === productSlug) || pool[0] || null;
    if (!product) {
      name.textContent = 'No plans available';
      tagline.textContent = `${GAME_LABEL[game]} checkout is not open right now.`;
      duration.textContent = '—';
      document.title = `Checkout · ${GAME_LABEL[game]} — Ketamine.cc`;
      paintQuote();
      return;
    }

    name.textContent = product.name;
    tagline.textContent = product.tagline || '';
    duration.textContent = durationLabel(product.durationDays);
    document.title = `Checkout · ${product.name} — Ketamine.cc`;
    paintQuote();
    refreshQuote();
  }

  function paintQuote() {
    const price = document.getElementById('summary-price');
    const compare = document.getElementById('summary-compare');
    const saleLine = document.getElementById('sale-line');
    const saleChip = document.getElementById('sale-chip');
    const saleValue = document.getElementById('summary-sale');
    const couponLine = document.getElementById('coupon-line');
    const couponLabel = document.getElementById('coupon-line-label');
    const couponValue = document.getElementById('summary-coupon');
    const balanceLine = document.getElementById('balance-line');
    const balanceValue = document.getElementById('summary-balance');
    const total = document.getElementById('summary-total');

    if (!product) {
      price.textContent = '—';
      compare.hidden = true;
      saleLine.hidden = true;
      couponLine.hidden = true;
      balanceLine.hidden = true;
      total.textContent = '—';
      total.classList.remove('holiday-total');
      paintBalanceNote();
      paintPaymentMode();
      return;
    }

    const currency = product.currency || 'usd';
    const original = Number(product.compareAtPriceCents);
    const salePrice = quote ? quote.priceAfterSaleCents : Number(product.priceCents);
    price.textContent = money(salePrice, currency);

    const showCompare = Number.isFinite(original) && original > salePrice;
    compare.hidden = !showCompare;
    if (showCompare) compare.textContent = money(original, currency);

    const saleDiscount = quote
      ? quote.saleDiscountCents
      : Math.max(0, (Number.isFinite(original) ? original : salePrice) - salePrice);
    saleLine.hidden = saleDiscount <= 0;
    saleValue.textContent = `−${money(saleDiscount, currency)}`;
    saleChip.hidden = !(quote ? quote.saleActive : product.saleActive);

    const couponDiscount = quote ? quote.couponDiscountCents : 0;
    couponLine.hidden = couponDiscount <= 0;
    couponLabel.textContent =
      quote && quote.coupon ? `${quote.coupon.code} · ${quote.coupon.label}` : 'Coupon';
    couponValue.textContent = `−${money(couponDiscount, currency)}`;

    const balanceApplied = quote ? quote.balanceAppliedCents : 0;
    balanceLine.hidden = balanceApplied <= 0;
    balanceValue.textContent = `−${money(balanceApplied, currency)}`;

    const totalCents = quote ? quote.totalCents : Number(product.priceCents);
    total.textContent = money(totalCents, currency);
    total.classList.toggle('holiday-total', saleDiscount > 0 || couponDiscount > 0 || balanceApplied > 0);
    paintBalanceNote();
    paintPaymentMode();
  }

  const methodMeta = {
    cashapp: ['Cash App', 'Send to'],
    paypal: ['PayPal', 'Pay with your PayPal account'],
    crypto: ['Crypto', 'BTC / ETH / USDT · live amount on the payment page'],
  };

  function renderManualMethods() {
    const box = document.getElementById('manual-methods');
    const methods = manual?.methods || [];
    if (!methods.length) {
      box.hidden = true;
      showError('No manual payment methods are configured yet. Contact support.');
      payBlocked = true;
      return;
    }
    box.innerHTML = methods
      .map((method, index) => {
        const [label, hint] = methodMeta[method] || [method, ''];
        const detail =
          method === 'cashapp' && manual.cashapp ? `${hint} ${manual.cashapp}` : hint;
        return `<label class="pay-method">
            <input type="radio" name="pay-method" value="${method}" ${index === 0 ? 'checked' : ''}>
            <span class="pay-method-copy"><b>${label}</b><small>${detail}</small></span>
          </label>`;
      })
      .join('');
    box.hidden = false;
  }

  function render(products, site, holiday) {
    catalog = products;
    payments = site.payments || 'disabled';
    manual = site.manual || null;

    if (site.supportEmail) {
      document.querySelectorAll('[data-support-email]').forEach((el) => {
        el.textContent = site.supportEmail;
        el.href = `mailto:${site.supportEmail}`;
      });
    }

    if (holiday?.user?.balance) {
      balance = holiday.user.balance;
    }
    paintsBalance();
    autoApplyBalance();

    const demoBanner = document.getElementById('demo-banner');
    if (payments === 'demo') {
      demoBanner.hidden = false;
      paymentModeDefault = 'Demo';
    } else if (payments === 'disabled') {
      showError('Payments are not configured yet. Contact support and we will finish the order manually.');
      payBlocked = true;
      paymentModeDefault = 'Offline';
    } else if (payments === 'manual') {
      document.getElementById('manual-banner').hidden = false;
      document.getElementById('card-data-line').hidden = true;
      paymentModeDefault = 'Manual';
      paymentNoteDefault = 'Pay externally · key issued after confirmation';
      renderManualMethods();
    } else {
      paymentModeDefault = 'Stripe';
    }

    if (params.get('canceled') === '1') document.getElementById('cancel-banner').hidden = false;

    paintPlatform();
    paintProduct();
    updatePay();
  }

  couponApply.addEventListener('click', () => {
    couponError = '';
    const code = couponInput.value.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 32);
    appliedCoupon = code;
    couponInput.value = code;
    if (!code) setCouponNote('', false);
    refreshQuote();
  });

  couponInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      couponApply.click();
    }
  });

  useBalanceInput.addEventListener('change', () => {
    balanceTouched = true;
    paintBalanceNote();
    refreshQuote();
  });

  async function boot() {
    const me = await window.KET.guard();
    if (!me) return;

    const user = me.user;
    document.getElementById('buyer-avatar').textContent = window.KET.initials(user.displayName || user.email);
    document.querySelectorAll('[data-user-name]').forEach((el) => (el.textContent = user.displayName || 'Account holder'));
    document.querySelectorAll('[data-user-email]').forEach((el) => (el.textContent = user.email));

    try {
      const [productData, site, holiday] = await Promise.all([
        window.KET.api('/api/products'),
        window.KET.api('/api/site'),
        window.KET.api('/api/holiday').catch(() => null),
      ]);
      render(productData.products, site, holiday);
    } catch (err) {
      showError(err.message || 'Could not load checkout.');
      payBlocked = true;
      updatePay();
    }
  }

  payBtn.addEventListener('click', async () => {
    if (!product) return;
    if (!game) {
      showError('Choose a game first — the key is minted for it and will not work on the other.');
      return;
    }
    clearError();
    const method =
      payments === 'manual' ? document.querySelector('input[name="pay-method"]:checked')?.value : null;
    if (payments === 'manual' && !method) {
      showError('Choose a payment method first.');
      return;
    }
    payBtn.disabled = true;
    payBtn.classList.add('is-loading');
    const original = payLabel.textContent;
    const free = Boolean(quote && quote.totalCents === 0);
    payLabel.textContent = free
      ? 'Issuing license…'
      : payments === 'demo'
        ? 'Issuing license…'
        : payments === 'manual'
          ? 'Creating order…'
          : 'Opening Stripe…';

    const body = { productId: product.id, method, game };
    if (appliedCoupon) body.couponCode = appliedCoupon;
    if (useBalanceWanted()) body.useBalance = true;

    try {
      const result = await window.KET.api('/api/checkout', {
        method: 'POST',
        body,
      });
      if (result.mode === 'manual' && result.order?.number) {
        window.location.assign(`/checkout-success.html?order=${encodeURIComponent(result.order.number)}`);
        return;
      }
      if (!result.url) throw new Error('Checkout did not return a destination.');
      window.location.assign(result.url);
    } catch (err) {
      payBtn.classList.remove('is-loading');
      payLabel.textContent = original;
      // A stale quote usually means the coupon was used elsewhere or the
      // balance moved. Refresh so the next click sends current values.
      if (err.code === 'COUPON_INVALID' || err.code === 'BALANCE_CHANGED') {
        appliedCoupon = '';
        couponError = '';
        refreshQuote();
      }
      updatePay();
      showError(err.message || 'Could not start checkout. Try again.');
    }
  });

  document.getElementById('switch-account').addEventListener('click', () => {
    window.KET.logout();
  });

  paintPlatform();
  paintsBalance();
  updatePay();
  boot();
})();
