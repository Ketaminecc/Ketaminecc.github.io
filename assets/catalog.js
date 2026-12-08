'use strict';

/* Shared shop catalog: one fallback, one loader, one place that fills the
   support links and price targets used by both the home and game pages. */
(function () {
  const KET = (window.KET = window.KET || {});

  const FALLBACK_PRODUCTS = [
    {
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

  function paintSummary(products) {
    const priced = products.filter((product) => Number.isFinite(product.priceCents));
    const min = priced.length ? Math.min(...priced.map((product) => product.priceCents)) : null;
    const currency = (priced[0] && priced[0].currency) || 'usd';
    const priceLabel = min === null ? '$5.99' : KET.money(min, currency);
    document.querySelectorAll('[data-from-price]').forEach((el) => {
      el.textContent = priceLabel;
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

  KET.loadCatalog = async function loadCatalog() {
    const [productsResult, siteResult] = await Promise.allSettled([
      KET.api('/api/products'),
      KET.api('/api/site'),
    ]);

    let products;
    if (
      productsResult.status === 'fulfilled' &&
      productsResult.value &&
      Array.isArray(productsResult.value.products)
    ) {
      products = productsResult.value.products;
    } else {
      console.warn(
        'Product API unavailable — showing the static catalog.',
        productsResult.status === 'rejected' ? productsResult.reason : productsResult.value
      );
      products = FALLBACK_PRODUCTS;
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
