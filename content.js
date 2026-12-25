// Runs on every page. Three jobs:
// 1. Notice when the page shows a box for a sign-in code, and ask the background to
//    check Gmail every 3 seconds instead of every 30 while it's there.
// 2. Paste a code into that box when the background says so.
// 3. In the top frame, draw the card that shows a new code and where it came from.

(() => {
  // The script can be injected twice (manifest + install-time injection). The newest copy wins.
  const ME = Math.random().toString(36).slice(2);
  globalThis.__twofaCodeCopier = ME;
  const alive = () => {
    try {
      return globalThis.__twofaCodeCopier === ME && !!chrome.runtime?.id;
    } catch {
      return false;
    }
  };

  const send = (msg) => {
    if (!alive()) return Promise.resolve(null);
    try {
      return chrome.runtime.sendMessage(msg).catch(() => null);
    } catch {
      return Promise.resolve(null);
    }
  };

  // ---------- 1. code box watcher ----------

  const HINT =
    /one[-_ ]?time|(?<![a-z])otp(?![a-z])|2fa|(?<![a-z])mfa(?![a-z])|totp|verif|passcode|security[-_ ]?code|auth(?:entication)?[-_ ]?code|log[-_ ]?in[-_ ]?code|sign[-_ ]?in[-_ ]?code|confirmation[-_ ]?code|access[-_ ]?code|(?<![a-z])code(?![a-z])|(?<![a-z])pin(?![a-z])/i;
  const NOT =
    /promo|coupon|discount|voucher|gift|postal|zip|country|area[-_ ]?code|referral|invite|captcha|search|card|cvv|cvc|question|phone|qr/i;
  const TYPES = new Set(['text', 'tel', 'number', 'password']);

  function isCodeField(el) {
    if (!TYPES.has(el.type) || el.disabled || el.readOnly) return false;
    if (el.autocomplete === 'one-time-code') return true;
    const hay = [el.name, el.id, el.placeholder, el.getAttribute('aria-label'), el.autocomplete, ...[...(el.labels || [])].map((l) => l.textContent)]
      .join(' ')
      .slice(0, 400);
    if (NOT.test(hay)) return false;
    if (HINT.test(hay)) return true;
    // A row of one-character boxes, the usual way sites draw a 6-digit code input.
    if (el.maxLength === 1) {
      let box = el.parentElement;
      for (let i = 0; i < 3 && box; i++, box = box.parentElement) {
        const n = box.querySelectorAll('input[maxlength="1"]').length;
        if (n >= 4 && n <= 8) return true;
      }
    }
    return false;
  }

  const isVisibleCodeField = (el) => isCodeField(el) && el.checkVisibility({ visibilityProperty: true, checkVisibilityCSS: true });

  function pageHasCodeField() {
    for (const el of document.querySelectorAll('input')) if (isVisibleCodeField(el)) return true;
    return false;
  }

  const FAST_FOR_MS = 5 * 60 * 1000;
  let pinger = null;
  let pingingSince = 0;

  function ping() {
    if (!alive()) return teardown();
    if (Date.now() - pingingSince > FAST_FOR_MS) {
      clearInterval(pinger);
      pinger = -1; // stay quiet until this code box goes away and a new one appears
      return;
    }
    send({ type: 'code-field-visible' });
  }

  function update() {
    if (!alive()) return teardown();
    const has = document.visibilityState === 'visible' && pageHasCodeField();
    if (has) onCodeField?.();
    if (has && pinger === null) {
      pingingSince = Date.now();
      ping();
      pinger = setInterval(ping, 3000);
    } else if (!has && pinger !== null) {
      if (pinger !== -1) clearInterval(pinger);
      pinger = null;
    }
  }

  let onCodeField = null; // set by the card, so its button can say "Paste" once a box shows up
  let scanTimer = null;
  let lastScan = 0;
  function scheduleScan() {
    if (scanTimer) return;
    const wait = Math.max(0, 1000 - (Date.now() - lastScan));
    scanTimer = setTimeout(() => {
      scanTimer = null;
      lastScan = Date.now();
      update();
    }, wait);
  }

  const observer = new MutationObserver(scheduleScan);
  observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'hidden', 'type', 'autocomplete'] });
  document.addEventListener('visibilitychange', scheduleScan);
  document.addEventListener('focusin', scheduleScan, true);
  scheduleScan();

  function teardown() {
    observer.disconnect();
    document.removeEventListener('visibilitychange', scheduleScan);
    document.removeEventListener('focusin', scheduleScan, true);
    if (pinger !== null && pinger !== -1) clearInterval(pinger);
    clearTimeout(scanTimer);
  }

  // ---------- 2. pasting into the code box ----------

  const bare = (s) => String(s).replace(/[^a-z0-9]/gi, '');

  // Where this code would go: { boxes, text }. One box, or a row of one-character boxes.
  function findTarget(code) {
    const plain = bare(code);
    const fields = [...document.querySelectorAll('input')].filter(isVisibleCodeField);
    const rank = (el) => (el.autocomplete === 'one-time-code' ? 0 : 2) + (el === document.activeElement ? 0 : 1);
    for (const f of fields.toSorted((a, b) => rank(a) - rank(b))) {
      let parent = f.parentElement;
      for (let i = 0; i < 4 && parent; i++, parent = parent.parentElement) {
        const row = fields.filter((x) => parent.contains(x));
        if (row.length === plain.length) return { boxes: row, text: plain };
        if (row.length > plain.length) break;
      }
      if (f.maxLength === -1 || f.maxLength >= code.length) return { boxes: [f], text: f.type === 'number' ? plain : code };
      if (f.maxLength >= plain.length) return { boxes: [f], text: plain };
    }
    return null;
  }

  const read = (t) => bare(t.boxes.map((b) => b.value).join(''));

  // Lets the page react between steps. Not setTimeout: Chrome slows timers down in windows behind others.
  const tick = () =>
    new Promise((done) => {
      const c = new MessageChannel();
      c.port1.onmessage = () => {
        c.port1.close();
        done();
      };
      c.port2.postMessage(0);
    });

  // True once the boxes hold the code, or the page took it and moved on (some sign in at the last digit).
  async function settled(t, ms) {
    const until = performance.now() + ms;
    for (;;) {
      if (read(t) === bare(t.text) || t.boxes.some((b) => !b.isConnected)) return true;
      if (performance.now() > until) return false;
      await tick();
    }
  }

  function setValue(box, text) {
    box.value = text;
    box.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertFromPaste', data: text }));
  }

  let lastPasted = null;

  // byItself: nobody pressed anything, so leave alone a box that has something typed in it, and don't
  // take the cursor from another box. Never sends the form.
  async function paste(code, host, byItself) {
    const t = location.hostname === host ? findTarget(code) : null;
    if (!t) return false;
    const now = read(t);
    if (byItself && now && now !== lastPasted) return false;
    const typingElsewhere = document.activeElement?.matches?.('input, textarea, select, [contenteditable]') && !t.boxes.includes(document.activeElement);
    if (!byItself || !typingElsewhere) t.boxes[0].focus();

    let ok = false;
    if (t.boxes.length > 1) {
      // Rows of boxes usually handle a paste into the first one. If this one doesn't, fill them one by one.
      const data = new DataTransfer();
      data.setData('text/plain', t.text);
      t.boxes[0].dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true, clipboardData: data }));
      ok = await settled(t, 100);
      if (!ok) {
        for (const [i, box] of t.boxes.entries()) {
          setValue(box, t.text[i]);
          await tick();
        }
      }
    } else {
      setValue(t.boxes[0], t.text);
    }
    ok ||= await settled(t, 200);
    if (ok) {
      lastPasted = bare(t.text);
      const last = t.boxes.at(-1);
      if (last.isConnected) last.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return ok;
  }

  // The background calls these with chrome.scripting. Web pages can't see them: this script runs in
  // the extension's own separate world.
  globalThis.__twofaCodeBox = {
    find: (code) => (alive() && findTarget(code) ? { host: location.hostname, secure: isSecureContext } : null),
    paste: (code, host, byItself) => (alive() ? paste(code, host, byItself) : false),
  };

  // ---------- 3. the card (top frame only) ----------

  if (window !== window.top) return;

  const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
  const PASTE = isMac ? '⌘V' : 'Ctrl+V';
  const SHOW_FOR_MS = 45_000;

  const ICON_CHECK =
    '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const ICON_COPY =
    '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="2" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M10.5 3.5v-.5a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 3v5A1.5 1.5 0 0 0 4 9.5h.5" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>';
  const ICON_MAIL =
    '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="1.75" y="3.25" width="12.5" height="9.5" rx="2" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M2.5 4.5L8 8.75l5.5-4.25" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>';
  const ICON_KEY =
    '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="5" cy="8" r="2.75" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M7.75 8H14.5M12 8v2.5M14 8v1.75" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';

  const CSS = `
    :host { all: initial; }
    .card {
      --paper: #F8FAFD; --ink: #0E1A30; --muted: #56657E; --slot: #E8EEF7; --slot-edge: #CBD6E6;
      --accent: #0B7A75; --on-accent: #FFFFFF; --line: rgba(14, 26, 48, 0.08);
      --ease-out: cubic-bezier(0.23, 1, 0.32, 1);
      position: fixed; top: 16px; right: 16px; z-index: 2147483647;
      width: 328px; box-sizing: border-box; padding: 14px 16px 16px;
      background: var(--paper); color: var(--ink);
      border-radius: 16px;
      box-shadow: 0 0 0 1px var(--line), 0 18px 40px -12px rgba(14, 26, 48, 0.35), 0 2px 6px rgba(14, 26, 48, 0.08);
      font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
      -webkit-font-smoothing: antialiased;
      opacity: 0; transform: translateY(-8px) scale(0.98); transform-origin: top right;
      transition: opacity 240ms var(--ease-out), transform 240ms var(--ease-out);
    }
    .card[data-open] { opacity: 1; transform: none; }
    .card[data-closing] { opacity: 0; transform: translateY(-4px); transition-duration: 160ms; }
    @media (prefers-color-scheme: dark) {
      .card {
        --paper: #111A2C; --ink: #E8EEF8; --muted: #95A3BA; --slot: #1B2742; --slot-edge: #2C3A5C;
        --accent: #2BBFB3; --on-accent: #04211F; --line: rgba(232, 238, 248, 0.10);
        box-shadow: 0 0 0 1px var(--line), 0 18px 40px -12px rgba(0, 0, 0, 0.6);
      }
    }
    @media (prefers-reduced-motion: reduce) {
      .card, .card[data-closing] { transform: none; }
    }
    svg { width: 16px; height: 16px; flex: none; }
    .top { display: flex; align-items: center; gap: 8px; margin-bottom: 12px; }
    .status { display: flex; align-items: center; gap: 6px; flex: 1; font-weight: 600; color: var(--accent); }
    .status kbd { font: inherit; font-weight: 600; }
    .close {
      all: unset; box-sizing: border-box; width: 28px; height: 28px; margin: -6px -8px -6px 0;
      display: grid; place-items: center; border-radius: 8px; color: var(--muted); cursor: pointer;
      font-size: 18px; line-height: 1;
    }
    .close:focus-visible, button:focus-visible, a:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    @media (hover: hover) and (pointer: fine) { .close:hover { background: var(--slot); color: var(--ink); } }
    .code { display: flex; gap: 6px; margin-bottom: 14px; user-select: all; -webkit-user-select: all; }
    .slot {
      flex: 1 1 0; max-width: 40px; height: 46px; display: grid; place-items: center;
      background: var(--slot); border: 1px solid var(--slot-edge); border-radius: 9px;
      font: 600 24px/1 ui-monospace, "SF Mono", SFMono-Regular, Menlo, monospace;
      font-variant-numeric: tabular-nums; color: var(--ink);
    }
    .slot.gap { margin-left: 8px; }
    .code.long .slot { font-size: 19px; height: 40px; }
    .meta { display: grid; grid-template-columns: 58px 1fr; gap: 4px 10px; margin: 0 0 14px; }
    .meta dt { color: var(--muted); }
    .meta dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
    .meta .sub { display: block; color: var(--muted); }
    .meta .subject { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
    .after { margin: -4px 0 12px; color: var(--muted); font-size: 12px; text-wrap: pretty; }
    .actions { display: flex; gap: 8px; }
    .btn {
      all: unset; box-sizing: border-box; flex: 1; height: 34px; padding: 0 12px;
      display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      border-radius: 10px; font-weight: 600; cursor: pointer; white-space: nowrap;
      transition: transform 160ms var(--ease-out), background-color 160ms ease;
    }
    .btn:active { transform: scale(0.97); }
    .primary { background: var(--accent); color: var(--on-accent); }
    .secondary { background: transparent; color: var(--ink); box-shadow: inset 0 0 0 1px var(--slot-edge); }
    @media (hover: hover) and (pointer: fine) { .secondary:hover { background: var(--slot); } }
  `;

  let host = null;
  let cardEl = null; // the shadow root is closed, so host.shadowRoot is null: keep our own handle
  let hideTimer = null;
  let remaining = 0;
  let startedAt = 0;

  function el(tag, attrs = {}, children = []) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'text') n.textContent = v;
      else if (k === 'html') n.innerHTML = v; // only ever our own constant SVG strings
      else n.setAttribute(k, v);
    }
    for (const c of [].concat(children)) if (c) n.append(c);
    return n;
  }

  function closeCard() {
    clearTimeout(hideTimer);
    onCodeField = null;
    if (!host) return;
    const old = host;
    const card = cardEl;
    host = null;
    cardEl = null;
    card.removeAttribute('data-open');
    card.setAttribute('data-closing', '');
    setTimeout(() => old.remove(), 170);
  }

  function runTimer() {
    clearTimeout(hideTimer);
    startedAt = Date.now();
    hideTimer = setTimeout(closeCard, remaining);
  }
  function pauseTimer() {
    clearTimeout(hideTimer);
    remaining = Math.max(0, remaining - (Date.now() - startedAt));
  }

  function statusContent(copied, pasted) {
    if (pasted) return [el('span', { html: ICON_CHECK }), el('span', { text: copied ? 'Copied and pasted into the box' : 'Pasted into the box' })];
    return copied
      ? [el('span', { html: ICON_CHECK }), el('span', { text: 'Copied. Press ' }), el('kbd', { text: PASTE }), el('span', { text: ' to paste it.' })]
      : [el('span', { html: ICON_KEY }), el('span', { text: 'New sign-in code' })];
  }

  // Why the code wasn't pasted by itself, and what the button changes. null when there's nothing to explain.
  function whyNotPasted(paste) {
    if (paste.pasted || !paste.box || !paste.otherSender) return null;
    return `Not pasted yet: the email came from ${paste.otherSender}, and this site is ${paste.box}. Press "Paste it here" and codes from ${paste.otherSender} will be pasted here automatically next time.`;
  }

  // paste: { box: the site with a code box or null, pasted, otherSender }.
  // after: what pressing the button also does to the email ("moves this email to Trash"), or null.
  function showCard(entry, copied, after, paste) {
    onCodeField = null;
    if (host) {
      clearTimeout(hideTimer);
      host.remove();
      host = null;
      cardEl = null;
    }
    host = el('div', { 'data-2fa-code-copier': '' });
    const root = host.attachShadow({ mode: 'closed' });
    root.append(el('style', { text: CSS }));

    const chars = [...entry.code];
    const slots = chars.map((ch, i) =>
      el('span', { class: `slot${chars.length === 6 && i === 3 ? ' gap' : ''}`, text: ch }),
    );
    const code = el('div', { class: `code${chars.length > 6 ? ' long' : ''}`, 'aria-label': `Code ${chars.join(' ')}` }, slots);

    const status = el('div', { class: 'status' }, statusContent(copied, paste.pasted));
    const close = el('button', { class: 'close', type: 'button', 'aria-label': 'Close', text: '×' });
    close.addEventListener('click', closeCard);

    const fromSame = !entry.fromAddress || entry.fromAddress === entry.fromName;
    const meta = el('dl', { class: 'meta' }, [
      el('dt', { text: 'From' }),
      el('dd', {}, [el('span', { text: entry.fromName || entry.fromAddress }), fromSame ? null : el('span', { class: 'sub', text: entry.fromAddress })]),
      el('dt', { text: 'Sent to' }),
      el('dd', { text: entry.account }),
      entry.subject ? el('dt', { text: 'Subject' }) : null,
      entry.subject ? el('dd', { class: 'subject', text: entry.subject }) : null,
    ]);

    // The button pastes when the page has a code box, and copies either way.
    let canPaste = paste.box !== null;
    const copyBtn = el('button', { class: 'btn primary', type: 'button' });
    const why = whyNotPasted(paste);
    const note = el('p', { class: 'after', text: why || '' });
    note.hidden = !why;
    const afterLine = after ? el('p', { class: 'after' }) : null;
    function setLabel(text) {
      copyBtn.replaceChildren(el('span', { html: ICON_COPY }), el('span', { text }));
      if (afterLine) afterLine.textContent = `Pressing "${text}" also ${after}.`;
    }
    setLabel(paste.pasted ? 'Paste it again' : canPaste ? 'Paste it here' : copied ? 'Copy again' : 'Copy the code');
    onCodeField = () => {
      if (canPaste) return;
      canPaste = true;
      setLabel('Paste it here');
    };

    copyBtn.addEventListener('click', async () => {
      const res = await send({ type: canPaste ? 'paste' : 'copy', text: entry.code, id: entry.id, remember: !!why });
      const pasted = !!res?.pasted;
      let ok = !!res?.ok;
      if (!ok) {
        ok = await navigator.clipboard?.writeText(entry.code).then(() => true, () => false);
        if (ok && !pasted) send({ type: 'copied', id: entry.id });
      }
      if (!ok && !pasted) {
        setLabel('Select the code and copy it');
        return;
      }
      status.replaceChildren(...statusContent(ok, pasted));
      if (canPaste && !pasted) {
        // Stay open: there is still something for the person to do.
        note.textContent = `Couldn't put it in the box. Click the box, then press ${PASTE}.`;
        note.hidden = false;
        setLabel('Paste it here');
        return;
      }
      // Show that it worked for a moment, then get out of the way.
      copyBtn.replaceChildren(el('span', { html: ICON_CHECK }), el('span', { text: pasted ? 'Pasted' : 'Copied' }));
      clearTimeout(hideTimer);
      setTimeout(() => {
        if (cardEl === card) closeCard();
      }, 450);
    });

    const actions = el('div', { class: 'actions' }, [
      copyBtn,
      entry.link
        ? el('a', { class: 'btn secondary', href: entry.link, target: '_blank', rel: 'noopener noreferrer' }, [el('span', { html: ICON_MAIL }), el('span', { text: 'Open in Gmail' })])
        : null,
    ]);

    const card = el('section', { class: 'card', role: 'status', 'aria-live': 'polite', 'aria-label': 'Sign-in code' }, [
      el('div', { class: 'top' }, [status, close]),
      code,
      meta,
      note,
      afterLine,
      actions,
    ]);
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeCard();
    });
    // Keep it up while the pointer or keyboard focus is on it.
    card.addEventListener('pointerenter', pauseTimer);
    card.addEventListener('pointerleave', runTimer);
    card.addEventListener('focusin', pauseTimer);
    card.addEventListener('focusout', runTimer);

    root.append(card);
    cardEl = card;
    document.documentElement.append(host);
    requestAnimationFrame(() => requestAnimationFrame(() => card.setAttribute('data-open', '')));

    remaining = SHOW_FOR_MS;
    if (document.visibilityState === 'visible') runTimer();
  }

  // Don't count down while the tab is in the background.
  document.addEventListener('visibilitychange', () => {
    if (!host) return;
    if (document.visibilityState === 'visible') runTimer();
    else pauseTimer();
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!alive() || msg?.type !== 'show-code') return;
    showCard(msg.entry, msg.copied, msg.after, msg.paste);
    sendResponse({ ok: true });
  });
})();
