'use strict';

/* Shared shop catalog: one fallback, one loader, one place that fills the
   support links and price targets used by both the home and game pages. */
(function () {
  const KET = (window.KET = window.KET || {});

  const FALLBACK_PRODUCTS = [
    {
      id: 'prd_weekly',
      game: 'cs2',
      slug: 'weekly',
      name: 'Weekly License',
      tagline: 'Short cycle access, delivered instantly.',
      priceCents: 599,
      currency: 'usd',
      durationDays: 7,
      badge: 'STARTER',
      features: ['Full access to core features', 'Instant encrypted key delivery', 'Standard support channel'],
    },
    {
      id: 'prd_monthly',
      game: 'cs2',
      slug: 'monthly',
      name: 'Monthly License',
      tagline: 'The working plan for daily use.',
      priceCents: 1599,
      currency: 'usd',
      durationDays: 30,
      badge: 'MOST POPULAR',
      features: [
        'Full access to core features',
        'Instant encrypted key delivery',
        'Priority support channel',
        'Free minor updates',
      ],
    },
    {
      id: 'prd_lifetime',
      game: 'cs2',
      slug: 'lifetime',
      name: 'Lifetime License',
      tagline: 'One payment. Permanent access.',
      priceCents: 3000,
      currency: 'usd',
      durationDays: null,
      badge: 'BEST VALUE',
      features: [
        'Full access to core features',
        'All future updates included',
        '1-on-1 private developer line',
        'Direct help & priority fixes',
      ],
    },
    {
      id: 'prd_rust_weekly',
      game: 'rust',
      slug: 'rust-weekly',
      name: 'Rust Weekly License',
      tagline: 'Short cycle access to the Rust external.',
      priceCents: 599,
      currency: 'usd',
      durationDays: 7,
      badge: 'STARTER',
      features: ['Full access to the Rust external', 'Instant encrypted key delivery', 'Standard support channel'],
    },
    {
      id: 'prd_rust_monthly',
      game: 'rust',
      slug: 'rust-monthly',
      name: 'Rust Monthly License',
      tagline: 'The working plan for daily Rust use.',
      priceCents: 1599,
      currency: 'usd',
      durationDays: 30,
      badge: 'MOST POPULAR',
      features: [
        'Full access to the Rust external',
        'Instant encrypted key delivery',
        'Priority support channel',
        'Free minor updates',
      ],
    },
    {
      id: 'prd_rust_lifetime',
      game: 'rust',
      slug: 'rust-lifetime',
      name: 'Rust Lifetime License',
      tagline: 'One payment. Permanent Rust access.',
      priceCents: 3000,
      currency: 'usd',
      durationDays: null,
      badge: 'BEST VALUE',
      features: [
        'Full access to the Rust external',
        'All future updates included',
        '1-on-1 private developer line',
        'Direct help & priority fixes',
      ],
    },
  ];

  KET.fallbackProducts = FALLBACK_PRODUCTS;

  KET.durationLabel = function durationLabel(days) {
    if (days === null || days === undefined) return 'Lifetime';
    if (days % 365 === 0 && days >= 365) return `${days / 365} year${days > 365 ? 's' : ''}`;
    if (days % 30 === 0) return `${days / 30} month${days > 30 ? 's' : ''}`;
    return `${days} day${days === 1 ? '' : 's'}`;
  };

  function applySite(site) {
    if (!site || typeof site !== 'object') return;
    if (site.supportEmail) {
      document.querySelectorAll('[data-support-email]').forEach((el) => {
        el.textContent = site.supportEmail;
        el.href = `mailto:${site.supportEmail}`;
      });
    }
    if (site.discordInvite) {
      document.querySelectorAll('[data-discord-link]').forEach((el) => {
        el.href = site.discordInvite;
        el.target = '_blank';
        el.rel = 'noopener noreferrer';
      });
    }
  }

  function paintCompare(el, original, salePrice, currency) {
    if (!el || !Number.isFinite(original) || !Number.isFinite(salePrice) || original <= salePrice) return;
    const parent = el.parentElement;
    if (!parent) return;
    let compare = parent.querySelector('.library-compare');
    if (!compare) {
      compare = document.createElement('s');
      compare.className = 'library-compare';
      parent.appendChild(compare);
    }
    compare.textContent = KET.money(original, currency);
    parent.classList.add('on-sale');
  }

  function paintSummary(products) {
    const priced = products.filter((product) => Number.isFinite(product.priceCents));
    const min = priced.length ? Math.min(...priced.map((product) => product.priceCents)) : null;
    const currency = (priced[0] && priced[0].currency) || 'usd';
    const priceLabel = min === null ? '$5.99' : KET.money(min, currency);
    document.querySelectorAll('[data-from-price]').forEach((el) => {
      el.textContent = priceLabel;
    });

    // Library cards can ask for their own game's starting price, so a future
    // price change on one title does not leak onto the other card.
    document.querySelectorAll('[data-game-price]').forEach((el) => {
      const game = el.dataset.gamePrice;
      const gameProducts = products.filter((product) => (product.game || 'cs2') === game);
      const gamePriced = gameProducts.filter((product) => Number.isFinite(product.priceCents));
      const fallbackPriced = FALLBACK_PRODUCTS.filter(
        (product) => product.game === game && Number.isFinite(product.priceCents)
      );
      const pool = gamePriced.length ? gamePriced : fallbackPriced;
      if (!pool.length) return;
      const gameMin = Math.min(...pool.map((product) => product.priceCents));
      const gameCurrency = pool[0].currency || 'usd';
      el.textContent = KET.money(gameMin, gameCurrency);
      const originalMin = Math.min(
        ...pool.map((product) =>
          Number.isFinite(product.compareAtPriceCents) ? product.compareAtPriceCents : product.priceCents
        )
      );
      paintCompare(el, originalMin, gameMin, gameCurrency);
    });

    document.querySelectorAll('[data-plan-count]').forEach((el) => {
      el.textContent = String(products.length);
    });

    const stock = products.reduce(
      (total, product) => total + (Number.isFinite(product.stock) ? product.stock : 0),
      0
    );
    document.querySelectorAll('[data-stock-total]').forEach((el) => {
      el.textContent = stock > 0 ? `${stock} keys` : 'Live';
    });
  }

  KET.loadCatalog = async function loadCatalog(options = {}) {
    const wanted = String(options.game || '').trim().toLowerCase();
    const catalogPath = wanted ? `/api/products?game=${encodeURIComponent(wanted)}` : '/api/products';
    const [productsResult, siteResult] = await Promise.allSettled([
      KET.api(catalogPath),
      KET.api('/api/site'),
    ]);

    let products;
    if (
      productsResult.status === 'fulfilled' &&
      productsResult.value &&
      Array.isArray(productsResult.value.products)
    ) {
      products = productsResult.value.products;
      // A stale API that predates game scoping can ignore ?game= and return
      // every product. Filter here too so a page can never show another
      // game's plans.
      if (wanted) products = products.filter((product) => (product.game || 'cs2') === wanted);
    } else {
      console.warn(
        'Product API unavailable — showing the static catalog.',
        productsResult.status === 'rejected' ? productsResult.reason : productsResult.value
      );
      products = wanted
        ? FALLBACK_PRODUCTS.filter((product) => product.game === wanted)
        : FALLBACK_PRODUCTS;
    }

    const site = siteResult.status === 'fulfilled' && siteResult.value ? siteResult.value : {};
    applySite(site);
    paintSummary(products);

    window.KETAMINE_PRODUCTS = products;
    KET.products = products;
    KET.site = site;
    return { products, site };
  };

  document.querySelectorAll('[data-year]').forEach((el) => {
    el.textContent = String(new Date().getFullYear());
  });
})();
