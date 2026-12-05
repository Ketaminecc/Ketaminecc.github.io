'use strict';

(function () {
  const grid = document.getElementById('product-grid');

  // Catalog fallback so the storefront still renders when the API is unreachable.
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

  function durationLabel(days) {
    if (days === null || days === undefined) return 'LIFETIME';
    if (days % 365 === 0 && days >= 365) return `${days / 365} YEAR${days > 365 ? 'S' : ''}`;
    if (days % 30 === 0) return `${days / 30} MONTH${days > 30 ? 'S' : ''}`;
    return `${days} DAY${days === 1 ? '' : 'S'}`;
  }

  function card(product, index) {
    const featured = index === 1;
    const badge = product.badge || 'LICENSE';
    const features = (product.features || [])
      .map((feature) => `<li>${window.KET.escape(feature)}</li>`)
      .join('');
    const stock = typeof product.stock === 'number' ? product.stock : null;
    const stockLine =
      stock === null
        ? ''
        : `<div class="plan-stock ${stock > 0 ? 'available' : 'empty'}"><span class="stock-dot" aria-hidden="true"></span>${
            stock > 0 ? `${stock} in stock` : '0 in stock · made to order'
          }</div>`;
    return `
      <article class="product-card ${featured ? 'featured' : ''}">
        <div class="plan-top">
          <span class="plan-badge">${window.KET.escape(badge)}</span>
          <span class="plan-duration">${durationLabel(product.durationDays)}</span>
        </div>
        <h3 class="plan-name">${window.KET.escape(product.name)}</h3>
        <div class="plan-price">
          <span class="amount">${window.KET.money(product.priceCents, product.currency)}</span>
          <span class="currency">USD</span>
        </div>
        ${stockLine}
        <ul class="plan-features">${features}</ul>
        <button class="btn ${featured ? 'btn-primary' : 'btn-ghost'} btn-block" type="button"
          data-buy="${window.KET.escape(product.slug)}" data-buy-name="${window.KET.escape(product.name)}">
          Purchase <span class="arrow" aria-hidden="true">→</span>
        </button>
      </article>`;
  }

  // The live catalog once the API answers; the fallback above until then.
  let catalog = null;

  // Tilt follows the pointer exactly like the offsets game cards.
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const finePointer = window.matchMedia('(hover: hover) and (pointer: fine)');
  let tiltCard = null;

  function resetTilt(card) {
    if (!card) return;
    card.classList.remove('is-tilting');
    card.style.removeProperty('--rx');
    card.style.removeProperty('--ry');
    card.style.removeProperty('--mx');
    card.style.removeProperty('--my');
  }

  function handleTiltMove(event) {
    if (!finePointer.matches || reducedMotion.matches || event.pointerType === 'touch') return;

    const card = event.target instanceof Element ? event.target.closest('.product-card') : null;
    if (!card) {
      resetTilt(tiltCard);
      tiltCard = null;
      return;
    }

    if (card !== tiltCard) {
      resetTilt(tiltCard);
      tiltCard = card;
      card.classList.add('is-tilting');
    }

    const rect = card.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    const x = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
    card.style.setProperty('--rx', `${((0.5 - y) * 7).toFixed(2)}deg`);
    card.style.setProperty('--ry', `${((x - 0.5) * 9).toFixed(2)}deg`);
    card.style.setProperty('--mx', `${(x * 100).toFixed(1)}%`);
    card.style.setProperty('--my', `${(y * 100).toFixed(1)}%`);
  }

  const GAME_LABEL = { cs2: 'Counter-Strike 2' };

  // Each product card is a license plan, so the plan is already chosen when the
  // buyer hits Purchase: go straight to checkout with that product. CS2 is the
  // only game sold, so the game travels as a constant.
  function installGamePicker() {
    document.addEventListener('click', (event) => {
      const buy = event.target.closest('[data-buy]');
      if (!buy) return;
      event.preventDefault();
      const slug = buy.dataset.buy || '';
      window.location.assign(
        `/checkout.html?product=${encodeURIComponent(slug)}&game=cs2`
      );
    });
  }

  async function load() {
    if (!grid) return;
    const [productsResult, siteResult] = await Promise.allSettled([
      window.KET.api('/api/products'),
      window.KET.api('/api/site'),
    ]);
    const site = siteResult.status === 'fulfilled' && siteResult.value ? siteResult.value : {};
    let products;
    if (productsResult.status === 'fulfilled' && productsResult.value && Array.isArray(productsResult.value.products)) {
      products = productsResult.value.products;
    } else {
      console.warn(
        'Product API unavailable — showing the static catalog.',
        productsResult.status === 'rejected' ? productsResult.reason : productsResult.value
      );
      products = FALLBACK_PRODUCTS;
    }
    catalog = products;
    // Let the mascot chat answer from the same live catalog.
    window.KETAMINE_PRODUCTS = products;
    if (!products.length) {
      grid.innerHTML = '<div class="empty-state" style="grid-column:1/-1"><b>No products live.</b>Check back soon.</div>';
      return;
    }
    grid.innerHTML = products.map((product, index) => card(product, index)).join('');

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

  document.addEventListener('DOMContentLoaded', () => {
    const year = document.querySelector('[data-year]');
    if (year) year.textContent = String(new Date().getFullYear());

    if (grid) {
      grid.addEventListener('pointermove', handleTiltMove);
      grid.addEventListener('pointerleave', () => {
        resetTilt(tiltCard);
        tiltCard = null;
      });
    }

    installGamePicker();
    load();
  });
})();
