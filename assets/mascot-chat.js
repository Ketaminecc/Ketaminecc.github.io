/*
 * Ketamine.cc storefront
 * Keta, the mascot chatbot. Answers product, key, support, and offset
 * questions entirely in the browser.
 */

(function () {
  "use strict";

  const STORAGE_KEY = "ketamine.mascots";
  const OFFSETS = "/Offsets/";
  const CS2_OFFSETS = "/Offsets/game.html?game=cs2";
  const ASSET = "/assets/mascots/mascot-stand.webp";

  const FALLBACK_PRODUCTS = [
    {
      slug: "weekly",
      name: "Weekly License",
      tagline: "Short cycle access, delivered instantly.",
      priceCents: 599,
      durationDays: 7
    },
    {
      slug: "monthly",
      name: "Monthly License",
      tagline: "The working plan for daily use.",
      priceCents: 1599,
      durationDays: 30
    },
    {
      slug: "lifetime",
      name: "Lifetime License",
      tagline: "One payment. Permanent access.",
      priceCents: 3000,
      durationDays: null
    }
  ];

  const OFFSET_GAMES = [
    { slug: "cs2", name: "CS2", aliases: ["cs2", "cs go", "csgo", "counter strike", "counterstrike"] },
    { slug: "rust", name: "Rust", aliases: ["rust"] },
    { slug: "fortnite", name: "Fortnite", aliases: ["fortnite", "fort", "fn"] },
    { slug: "valorant", name: "Valorant", aliases: ["valorant", "val"] },
    { slug: "apex", name: "Apex Legends", aliases: ["apex", "apex legends"] },
    { slug: "deadlock", name: "Deadlock", aliases: ["deadlock"] },
    { slug: "fivem", name: "FiveM", aliases: ["fivem", "five m", "gta", "gta v"] },
    { slug: "roblox", name: "Roblox", aliases: ["roblox", "rbx"] },
    { slug: "overwatch2", name: "Overwatch 2", aliases: ["overwatch", "overwatch 2", "ow2"] },
    { slug: "robrun", name: "Rob Run", aliases: ["rob run", "robrun"] },
    { slug: "dayz", name: "DayZ", aliases: ["dayz", "day z"] }
  ];

  const FILLERS = new Set([
    "a", "an", "the", "for", "in", "on", "of", "at", "to", "is", "are", "was",
    "where", "wheres", "what", "whats", "which", "who", "how", "do", "does",
    "can", "could", "please", "show", "me", "tell", "find", "locate", "lookup",
    "offset", "offsets", "value", "address", "current", "s", "its", "it",
    "you", "your", "sell", "selling", "have", "offer", "provide", "support"
  ]);

  const $ = (selector, root) => (root || document).querySelector(selector);

  function escapeHTML(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function normalize(value) {
    return String(value || "")
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/['\u2019]/g, " ")
      .replace(/[^a-z0-9]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function money(cents) {
    const value = Number(cents);
    return Number.isFinite(value) ? `$${(value / 100).toFixed(2)}` : "";
  }

  function duration(days) {
    if (days === null || days === undefined || days === "") return "lifetime";
    const value = Number(days);
    if (!Number.isFinite(value)) return "lifetime";
    if (value % 30 === 0) return `${value / 30} month${value > 30 ? "s" : ""}`;
    return `${value} day${value === 1 ? "" : "s"}`;
  }

  function productList() {
    if (Array.isArray(window.KETAMINE_PRODUCTS) && window.KETAMINE_PRODUCTS.length) {
      return window.KETAMINE_PRODUCTS;
    }
    return FALLBACK_PRODUCTS;
  }

  function findProduct(text) {
    const haystack = ` ${normalize(text)} `;
    const products = productList();
    for (const product of products) {
      const terms = [product.slug, product.name].map(normalize).filter((value) => value.length > 1);
      for (const term of terms) {
        if (haystack.includes(` ${term} `)) return product;
      }
      if (/\bmonthly\b/i.test(text) && /month/i.test(product.name)) return product;
      if (/\bweekly\b/i.test(text) && /week/i.test(product.name)) return product;
      if (/\blifetime\b/i.test(text) && /life/i.test(product.name)) return product;
    }
    return null;
  }

  function offsetGame(text) {
    const haystack = ` ${normalize(text)} `;
    let best = null;
    for (const game of OFFSET_GAMES) {
      for (const alias of game.aliases) {
        const value = normalize(alias);
        if (!value || !haystack.includes(` ${value} `)) continue;
        if (!best || value.length > best.alias.length) best = { game, alias: value };
      }
    }
    return best;
  }

  function offsetTerm(text, match) {
    const aliasTokens = new Set(match ? match.alias.split(" ") : []);
    return normalize(text)
      .split(" ")
      .filter((token) => token && !FILLERS.has(token) && !aliasTokens.has(token))
      .join(" ");
  }

  function offsetHref(slug, term) {
    const path = slug === "cs2" ? CS2_OFFSETS : `${OFFSETS}game.html?game=${encodeURIComponent(slug)}`;
    return term ? `${path}${path.includes("?") ? "&" : "?"}q=${encodeURIComponent(term)}` : path;
  }

  function productBullets() {
    return productList()
      .map((product) => {
        const name = escapeHTML(product.name || "License");
        const price = money(product.priceCents);
        return `<li><strong>${name}</strong>${price ? ` - ${escapeHTML(price)}` : ""}<span>${escapeHTML(duration(product.durationDays))}</span></li>`;
      })
      .join("");
  }

  function productsAnswer() {
    return `<p>Ketamine.cc sells <strong>encrypted CS2 licenses</strong> with instant delivery:</p>
      <ul class="mascot-products">${productBullets()}</ul>
      <p class="mascot-hint">Every plan unlocks the full feature set and instant key delivery.</p>
      <div class="mascot-actions">
        <a class="mascot-button mascot-button--primary" href="/game.html#plans">See all plans</a>
        <a class="mascot-button" href="${OFFSETS}">Browse free offsets</a>
      </div>`;
  }

  function productAnswer(product) {
    const name = escapeHTML(product.name || "License");
    const price = money(product.priceCents);
    const features = Array.isArray(product.features)
      ? product.features
          .map((feature) => `<li>${escapeHTML(feature)}</li>`)
          .join("")
      : "";
    const slug = escapeHTML(product.slug || "");
    return `<p><strong>${name}</strong>${price ? ` is <strong>${escapeHTML(price)}</strong>` : ""} for ${escapeHTML(duration(product.durationDays))}.</p>
      ${product.tagline ? `<p class="mascot-hint">${escapeHTML(product.tagline)}</p>` : ""}
      ${features ? `<ul class="mascot-list">${features}</ul>` : ""}
      <div class="mascot-actions">
        <a class="mascot-button mascot-button--primary" href="/checkout.html?product=${encodeURIComponent(slug)}&amp;game=cs2">Buy ${name}</a>
      </div>`;
  }

  function supportHref() {
    return document.getElementById("questions") ? "#questions" : "/game.html#questions";
  }

  function keyAnswer() {
    return `<p>Your key appears right after checkout and is saved to your dashboard.</p>
      <div class="mascot-actions">
        <a class="mascot-button mascot-button--primary" href="/dashboard.html">Open dashboard</a>
        <a class="mascot-button" href="${supportHref()}">Support</a>
      </div>`;
  }

  function refundAnswer() {
    return `<p>Licensing errors are refunded. Refunded keys are revoked, so they stop working immediately.</p>
      <p class="mascot-hint">Need help with an order? <a class="mascot-link" href="${supportHref()}">Contact support</a>.</p>`;
  }

  function supportAnswer() {
    const support = supportHref();
    const discord = $("[data-discord-link]");
    const discordHref = discord && discord.getAttribute("href") && discord.getAttribute("href") !== "#"
      ? discord.getAttribute("href")
      : support;
    return `<p>Support is on the Questions section, by email, or on Discord.</p>
      <div class="mascot-actions">
        <a class="mascot-button mascot-button--primary" href="${support}">Support &amp; Discord</a>
        <a class="mascot-button" href="mailto:support@ketaminecc.site">Email support</a>
        ${discordHref !== support ? `<a class="mascot-button" href="${escapeHTML(discordHref)}" target="_blank" rel="noopener noreferrer">Join Discord</a>` : ""}
      </div>`;
  }

  function offsetsAnswer(game, term) {
    if (game) {
      const href = offsetHref(game.slug, term);
      const note = game.slug === "cs2"
        ? "CS2 is the game sold in the shop, and its offsets are free too."
        : "The shop itself only sells CS2 licenses.";
      return `<p>The free offset index has <strong>${escapeHTML(game.name)}</strong> dumps${term ? ` matching <strong>${escapeHTML(term)}</strong>` : ""}.</p>
        <p class="mascot-hint">${note}</p>
        <div class="mascot-actions">
          <a class="mascot-button mascot-button--primary" href="${escapeHTML(href)}">Open ${escapeHTML(game.name)} offsets</a>
          ${game.slug === "cs2" ? `<a class="mascot-button" href="/game.html#plans">See CS2 licenses</a>` : ""}
        </div>`;
    }

    return `<p>The <strong>offsets index</strong> is free and covers CS2, Rust, Fortnite, Valorant, Apex, Deadlock, FiveM, Roblox, Overwatch 2, DayZ, and more.</p>
      <p class="mascot-hint">Search builds and download .h, .cpp, .json, .txt, or .csv.</p>
      <div class="mascot-actions">
        <a class="mascot-button mascot-button--primary" href="${OFFSETS}">Open offsets</a>
        <a class="mascot-button" href="${CS2_OFFSETS}">CS2 offsets</a>
      </div>`;
  }

  function fallbackAnswer() {
    return `<p>I didn't quite catch that. I can help with:</p>
      <ul class="mascot-list">
        <li>Products, plans, and prices</li>
        <li>Keys, refunds, and support</li>
        <li>The free game offsets index</li>
      </ul>`;
  }

  async function answer(text) {
    const trimmed = text.trim();
    if (!trimmed) return fallbackAnswer();

    const product = findProduct(trimmed);
    const game = offsetGame(trimmed);
    const term = game ? offsetTerm(trimmed, game) : "";

    if (/\b(?:refund|refunded)\b/i.test(trimmed)) return refundAnswer();
    if (/\b(?:key|keys|order|delivery|deliver|dashboard|login|account)\b/i.test(trimmed)) {
      return keyAnswer();
    }
    if (/\b(?:support|contact|discord|email)\b/i.test(trimmed)) return supportAnswer();

    if (product) return productAnswer(product);

    if (game && /\b(?:sell|selling|have|offer|support)\b/i.test(trimmed) && !/\b(?:price|cost|license|licence|plan|product)\b/i.test(trimmed)) {
      return offsetsAnswer(game.game, term);
    }

    if (/\b(?:product|products|sell|license|licence|price|prices|cost|buy|purchase|plan|plans|shop|store|subscription|what do you offer)\b/i.test(trimmed)) {
      return productsAnswer();
    }

    if (/\b(?:offset|offsets|viewmatrix|view matrix|gworld|entity|matrix|cheat|hack)\b/i.test(trimmed) || game) {
      return offsetsAnswer(game ? game.game : null, term);
    }

    if (/^(?:hi|hii+|hey+|hello|yo|sup|good (?:morning|evening))\b/i.test(trimmed)) {
      return `<p>Hiii! I'm <strong>Keta</strong>. Ask me about licenses, keys, support, or the free offsets index.</p>
        <p class="mascot-hint">Try “What products do you sell?” or “How much is monthly?”</p>`;
    }

    if (/\b(?:thanks|thank you|ty|thx|cheers)\b/i.test(trimmed)) {
      return `<p>Anytime! Good luck out there. ♡</p>`;
    }

    if (/\b(?:what|website|site|do|offer|provide)\b/i.test(trimmed)) return productsAnswer();
    return fallbackAnswer();
  }

  /* ------------------------------------------------------------------------
     Chat UI
     ---------------------------------------------------------------------- */

  let wrap = null;
  let panel = null;
  let log = null;
  let input = null;
  let openButton = null;
  let closeButton = null;
  let suggestions = null;
  let toggle = null;
  let started = false;
  let lastFocus = null;

  const AVATAR = `<img src="${ASSET}" alt="" width="245" height="760" decoding="async">`;

  function buildChat() {
    wrap = document.createElement("div");
    wrap.className = "mascot-chat";
    wrap.innerHTML = `
      <button class="mascot-chat-launcher" type="button" data-mascot-chat-open aria-haspopup="dialog" aria-controls="mascot-chat-panel" aria-expanded="false" aria-label="Chat with Keta">
        <span class="mascot-chat-bubble">Ask me</span>
        <span class="mascot-chat-avatar">${AVATAR}</span>
      </button>
      <section class="mascot-chat-panel" id="mascot-chat-panel" data-mascot-chat-panel role="dialog" aria-modal="false" aria-labelledby="mascot-chat-title" hidden>
        <header class="mascot-chat-head">
          <span class="mascot-chat-avatar mascot-chat-avatar--small">${AVATAR}</span>
          <span class="mascot-chat-heading">
            <strong id="mascot-chat-title">Keta</strong>
            <small>Products, keys &amp; support</small>
          </span>
          <button class="mascot-chat-close" type="button" data-mascot-chat-close aria-label="Close chat">
            <svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="m6 6 12 12"></path><path d="m18 6-12 12"></path></svg>
          </button>
        </header>
        <div class="mascot-chat-log" data-mascot-chat-log role="log" aria-live="polite" aria-relevant="additions"></div>
        <div class="mascot-chat-suggestions" data-mascot-chat-suggestions></div>
        <form class="mascot-chat-form" data-mascot-chat-form>
          <label class="sr-only" for="mascot-chat-input">Ask Keta a question</label>
          <input id="mascot-chat-input" type="text" maxlength="240" autocomplete="off" placeholder="Ask about products, keys, support..." data-mascot-chat-input>
          <button class="mascot-chat-send" type="submit" aria-label="Send message">
            <svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="m4 12 16-8-6 16-2.5-6.5L4 12Z"></path><path d="m11.5 13.5 3-3"></path></svg>
          </button>
        </form>
      </section>`;
    document.body.appendChild(wrap);

    panel = $("[data-mascot-chat-panel]", wrap);
    log = $("[data-mascot-chat-log]", wrap);
    input = $("[data-mascot-chat-input]", wrap);
    openButton = $("[data-mascot-chat-open]", wrap);
    closeButton = $("[data-mascot-chat-close]", wrap);
    suggestions = $("[data-mascot-chat-suggestions]", wrap);

    const prompts = [
      "What products do you sell?",
      "How much is monthly?",
      "Where is my key?"
    ];

    suggestions.innerHTML = prompts
      .map(
        (prompt) =>
          `<button class="mascot-suggestion" type="button" data-mascot-ask="${escapeHTML(prompt)}">${escapeHTML(prompt)}</button>`
      )
      .join("");

    openButton.addEventListener("click", () => {
      if (wrap.classList.contains("is-open")) closeChat();
      else openChat();
    });

    closeButton.addEventListener("click", () => closeChat(true));

    document.addEventListener("click", (event) => {
      if (!wrap.classList.contains("is-open")) return;
      if (event.target instanceof Node && wrap.contains(event.target)) return;
      closeChat();
    });

    document.addEventListener("click", (event) => {
      if (!(event.target instanceof Element)) return;
      const ask = event.target.closest("[data-mascot-ask]");
      if (ask) send(ask.getAttribute("data-mascot-ask") || "");
    });

    $("[data-mascot-chat-form]", wrap).addEventListener("submit", (event) => {
      event.preventDefault();
      send(input.value);
    });

    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || !wrap.classList.contains("is-open")) return;
      event.preventDefault();
      closeChat(true);
    });
  }

  function appendMessage(role, html, typing) {
    const message = document.createElement("div");
    message.className = `mascot-message mascot-message--${role}${typing ? " is-typing" : ""}`;
    if (role === "assistant") {
      message.innerHTML = `<span class="mascot-message-avatar">${AVATAR}</span><div class="mascot-message-body">${html}</div>`;
    } else {
      message.innerHTML = `<div class="mascot-message-body">${html}</div>`;
    }
    log.appendChild(message);

    while (log.children.length > 40) log.removeChild(log.firstElementChild);
    log.scrollTop = log.scrollHeight;
    return message;
  }

  function typingMarkup() {
    return `<span class="mascot-typing" aria-label="Keta is typing"><i></i><i></i><i></i></span>`;
  }

  function delay(ms) {
    return new Promise((resolve) => window.setTimeout(resolve, ms));
  }

  async function send(value) {
    const text = String(value || "").trim();
    if (!text) return;

    if (!started) startChat();
    if (suggestions) suggestions.hidden = true;
    appendMessage("user", escapeHTML(text));
    input.value = "";
    input.focus();

    const pending = appendMessage("assistant", typingMarkup(), true);
    try {
      const [html] = await Promise.all([answer(text), delay(240)]);
      pending.classList.remove("is-typing");
      $(".mascot-message-body", pending).innerHTML = html;
    } catch (error) {
      console.error("Ketamine.cc: mascot chat failed.", error);
      pending.classList.remove("is-typing");
      $(".mascot-message-body", pending).innerHTML =
        `<p>Something went wrong on my end. Try the Questions section below.</p>`;
    }

    log.scrollTop = log.scrollHeight;
  }

  function startChat() {
    if (started) return;
    started = true;
    appendMessage(
      "assistant",
      `<p>Hiii! I'm <strong>Keta</strong>, the Ketamine.cc mascot. I can explain licenses, find your key, or point you to the free offsets.</p>
       <p class="mascot-hint">Try “What products do you sell?” or “How much is monthly?”</p>`
    );
  }

  function openChat() {
    if (!wrap || !panel) return;
    lastFocus = document.activeElement;
    if (!started) startChat();
    panel.hidden = false;
    wrap.classList.add("is-open");
    openButton.setAttribute("aria-expanded", "true");
    openButton.setAttribute("aria-label", "Close chat");
    window.requestAnimationFrame(() => input.focus());
  }

  function closeChat(restoreFocus) {
    if (!wrap || !panel) return;
    panel.hidden = true;
    wrap.classList.remove("is-open");
    openButton.setAttribute("aria-expanded", "false");
    openButton.setAttribute("aria-label", "Chat with Keta");
    if (restoreFocus) {
      const target = lastFocus instanceof HTMLElement && document.contains(lastFocus) ? lastFocus : openButton;
      target.focus();
    }
  }

  /* ------------------------------------------------------------------------
     Mascot preference
     ---------------------------------------------------------------------- */

  function readPreference() {
    try {
      return localStorage.getItem(STORAGE_KEY) !== "off";
    } catch (error) {
      return true;
    }
  }

  function writePreference(enabled) {
    try {
      localStorage.setItem(STORAGE_KEY, enabled ? "on" : "off");
    } catch (error) {
      /* private mode */
    }
  }

  function applyPreference(enabled) {
    document.documentElement.dataset.mascots = enabled ? "on" : "off";
    if (!toggle) return;
    toggle.setAttribute("aria-pressed", enabled ? "true" : "false");
    const label = enabled ? "Hide mascots" : "Show mascots";
    toggle.setAttribute("aria-label", label);
    toggle.setAttribute("title", label);
    if (!enabled) closeChat();
  }

  function initToggle() {
    toggle = $("[data-mascot-toggle]");
    if (!toggle) return;
    applyPreference(readPreference());
    toggle.addEventListener("click", () => {
      const enabled = toggle.getAttribute("aria-pressed") !== "true";
      writePreference(enabled);
      applyPreference(enabled);
    });
    window.addEventListener("storage", (event) => {
      if (event.key !== STORAGE_KEY) return;
      applyPreference(event.newValue !== "off");
    });
  }

  function init() {
    initToggle();
    buildChat();
    applyPreference(readPreference());
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
