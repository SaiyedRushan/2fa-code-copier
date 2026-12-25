import { GOOGLE_CLIENT_ID } from './config.js';
import { afterCopyText, changeWords, changesEmail, pastWords } from './lib/after.js';

const KEEP_CODES_MS = 60 * 60 * 1000;
const DEFAULT_SETTINGS = { autoCopy: true, autoPaste: true, sound: true, markRead: false, trash: false };
const SETTING_KEYS = Object.keys(DEFAULT_SETTINGS);
const capital = (t) => t.charAt(0).toUpperCase() + t.slice(1);

const $ = (id) => document.getElementById(id);
const ICON_COPY =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="2" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M10.5 3.5v-.5a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 3v5A1.5 1.5 0 0 0 4 9.5h.5" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>';
const ICON_CHECK =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function el(tag, attrs = {}, children = []) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'text') n.textContent = v;
    else if (k === 'html') n.innerHTML = v; // only our own constant SVG strings
    else n.setAttribute(k, v);
  }
  for (const c of [].concat(children)) if (c) n.append(c);
  return n;
}

function ago(ms) {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  return m === 1 ? '1 minute ago' : `${m} minutes ago`;
}

function showError(text) {
  $('error').textContent = text || '';
  $('error').hidden = !text;
  if (text) showResult('');
}

function showResult(text) {
  $('result').textContent = text || '';
  $('result').hidden = !text;
}

const list = (emails) => (emails.length < 3 ? emails.join(' and ') : `${emails.slice(0, -1).join(', ')} and ${emails.at(-1)}`);

async function send(msg) {
  const res = await chrome.runtime.sendMessage(msg);
  if (res && !res.ok) showError(res.error);
  return res;
}

function copyButton({ code, id }) {
  const btn = el('button', { class: 'btn primary', type: 'button', 'aria-label': `Copy ${code}` }, [el('span', { html: ICON_COPY }), el('span', { text: 'Copy' })]);
  let timer;
  btn.addEventListener('click', async () => {
    await navigator.clipboard.writeText(code);
    chrome.runtime.sendMessage({ type: 'copied', id }).catch(() => {}); // "When you press Copy or Paste" options
    btn.replaceChildren(el('span', { html: ICON_CHECK }), el('span', { text: 'Copied' }));
    clearTimeout(timer);
    timer = setTimeout(() => btn.replaceChildren(el('span', { html: ICON_COPY }), el('span', { text: 'Copy' })), 1600);
  });
  return btn;
}

// The line under a code about its email: what was done to it, or what pressing Copy will do.
function emailLine(c, s, accounts) {
  if (c.done && pastWords(c.done)) return `${capital(pastWords(c.done))}.`;
  const acc = accounts.find((a) => a.email === c.account);
  if (!changesEmail(s) || c.id.startsWith('feed:') || !acc?.canChange || acc.method === 'feed') return null;
  const left = { markRead: s.markRead && !c.done?.markRead, trash: s.trash && !c.done?.trash };
  return afterCopyText(left) ? `Copy also ${afterCopyText(left)}.` : null;
}

function renderCodes(codes, s, accounts) {
  const recent = codes.filter((c) => Date.now() - c.receivedAt < KEEP_CODES_MS);
  $('code-list').replaceChildren(
    ...recent.map((c) => {
      const line = emailLine(c, s, accounts);
      return el('li', { class: 'code-item' }, [
        el('div', { class: 'code', text: c.code }),
        copyButton(c),
        el('div', { class: 'meta' }, [
          el('span', { text: `From ${c.fromName || c.fromAddress}, ${ago(c.receivedAt)}` }),
          el('span', { text: `Sent to ${c.account}` }),
          line ? el('span', { text: line }) : null,
        ]),
      ]);
    }),
  );
  $('codes-empty').hidden = recent.length > 0;
}

function renderAccounts(accounts, s) {
  $('account-list').replaceChildren(
    ...accounts.map((a) => {
      const remove = el('button', { class: 'btn quiet', type: 'button', 'aria-label': `Remove ${a.email}`, text: 'Remove' });
      remove.addEventListener('click', async () => {
        remove.disabled = true;
        await send({ type: 'remove-account', email: a.email });
      });
      const actions = [remove];
      const feed = a.method === 'feed';
      const stuck = feed ? a.signedOut : a.needsSignIn;
      // A "When you press Copy or Paste" option is on, but this account hasn't let the extension change email.
      const needsPermission = !stuck && !feed && changesEmail(s) && !a.canChange;
      if (stuck) {
        const fix = el('button', { class: 'btn primary', type: 'button', text: feed ? 'Open Gmail' : 'Sign in again' });
        fix.addEventListener('click', () => (feed ? send({ type: 'open-gmail-sign-in', email: a.email }) : addAccount(a.email)));
        actions.unshift(fix);
      } else if (needsPermission) {
        const allow = el('button', { class: 'btn primary', type: 'button', text: 'Give permission' });
        allow.addEventListener('click', () => allowChanges(a.email));
        actions.unshift(allow);
      }
      const state = stuck
        ? feed
          ? 'Not signed in to Gmail in this profile, so its codes are not being copied'
          : 'Signed out, so its codes are not being copied'
        : needsPermission
          ? `Reads the whole email. Needs your permission to ${changeWords(s)}.`
          : feed
            ? changesEmail(s)
              ? 'Reads the subject and first 200 characters. Its emails stay as they are when you press Copy or Paste.'
              : 'Reads the subject and first 200 characters'
            : 'Reads the whole email';
      return el('li', { class: `account${stuck || needsPermission ? ' needs' : ''}` }, [
        el('span', { class: 'email', text: a.email }),
        el('span', { class: 'state', text: state }),
        el('div', { class: 'actions' }, actions),
      ]);
    }),
  );
  $('accounts-empty').hidden = accounts.length > 0;
}

async function addAccount(email) {
  showError('');
  if (!GOOGLE_CLIENT_ID) {
    showError('No Google sign-in client is set in config.js yet, so Gmail accounts cannot be added.');
    return;
  }
  // Google's window takes focus and this popup closes; the background finishes the sign-in
  // and shows a notification when the account is added.
  await send({ type: 'add-account', email });
}

// Google's window takes focus and this popup closes; the background says how it went by notification.
async function allowChanges(email) {
  showError('');
  await send({ type: 'allow-changes', email });
}

async function render() {
  const [{ accounts = [], settings = {} }, { codes = [] }] = await Promise.all([
    chrome.storage.local.get(['accounts', 'settings']),
    chrome.storage.session.get('codes'),
  ]);
  const s = { ...DEFAULT_SETTINGS, ...settings };
  for (const key of SETTING_KEYS) $(key).checked = s[key];
  renderCodes(codes, s, accounts);
  renderAccounts(accounts, s);
}

for (const key of SETTING_KEYS) {
  $(key).addEventListener('change', async () => {
    const { settings = {}, accounts = [] } = await chrome.storage.local.get(['settings', 'accounts']);
    await chrome.storage.local.set({ settings: { ...DEFAULT_SETTINGS, ...settings, [key]: $(key).checked } });
    // Turning pasting off also forgets the sites where it was allowed by pressing "Paste it here".
    if (key === 'autoPaste' && !$(key).checked) await chrome.storage.local.remove('pasteSites');
    if (!['markRead', 'trash'].includes(key)) return;
    $('after-note').hidden = true;
    if (!$(key).checked) return;
    const google = accounts.filter((a) => a.method !== 'feed');
    if (!google.length) {
      $('after-note').textContent =
        'None of your accounts was added with Google sign-in, so this does nothing yet. Add one with "Add an account with Google sign-in".';
      $('after-note').hidden = false;
    } else if (google.some((a) => !a.canChange && !a.needsSignIn)) {
      await allowChanges();
    }
  });
}

$('add').addEventListener('click', () => addAccount());
$('add-signed-in').addEventListener('click', async () => {
  showError('');
  showResult('');
  $('add-signed-in').disabled = true;
  const res = await send({ type: 'add-signed-in' });
  $('add-signed-in').disabled = false;
  if (!res?.ok) return;
  if (res.added.length) showResult(`Added ${list(res.added)}.`);
  else showResult(`${list(res.already)} ${res.already.length > 1 ? 'are' : 'is'} already in the list.`);
});
$('test').addEventListener('click', async () => {
  const res = await send({ type: 'test-code' });
  if (res?.ok) window.close(); // get out of the way so the card on the page is visible
});

chrome.storage.onChanged.addListener(render);
setInterval(render, 30_000); // keep "2 minutes ago" current

render();
// Check right away when the popup opens; errors here are per account and show in the list.
chrome.runtime.sendMessage({ type: 'check-now' }).catch(() => {});
