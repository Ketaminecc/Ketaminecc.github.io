'use strict';

(function () {
  const grid = document.getElementById('plan-grid');
  if (!grid) return;

  const game = String(document.body.dataset.game || grid.dataset.game || 'cs2').toLowerCase();
  const finePointer = window.matchMedia('(hover: hover) and (pointer: fine)');
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  function stockLine(product) {
    if (!Number.isFinite(product.stock)) return '';
    const live = product.stock > 0;
    return `<div class="license-stock ${live ? 'available' : 'empty'}">${
      live ? `${product.stock} in stock` : 'Made to order'
    }</div>`;
  }

  function planCard(product, index) {
    const featured = index === 1;
    const badge = product.badge || 'License';
    const compare = Number(product.compareAtPriceCents);
    const onSale =
      Boolean(product.saleActive) &&
      Number.isFinite(compare) &&
      compare > Number(product.priceCents);
    const salePercent = Number(product.salePercent) || 20;
    const features = (product.features || [])
      .map((feature) => `<li>${window.KET.escape(feature)}</li>`)
      .join('');

    return `
      <article class="license-card ${featured ? 'featured' : ''}">
        ${onSale ? `<span class="license-sale-ribbon">Holiday ${salePercent}% off</span>` : ''}
        <div class="license-top">
          <span class="license-badge">${window.KET.escape(badge)}</span>
          <span class="license-duration">${window.KET.escape(window.KET.durationLabel(product.durationDays))}</span>
        </div>
        <h3 class="license-name">${window.KET.escape(product.name)}</h3>
        <p class="license-tagline">${window.KET.escape(product.tagline || '')}</p>
        <div class="license-price">
          <span class="amount">${window.KET.money(product.priceCents, product.currency)}</span>
          <span class="currency">USD</span>
          ${onSale ? `<span class="license-compare">${window.KET.money(compare, product.currency)}</span><span class="license-off">-${salePercent}%</span>` : ''}
        </div>
        ${stockLine(product)}
        <ul class="license-features">${features}</ul>
        <div class="license-foot">
          <button class="btn ${featured ? 'btn-primary' : 'btn-ghost'} btn-block" type="button"
            data-buy="${window.KET.escape(product.slug)}">
            Purchase <span class="arrow" aria-hidden="true">→</span>
          </button>
          <span class="license-secure">Encrypted key · instant delivery</span>
        </div>
      </article>`;
  }

  // The plan is already chosen when the buyer hits Purchase: go straight to
  // checkout with that product and the game this page sells. The server
  // re-checks that the pair matches before it creates an order.
  document.addEventListener('click', (event) => {
    const buy = event.target.closest('[data-buy]');
    if (!buy) return;
    event.preventDefault();
    window.location.assign(
      `/checkout.html?product=${encodeURIComponent(buy.dataset.buy || '')}&game=${encodeURIComponent(game)}`
    );
  });

  function installPointerGlow() {
    grid.addEventListener('pointermove', (event) => {
      if (!finePointer.matches || reducedMotion.matches || event.pointerType === 'touch') return;
      const card = event.target instanceof Element ? event.target.closest('.license-card') : null;
      if (!card) return;
      const rect = card.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      card.style.setProperty('--mx', `${(((event.clientX - rect.left) / rect.width) * 100).toFixed(1)}%`);
      card.style.setProperty('--my', `${(((event.clientY - rect.top) / rect.height) * 100).toFixed(1)}%`);
    });
  }

  async function load() {
    installPointerGlow();
    const { products } = await window.KET.loadCatalog({ game });
    if (!products.length) {
      grid.innerHTML =
        '<div class="empty-state" style="grid-column:1/-1"><b>No plans live.</b>Check back soon.</div>';
      return;
    }
    grid.innerHTML = products.map((product, index) => planCard(product, index)).join('');
  }

  document.addEventListener('DOMContentLoaded', load);
})();
