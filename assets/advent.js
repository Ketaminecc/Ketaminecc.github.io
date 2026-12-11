'use strict';

(function () {
  const grid = document.getElementById('advent-grid');
  const resultEl = document.getElementById('advent-result');
  const errorEl = document.getElementById('advent-error');
  const walletBalance = document.getElementById('wallet-balance');
  const walletPending = document.getElementById('wallet-pending');
  const adventStatus = document.getElementById('advent-status');
  const claimToday = document.getElementById('claim-today');
  const progressEl = document.getElementById('advent-progress');
  const hintEl = document.getElementById('advent-hint');
  const nextEl = document.getElementById('advent-next');
  const claimsPanel = document.getElementById('claims-panel');
  const claimsList = document.getElementById('claims-list');

  const money = (cents) => window.KET.money(cents);
  const esc = (value) => window.KET.escape(value);

  const ICONS = {
    cash: '💵',
    balance: '💳',
    coupon: '🎟️',
    license_time: '⏳',
    license: '🔑',
    coal: '🪨',
  };

  const CASH_METHODS = [
    ['cashapp', 'Cash App'],
    ['paypal', 'PayPal'],
    ['crypto', 'Crypto'],
    ['other', 'Other'],
  ];

  const CASH_STATUS = {
    pending: 'Payout not requested',
    requested: 'Payout requested',
    paid: 'Paid',
    rejected: 'Rejected',
    credited: 'Converted to store credit',
  };

  let state = { sale: null, advent: null };
  let claiming = false;
  let revealClaim = null;
  let errorTimer = 0;

  function dayLabel(day) {
    return `Dec ${day}`;
  }

  function when(ms) {
    if (!ms) return '—';
    return new Date(ms).toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  }

  function showError(message) {
    errorEl.textContent = message || 'Something went wrong.';
    errorEl.classList.add('show');
    window.clearTimeout(errorTimer);
    errorTimer = window.setTimeout(() => errorEl.classList.remove('show'), 6500);
  }

  function clearError() {
    errorEl.classList.remove('show');
    window.clearTimeout(errorTimer);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      window.KET.toast('Copied to clipboard.', 'ok');
    } catch {
      window.KET.toast('Copy failed — select the code manually.', 'error');
    }
  }

  function nextOpenDoor() {
    if (!state.advent) return null;
    const days = state.advent.days || [];
    // Claim the oldest unopened door first so catch-up runs in calendar order.
    return days.find((entry) => entry.state === 'open') || null;
  }

  function doorHtml(entry) {
    const claim = entry.claim;
    const label = dayLabel(entry.day);
    if (claim) {
      return `<button class="advent-door is-claimed" type="button" data-claim-day="${claim.day}"
          aria-label="${esc(label)} prize: ${esc(claim.prizeLabel)}">
          <span class="advent-door-day">${esc(label)}</span>
          <span class="advent-door-icon">${ICONS[claim.prizeType] || '🎁'}</span>
          <span class="advent-door-prize">${esc(claim.prizeLabel)}</span>
        </button>`;
    }
    if (entry.state === 'open') {
      return `<button class="advent-door is-open" type="button" data-day="${entry.day}"
          aria-label="Open ${esc(label)}">
          <span class="advent-door-day">${esc(label)}</span>
          <span class="advent-door-icon">🎁</span>
          <span class="advent-door-prize">Tap to open</span>
        </button>`;
    }
    const missed = entry.state === 'missed';
    return `<button class="advent-door ${missed ? 'is-missed' : 'is-locked'}" type="button" disabled
        aria-label="${esc(label)} ${missed ? 'missed' : 'locked'}">
        <span class="advent-door-day">${esc(label)}</span>
        <span class="advent-door-icon">${missed ? '🕯️' : '🔒'}</span>
        <span class="advent-door-prize">${missed ? 'Missed' : 'Locked'}</span>
      </button>`;
  }

  function claimStatusPill(claim) {
    if (claim.status === 'pending_cash') {
      const status = claim.cash?.status || 'pending';
      if (status === 'paid') return '<span class="pill ice">Paid</span>';
      if (status === 'rejected') return '<span class="pill ice">Rejected</span>';
      if (status === 'credited') return '<span class="pill ok">Store credit</span>';
      if (status === 'requested') return '<span class="pill ice">Cash requested</span>';
      return '<span class="pill sale">Cash pending</span>';
    }
    if (claim.coupon && !claim.coupon.available) {
      return claim.coupon.expired
        ? '<span class="pill bad">Coupon expired</span>'
        : '<span class="pill ice">Coupon used</span>';
    }
    return '<span class="pill ice">Delivered</span>';
  }

  function claimsHtml() {
    const claims = (state.advent?.days || [])
      .filter((entry) => entry.claim)
      .slice()
      .reverse();
    if (!claims.length) {
      return '<div class="advent-empty">No prizes yet. Open your first door above.</div>';
    }
    return claims
      .map(({ claim }) => {
        const cashButton =
          claim.cash && claim.cash.status === 'pending'
            ? `<button class="btn btn-subtle btn-small" type="button" data-cash-claim="${claim.day}">Add payout details</button>`
            : '';
        const creditButton =
          claim.cash && ['pending', 'requested'].includes(claim.cash.status)
            ? `<button class="btn btn-subtle btn-small" type="button" data-cash-credit="${esc(
                claim.cash.id
              )}">Convert to credit</button>`
            : '';
        return `<div class="advent-claim-row">
            <div>
              <b>Day ${claim.day} · ${esc(dayLabel(claim.day))}</b>
              <div>${esc(claim.prizeLabel)}</div>
            </div>
            <div style="display:flex;align-items:center;gap:.5rem;flex-wrap:wrap">
              ${cashButton}
              ${creditButton}
              ${claimStatusPill(claim)}
            </div>
          </div>`;
      })
      .join('');
  }

  function render() {
    const info = state.advent;
    if (!info) return;

    const balance = info.balance || { balanceCents: 0, pendingCents: 0, availableCents: 0 };
    walletBalance.textContent = money(balance.availableCents);
    walletPending.textContent =
      balance.pendingCents > 0
        ? `${money(balance.balanceCents)} posted · ${money(balance.pendingCents)} on hold`
        : `${money(balance.balanceCents)} posted`;

    const openDoor = nextOpenDoor();
    const openCount =
      typeof info.openCount === 'number'
        ? info.openCount
        : (info.days || []).filter((entry) => entry.state === 'open').length;
    const canClaim = info.active && openCount > 0;
    const allClaimed = (info.claimedCount || 0) >= info.lastDay;
    claimToday.disabled = claiming || !canClaim || !openDoor;
    claimToday.textContent = claiming
      ? 'Opening…'
      : canClaim && openDoor
        ? `Open day ${openDoor.day}`
        : info.active
          ? allClaimed
            ? 'All 25 opened'
            : 'All caught up'
          : info.ended
            ? 'Calendar closed'
            : 'Opens Dec 1';

    if (info.active) {
      adventStatus.textContent =
        openCount > 0
          ? `${openCount} door${openCount === 1 ? '' : 's'} ready to claim.`
          : allClaimed
            ? 'All 25 doors claimed. Merry Christmas!'
            : `All caught up. Next door ${when(info.nextClaimAt)}.`;
    } else {
      adventStatus.textContent = info.ended ? 'The calendar is closed.' : 'The calendar opens Dec 1.';
    }
    adventStatus.textContent = claiming ? 'Opening a door…' : adventStatus.textContent;

    progressEl.textContent = `${info.claimedCount} / ${info.lastDay} opened`;

    hintEl.textContent = info.active
      ? openCount > 0
        ? `${openCount} door${openCount === 1 ? '' : 's'} open — claim every missed day, no daily limit.`
        : allClaimed
          ? 'All 25 doors claimed. Merry Christmas!'
          : 'All open doors claimed. The next door unlocks at midnight UTC.'
      : info.ended
        ? 'The calendar has closed for this year.'
        : 'Doors open Dec 1.';

    nextEl.textContent = info.active
      ? openCount > 0
        ? `${openCount} ready now`
        : allClaimed
          ? 'All doors opened'
          : info.nextClaimAt
            ? `Next door ${when(info.nextClaimAt)}`
            : 'All doors opened'
      : info.ended
        ? 'Closed'
        : 'Opens Dec 1';

    grid.innerHTML = (info.days || []).map(doorHtml).join('');

    const hasClaims = (info.days || []).some((entry) => entry.claim);
    claimsPanel.hidden = !hasClaims;
    if (hasClaims) claimsList.innerHTML = claimsHtml();
  }

  function prizeMessage(claim) {
    if (claim.prizeType === 'cash') {
      if (claim.cash?.status === 'credited') {
        return 'Converted to store credit. The full amount is ready to spend in the store.';
      }
      return 'Submit payout details, or convert the full amount to store credit instantly.';
    }
    if (claim.prizeType === 'coupon') {
      if (claim.coupon?.expired) return 'This coupon expired. Coupons last 7 days after they are claimed.';
      if (claim.coupon?.used) return 'This coupon has already been used.';
      if (claim.coupon?.expiresAt) {
        return `Use this coupon at checkout before ${when(claim.coupon.expiresAt)}. Coupons last 7 days.`;
      }
      return 'Use this coupon at checkout within 7 days.';
    }
    if (claim.detail && claim.detail.message) return claim.detail.message;
    if (claim.prizeType === 'license') return 'Your new key is ready in the dashboard.';
    if (claim.prizeType === 'license_time') return 'Extra time was added to your active licenses.';
    if (claim.prizeType === 'balance') return 'Added to your store balance. Use it on any order.';
    return 'Better luck on the next door.';
  }

  function cashHtml(claim) {
    const cash = claim.cash;
    if (!cash) return '';
    if (cash.status === 'pending') {
      const options = CASH_METHODS.map(([value, label]) => `<option value="${value}">${label}</option>`).join('');
      return `<form class="cash-form" data-cash-form="${esc(cash.id)}">
          <p class="form-note">
            ${money(cash.amountCents)} cash. Choose where the owner should send it, or convert it
            to store credit instantly.
          </p>
          <div class="field-row">
            <div class="field">
              <label for="cash-method">Method</label>
              <select class="input" id="cash-method" name="method" required>${options}</select>
            </div>
            <div class="field">
              <label for="cash-handle">Payout handle</label>
              <input class="input" id="cash-handle" name="handle" maxlength="200" required
                placeholder="Cash App $tag, PayPal email, or wallet address">
            </div>
          </div>
          <div class="prize-actions">
            <button class="btn btn-primary" type="submit">Send payout details</button>
            <button class="btn btn-subtle" type="button" data-cash-credit="${esc(
              cash.id
            )}">Convert to store credit</button>
          </div>
        </form>`;
    }
    const method = cash.method ? ` via ${esc(cash.method)}` : '';
    if (cash.status === 'requested') {
      return `<p class="form-note">Payout requested${method}${
        cash.handle ? ` · ${esc(cash.handle)}` : ''
      }. The owner sends it manually, or you can still switch it to store credit.</p>
      <div class="prize-actions">
        <button class="btn btn-subtle btn-small" type="button" data-cash-credit="${esc(
          cash.id
        )}">Convert to store credit</button>
      </div>`;
    }
    if (cash.status === 'credited') {
      return `<p class="form-note">Converted to store credit — ${money(
        cash.amountCents
      )} was added to your balance. <a class="link" href="/game.html">Spend it in the store →</a></p>`;
    }
    if (cash.status === 'paid') {
      return `<p class="form-note">Paid${method}${cash.paidRef ? ` · reference ${esc(cash.paidRef)}` : ''}.</p>`;
    }
    if (cash.status === 'rejected') {
      return `<p class="form-note">This cash prize was rejected${
        cash.paidRef ? `: ${esc(cash.paidRef)}` : ''
      }. Contact support if that looks wrong.</p>`;
    }
    return `<p class="form-note">${esc(CASH_STATUS[cash.status] || cash.status)}</p>`;
  }

  function prizeExtra(claim) {
    let extra = '';
    if (claim.coupon) {
      if (claim.coupon.available) {
        extra += `<div style="margin-top:.5rem"><span class="prize-code">${esc(claim.coupon.code)}</span>
          <button class="btn btn-subtle btn-small" type="button" data-copy="${esc(claim.coupon.code)}">Copy</button></div>
          <p class="form-note">Expires ${when(claim.coupon.expiresAt)} · one-time coupon.</p>`;
      } else {
        extra += `<p class="form-note">This coupon is ${
          claim.coupon.expired ? 'expired' : 'already used'
        } and can no longer be applied at checkout.</p>`;
      }
    }
    if (claim.license) {
      const key = claim.key || claim.license.preview;
      extra += `<div style="margin-top:.5rem"><span class="prize-code">${esc(key)}</span>
          ${claim.key ? `<button class="btn btn-subtle btn-small" type="button" data-copy="${esc(claim.key)}">Copy</button>` : ''}
          <a class="link" href="/dashboard.html" style="margin-left:.5rem">Open dashboard →</a></div>`;
    }
    if (claim.prizeType === 'license_time' && claim.detail && Array.isArray(claim.detail.licenseIds)) {
      extra += `<p class="form-note">Added +${Number(claim.detail.days) || 0} day(s) to ${
        claim.detail.licenseIds.length
      } active license(s).</p>`;
    }
    if (claim.cash) extra += cashHtml(claim);
    if (claim.prizeType === 'balance') {
      extra += `<div style="margin-top:.4rem"><a class="link" href="/game.html">Spend it in the store →</a></div>`;
    }
    return extra;
  }

  function showReveal(claim, keepScroll = false) {
    revealClaim = claim;
    resultEl.hidden = false;
    resultEl.innerHTML = `<div class="prize-reveal">
        <div class="prize-icon">${ICONS[claim.prizeType] || '🎁'}</div>
        <div>
          <span class="pill sale">Day ${claim.day} · ${esc(dayLabel(claim.day))}</span>
          <h2>${esc(claim.prizeLabel)}</h2>
          <p>${esc(prizeMessage(claim))}</p>
          ${prizeExtra(claim)}
          <div class="prize-actions">
            <button class="btn btn-subtle btn-small" type="button" data-close-reveal>Close</button>
          </div>
        </div>
      </div>`;
    if (!keepScroll) resultEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  async function claimPrize(day) {
    if (claiming) return;
    clearError();
    claiming = true;
    render();
    try {
      const result = await window.KET.api('/api/holiday/advent/claim', {
        method: 'POST',
        body: { day },
      });
      state.advent = result.advent;
      if (result.balance) state.advent.balance = result.balance;
      showReveal(result.claim);
      render();
      window.KET.toast(`Day ${day} opened: ${result.claim.prizeLabel}`, 'ok');
    } catch (err) {
      if (err.status === 401) {
        window.location.href = '/login.html';
        return;
      }
      showError(err.message || 'Could not open that door.');
      try {
        const fresh = await window.KET.api('/api/holiday/advent');
        state.advent = fresh.advent;
      } catch {
        /* keep the last known calendar */
      }
    } finally {
      claiming = false;
      render();
    }
  }

  function findClaim(day) {
    return (state.advent?.days || []).find((entry) => entry.day === Number(day))?.claim || null;
  }

  function findCash(cashId) {
    for (const entry of state.advent?.days || []) {
      if (entry.claim?.cash?.id === cashId) return entry.claim.cash;
    }
    return null;
  }

  function applyCashUpdate(cashId, prize) {
    for (const entry of state.advent?.days || []) {
      if (entry.claim?.cash?.id === cashId) entry.claim.cash = prize;
    }
  }

  async function convertCashToCredit(cashId) {
    const cash = findCash(cashId);
    const amount = cash ? money(cash.amountCents) : 'this prize';
    if (!window.confirm(`Convert ${amount} to store credit? This cancels the cash payout.`)) return;

    clearError();
    try {
      const result = await window.KET.api(
        `/api/holiday/cash/${encodeURIComponent(cashId)}/credit`,
        { method: 'POST', body: {} }
      );
      if (result.balance) state.advent.balance = result.balance;
      applyCashUpdate(cashId, result.prize);
      if (revealClaim && revealClaim.cash?.id === cashId) {
        revealClaim.cash = result.prize;
        showReveal(revealClaim, true);
      }
      render();
      window.KET.toast(
        result.already
          ? 'That prize is already store credit.'
          : `${amount} added to your store credit.`,
        'ok'
      );
    } catch (err) {
      showError(err.message || 'Could not convert that prize to store credit.');
    }
  }

  document.addEventListener('click', (event) => {
    const copyButton = event.target.closest('[data-copy]');
    if (copyButton) {
      copyText(copyButton.dataset.copy || '');
      return;
    }

    const door = event.target.closest('[data-day]');
    if (door) {
      claimPrize(Number(door.dataset.day));
      return;
    }

    const claimedDoor = event.target.closest('[data-claim-day]');
    if (claimedDoor) {
      const claim = findClaim(claimedDoor.dataset.claimDay);
      if (claim) showReveal(claim);
      return;
    }

    const cashButton = event.target.closest('[data-cash-claim]');
    if (cashButton) {
      const claim = findClaim(cashButton.dataset.cashClaim);
      if (claim) showReveal(claim);
      return;
    }

    const creditButton = event.target.closest('[data-cash-credit]');
    if (creditButton) {
      convertCashToCredit(creditButton.dataset.cashCredit);
      return;
    }

    const close = event.target.closest('[data-close-reveal]');
    if (close) {
      resultEl.hidden = true;
      revealClaim = null;
    }
  });

  document.addEventListener('submit', async (event) => {
    const form = event.target.closest('[data-cash-form]');
    if (!form) return;
    event.preventDefault();
    clearError();

    const cashId = form.dataset.cashForm;
    const method = form.querySelector('select[name="method"]')?.value;
    const handle = form.querySelector('input[name="handle"]')?.value.trim();
    if (!handle || handle.length < 2) {
      showError('Enter the payout address or handle.');
      return;
    }

    const button = form.querySelector('button[type="submit"]');
    if (button) {
      button.disabled = true;
      button.textContent = 'Sending…';
    }

    try {
      const result = await window.KET.api(`/api/holiday/cash/${encodeURIComponent(cashId)}`, {
        method: 'POST',
        body: { method, handle },
      });
      applyCashUpdate(cashId, result.prize);
      if (revealClaim && revealClaim.cash?.id === cashId) {
        revealClaim.cash = result.prize;
        showReveal(revealClaim, true);
      }
      render();
      window.KET.toast('Payout details sent. The owner will send it manually.', 'ok');
    } catch (err) {
      showError(err.message || 'Could not send payout details.');
      if (button) {
        button.disabled = false;
        button.textContent = 'Send payout details';
      }
    }
  });

  claimToday.addEventListener('click', () => {
    const door = nextOpenDoor();
    if (door) claimPrize(door.day);
  });

  async function boot() {
    const me = await window.KET.guard();
    if (!me) return;
    try {
      const data = await window.KET.api('/api/holiday/advent');
      state.sale = data.sale;
      state.advent = data.advent;
      render();
    } catch (err) {
      showError(err.message || 'Could not load the advent calendar.');
      grid.innerHTML = '<div class="advent-empty">Calendar unavailable right now.</div>';
    }
  }

  boot();
})();
