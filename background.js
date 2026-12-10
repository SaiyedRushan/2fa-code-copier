// Service worker: signs in to Gmail accounts, checks them for new sign-in codes,
// and when one arrives copies it, plays a chime and shows it on the current tab.

import { GOOGLE_CLIENT_ID } from './config.js';
import { findCode } from './lib/extract.js';
import { readMessage } from './lib/mime.js';
import { parseAtom } from './lib/atom.js';

const SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const CHECK_EVERY_MINUTES = 0.5; // Chrome's minimum alarm period (30 s)
const FAST_GAP_MS = 3000; // while a page shows a code box
const MAX_AGE_MS = 10 * 60 * 1000; // older emails are not worth alerting about
const KEEP_CODES_MS = 60 * 60 * 1000; // recent list in the popup
const SEEN_LIMIT = 300;
const DEFAULT_SETTINGS = { autoCopy: true, sound: true };

class AuthError extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

// ---------- storage ----------

const getAccounts = async () => (await chrome.storage.local.get('accounts')).accounts ?? [];
const getSettings = async () => ({ ...DEFAULT_SETTINGS, ...(await chrome.storage.local.get('settings')).settings });
const getTokens = async () => (await chrome.storage.session.get('tokens')).tokens ?? {};

async function setAccounts(accounts) {
  await chrome.storage.local.set({ accounts });
  await updateBadge(accounts);
}

async function saveToken(email, t) {
  const tokens = await getTokens();
  tokens[email] = t;
  await chrome.storage.session.set({ tokens });
}

async function dropToken(email) {
  const tokens = await getTokens();
  delete tokens[email];
  await chrome.storage.session.set({ tokens });
}

async function getCodes() {
  const codes = (await chrome.storage.session.get('codes')).codes ?? [];
  return codes.filter((c) => Date.now() - c.receivedAt < KEEP_CODES_MS);
}

// Account list changes go through one queue so a check and a remove can't overwrite each other.
let chain = Promise.resolve();
function serial(fn) {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

// ---------- Google sign-in (OAuth implicit flow through launchWebAuthFlow) ----------

async function authorize({ email, interactive }) {
  if (!GOOGLE_CLIENT_ID) throw new AuthError('no_client_id');
  const state = crypto.randomUUID();
  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    response_type: 'token',
    redirect_uri: chrome.identity.getRedirectURL(),
    scope: SCOPE,
    state,
    include_granted_scopes: 'true',
    // Interactive: always show the account picker and Google's permission screen, so each sign-in
    // makes a fresh grant (one made while the app was in Testing would still expire after 7 days).
    prompt: interactive ? 'select_account consent' : 'none',
  });
  if (email) params.set('login_hint', email);

  let responseUrl;
  try {
    responseUrl = await chrome.identity.launchWebAuthFlow({
      url: `https://accounts.google.com/o/oauth2/v2/auth?${params}`,
      interactive,
      ...(interactive ? {} : { abortOnLoadForNonInteractive: false, timeoutMsForNonInteractive: 20000 }),
    });
  } catch {
    throw new AuthError(interactive ? 'cancelled' : 'interaction_required');
  }

  const out = new URLSearchParams(new URL(responseUrl).hash.slice(1));
  if (out.get('error')) throw new AuthError(out.get('error'));
  if (out.get('state') !== state) throw new AuthError('state_mismatch');
  if (!(out.get('scope') || '').split(' ').includes(SCOPE)) throw new AuthError('scope_not_granted');
  return {
    token: out.get('access_token'),
    expiresAt: Date.now() + Number(out.get('expires_in') || 3600) * 1000,
  };
}

async function api(token, path, query) {
  const url = `${API}/${path}${query ? `?${new URLSearchParams(query)}` : ''}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 401) throw new AuthError('token_rejected');
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    if (res.status === 403 && /accessNotConfigured|SERVICE_DISABLED/.test(body)) throw new Error('gmail_api_off');
    throw new Error(`Gmail API ${res.status}: ${body.slice(0, 200)}`);
  }
  return res.json();
}

// A token for this account, refreshed without any window if it is about to expire.
async function tokenFor(acc) {
  const t = (await getTokens())[acc.email];
  if (t && t.expiresAt - Date.now() > 60_000) return t.token;
  const fresh = await authorize({ email: acc.email, interactive: false });
  const profile = await api(fresh.token, 'profile');
  if (profile.emailAddress.toLowerCase() !== acc.email.toLowerCase()) throw new AuthError('wrong_account');
  await saveToken(acc.email, fresh);
  return fresh.token;
}

async function recentIds(token) {
  const list = await api(token, 'messages', { maxResults: '15', includeSpamTrash: 'true' });
  return (list.messages || []).map((m) => m.id);
}

async function addAccount(hintEmail) {
  const t = await authorize({ email: hintEmail, interactive: true });
  const { emailAddress: email } = await api(t.token, 'profile');
  await saveToken(email, t);
  const ids = await recentIds(t.token); // everything already in the inbox counts as seen
  await serial(async () => {
    const accounts = await getAccounts();
    const acc = accounts.find((a) => a.email.toLowerCase() === email.toLowerCase());
    if (acc && acc.method === 'feed') {
      // Was added without sign-in; from now on read the whole email instead.
      Object.assign(acc, { method: 'google', since: Date.now(), seen: ids, needsSignIn: false });
      delete acc.signedOut;
    } else if (acc) {
      acc.needsSignIn = false;
      acc.seen = [...new Set([...acc.seen, ...ids])].slice(-SEEN_LIMIT);
    } else {
      accounts.push({ email, method: 'google', since: Date.now(), seen: ids, needsSignIn: false });
    }
    await setAccounts(accounts);
  });
  chrome.notifications.clear(`signin|${email}`);
  return { email };
}

async function removeAccount(email) {
  const acc = (await getAccounts()).find((a) => a.email === email);
  if (acc && acc.method !== 'feed') {
    // Cancel Google's permission, not just forget the account. Needs a token; get one quietly if none is held.
    let token = (await getTokens())[email]?.token;
    if (!token) token = await authorize({ email, interactive: false }).then((t) => t.token, () => null);
    if (token) fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`, { method: 'POST' }).catch(() => {});
  }
  await dropToken(email);
  await serial(async () => setAccounts((await getAccounts()).filter((a) => a.email !== email)));
}

// ---------- no sign-in: Gmail's inbox feed, using the profile's Gmail session ----------

async function fetchFeed(who) {
  const res = await fetch(`https://mail.google.com/mail/u/${who}/feed/atom`, { credentials: 'include', cache: 'no-store' });
  if (!res.ok || !(res.headers.get('content-type') || '').includes('xml')) return null;
  return parseAtom(await res.text());
}

// Every Gmail account signed in to this Chrome profile: /u/0, /u/1, ... until one repeats.
async function signedInFeeds() {
  const feeds = [];
  for (let i = 0; i < 10; i++) {
    const feed = await fetchFeed(i).catch(() => null);
    if (!feed?.account || feeds.some((f) => f.account === feed.account)) break;
    feeds.push(feed);
  }
  return feeds;
}

async function addSignedInAccounts() {
  const feeds = await signedInFeeds();
  if (!feeds.length) throw new AuthError('no_gmail_session');
  const added = [];
  const already = [];
  await serial(async () => {
    const accounts = await getAccounts();
    for (const f of feeds) {
      if (accounts.some((a) => a.email.toLowerCase() === f.account.toLowerCase())) {
        already.push(f.account);
        continue;
      }
      accounts.push({ email: f.account, method: 'feed', since: Date.now(), seen: f.entries.map((e) => e.id), signedOut: false });
      added.push(f.account);
    }
    await setAccounts(accounts);
  });
  return { added, already };
}

async function checkFeedAccount(acc) {
  const feed = await fetchFeed(acc.email.replace(/[^\w.+@-]/g, ''));
  // Gmail sends you to another account's inbox (or a sign-in page) if this one isn't signed in.
  if (!feed?.account || feed.account.toLowerCase() !== acc.email.toLowerCase()) throw new AuthError('gmail_signed_out');

  const seen = new Set(acc.seen);
  const found = [];
  for (const e of feed.entries.filter((x) => !seen.has(x.id)).reverse()) {
    acc.seen.push(e.id);
    if (e.issued < acc.since - 60_000 || Date.now() - e.issued > MAX_AGE_MS) continue;
    const hit = findCode({ subject: e.subject, text: e.snippet });
    if (!hit) continue;
    found.push({
      id: `feed:${e.id}`,
      code: hit.code,
      account: acc.email,
      fromName: e.fromName,
      fromAddress: e.fromAddress,
      subject: e.subject,
      receivedAt: e.issued,
      link: e.link || `https://mail.google.com/mail/u/${acc.email}/`,
    });
  }
  acc.seen = acc.seen.slice(-SEEN_LIMIT);
  return found;
}

function gmailSignInUrl(email) {
  return `https://accounts.google.com/AccountChooser?Email=${encodeURIComponent(email)}&continue=${encodeURIComponent('https://mail.google.com/mail/')}`;
}

// ---------- checking for codes ----------

async function checkAccount(acc) {
  let token = await tokenFor(acc);
  let ids;
  try {
    ids = await recentIds(token);
  } catch (e) {
    if (!(e instanceof AuthError)) throw e;
    await dropToken(acc.email); // token was revoked or expired early; get a new one once
    token = await tokenFor(acc);
    ids = await recentIds(token);
  }

  const seen = new Set(acc.seen);
  const found = [];
  for (const id of ids.filter((x) => !seen.has(x)).reverse()) {
    const msg = await api(token, `messages/${id}`, { format: 'full' });
    acc.seen.push(id);
    const labels = msg.labelIds || [];
    if (labels.includes('SENT') || labels.includes('DRAFT') || labels.includes('TRASH')) continue;
    const at = Number(msg.internalDate);
    if (at < acc.since - 60_000 || Date.now() - at > MAX_AGE_MS) continue;

    const mail = readMessage(msg);
    const hit =
      (mail.plain && findCode({ subject: mail.subject, text: mail.plain })) ||
      (mail.htmlText && findCode({ subject: mail.subject, text: mail.htmlText })) ||
      findCode({ subject: mail.subject, text: mail.snippet });
    if (!hit) continue;

    found.push({
      id,
      code: hit.code,
      account: acc.email,
      fromName: mail.fromName,
      fromAddress: mail.fromAddress,
      subject: mail.subject,
      receivedAt: at,
      link: `https://mail.google.com/mail/u/${encodeURIComponent(acc.email)}/#all/${msg.threadId}`,
    });
  }
  acc.seen = acc.seen.slice(-SEEN_LIMIT);
  return found;
}

let lastCheck = 0;
let inFlight = null;

function checkNow() {
  if (!inFlight) {
    lastCheck = Date.now();
    inFlight = serial(runCheck).finally(() => {
      inFlight = null;
    });
  }
  return inFlight;
}

async function runCheck() {
  const accounts = await getAccounts();
  if (!accounts.length) return;
  const found = [];
  for (const acc of accounts) {
    const feed = acc.method === 'feed';
    if (!feed && acc.needsSignIn) continue; // waits for "Sign in again"; feed accounts recover by themselves
    try {
      found.push(...(feed ? await checkFeedAccount(acc) : await checkAccount(acc)));
      if (feed && acc.signedOut) {
        acc.signedOut = false;
        chrome.notifications.clear(`gmail|${acc.email}`);
      }
    } catch (e) {
      if (!(e instanceof AuthError)) {
        console.warn('[2fa] check failed for', acc.email, e);
      } else if (feed) {
        if (!acc.signedOut) notifyGmailSignedOut(acc.email);
        acc.signedOut = true;
      } else {
        acc.needsSignIn = true;
        notifySignInNeeded(acc.email);
      }
    }
  }
  await setAccounts(accounts);
  found.sort((a, b) => a.receivedAt - b.receivedAt);
  for (const entry of found) await deliver(entry);
}

// ---------- delivering a code: copy, chime, card, notification ----------

let creatingOffscreen = null;
async function toOffscreen(msg) {
  const open = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (!open.length) {
    creatingOffscreen ??= chrome.offscreen
      .createDocument({
        url: 'offscreen.html',
        reasons: ['CLIPBOARD', 'AUDIO_PLAYBACK'],
        justification: 'Copy sign-in codes to the clipboard and play a chime when one arrives.',
      })
      .finally(() => {
        creatingOffscreen = null;
      });
    await creatingOffscreen;
  }
  return chrome.runtime.sendMessage({ ...msg, target: 'offscreen' });
}

async function copyText(text) {
  try {
    return !!(await toOffscreen({ type: 'copy', text }))?.ok;
  } catch (e) {
    console.warn('[2fa] copy failed', e);
    return false;
  }
}

async function playChime() {
  try {
    await toOffscreen({ type: 'chime' });
  } catch (e) {
    console.warn('[2fa] chime failed', e);
  }
}

async function showCard(entry, copied) {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab?.id || !tab.url || !/^(https?|file):/.test(tab.url)) return false;
  const msg = { type: 'show-code', entry, copied };
  try {
    await chrome.tabs.sendMessage(tab.id, msg, { frameId: 0 });
    return true;
  } catch {
    // Tab was open before the extension loaded: put the script in, then try once more.
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
      await chrome.tabs.sendMessage(tab.id, msg, { frameId: 0 });
      return true;
    } catch {
      return false;
    }
  }
}

function notifyCode(entry, copied) {
  chrome.notifications.create(`code|${entry.code}|${entry.id}|${Date.now()}`, {
    type: 'basic',
    iconUrl: 'icons/128.png',
    title: copied ? `${entry.code} is copied` : `Your code is ${entry.code}`,
    message: `From ${entry.fromName}. Sent to ${entry.account}.`,
    contextMessage: entry.subject || '',
    buttons: [{ title: copied ? 'Copy it again' : 'Copy the code' }],
    priority: 2,
  });
}

function notifySignInNeeded(email) {
  chrome.notifications.create(`signin|${email}`, {
    type: 'basic',
    iconUrl: 'icons/128.png',
    title: 'Sign in to Gmail again',
    message: `Codes sent to ${email} won't be copied until you sign in again.`,
    buttons: [{ title: `Sign in as ${email}` }],
    priority: 2,
    requireInteraction: true,
  });
}

function notifyGmailSignedOut(email) {
  chrome.notifications.create(`gmail|${email}`, {
    type: 'basic',
    iconUrl: 'icons/128.png',
    title: 'Signed out of Gmail',
    message: `Codes sent to ${email} won't be copied until you sign in to Gmail in this Chrome profile.`,
    buttons: [{ title: 'Open Gmail to sign in' }],
    priority: 2,
    requireInteraction: true,
  });
}

async function deliver(entry, { test = false } = {}) {
  if (!test) {
    const codes = await getCodes();
    if (!codes.some((c) => c.id === entry.id)) {
      await chrome.storage.session.set({ codes: [entry, ...codes].slice(0, 20) });
    }
  }
  const settings = await getSettings();
  const copied = settings.autoCopy ? await copyText(entry.code) : false;
  if (settings.sound) playChime();
  const win = await chrome.windows.getLastFocused().catch(() => null);
  const shown = await showCard(entry, copied);
  // If Chrome isn't the app in front, the card alone would go unseen.
  if (!shown || !win?.focused) notifyCode(entry, copied);
}

function onNotificationPressed(id) {
  const [kind, a] = id.split('|');
  if (kind === 'code') copyText(a);
  if (kind === 'signin') addAccount(a).catch(notifyError);
  if (kind === 'gmail') chrome.tabs.create({ url: gmailSignInUrl(a) });
  chrome.notifications.clear(id);
}
chrome.notifications.onClicked.addListener(onNotificationPressed);
chrome.notifications.onButtonClicked.addListener(onNotificationPressed);

// ---------- messages from the popup and pages ----------

function explain(e) {
  const reason = e instanceof AuthError ? e.reason : e?.message;
  switch (reason) {
    case 'no_client_id':
      return 'No Google sign-in client is set in config.js, so the extension cannot sign in to Gmail yet.';
    case 'cancelled':
    case 'access_denied':
      return 'Sign-in was closed before it finished. Press "Add a Gmail account" to try again.';
    case 'scope_not_granted':
      return 'Google did not give permission to read your email. Try again and tick the box that lets 2FA Code Copier read your Gmail.';
    case 'no_gmail_session':
      return 'No Gmail account is signed in to this Chrome profile. Sign in at gmail.com, then press this again.';
    case 'gmail_api_off':
      return 'The Gmail API is turned off in the Google Cloud project. Turn it on, then try again.';
    default:
      return `Could not sign in to Gmail (${reason || 'unknown error'}). Try again.`;
  }
}

function notifyError(e) {
  chrome.notifications.create(`error|${Date.now()}`, {
    type: 'basic',
    iconUrl: 'icons/128.png',
    title: 'Gmail account not added',
    message: explain(e),
    priority: 1,
  });
}

function fromExtensionPage(sender) {
  return sender.id === chrome.runtime.id && (sender.url || '').startsWith(chrome.runtime.getURL(''));
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target === 'offscreen' || sender.id !== chrome.runtime.id) return;

  if (msg.type === 'code-field-visible') {
    if (Date.now() - lastCheck >= FAST_GAP_MS) checkNow();
    return;
  }
  if (msg.type === 'copy') {
    copyText(String(msg.text || '')).then((ok) => sendResponse({ ok }));
    return true;
  }
  if (!fromExtensionPage(sender)) return;

  const reply = (p) => {
    p.then(
      (r) => sendResponse({ ok: true, ...r }),
      (e) => sendResponse({ ok: false, error: explain(e) }),
    );
    return true;
  };
  switch (msg.type) {
    case 'check-now':
      return reply(checkNow());
    case 'add-account':
      // The popup usually closes when Google's window opens, so tell the person by notification too.
      return reply(
        addAccount(msg.email).then(
          (r) => {
            chrome.notifications.create(`added|${r.email}`, {
              type: 'basic',
              iconUrl: 'icons/128.png',
              title: 'Gmail account added',
              message: `New sign-in codes sent to ${r.email} will be copied for you.`,
              priority: 0,
            });
            return r;
          },
          (e) => {
            if (!(e instanceof AuthError && e.reason === 'cancelled')) notifyError(e);
            throw e;
          },
        ),
      );
    case 'add-signed-in':
      return reply(addSignedInAccounts());
    case 'open-gmail-sign-in':
      return reply(chrome.tabs.create({ url: gmailSignInUrl(msg.email) }).then(() => ({})));
    case 'remove-account':
      return reply(removeAccount(msg.email));
    case 'test-code':
      return reply(
        getAccounts().then((accounts) =>
          deliver(
            {
              id: 'test',
              code: '482917',
              account: accounts[0]?.email || 'your Gmail',
              fromName: '2FA Code Copier',
              fromAddress: '',
              subject: 'This is a test. No real email arrived.',
              receivedAt: Date.now(),
              link: null,
            },
            { test: true },
          ),
        ),
      );
  }
});

// ---------- schedule ----------

async function updateBadge(accounts) {
  const needs = accounts.some((a) => a.needsSignIn || a.signedOut);
  await chrome.action.setBadgeText({ text: needs ? '!' : '' });
  if (needs) await chrome.action.setBadgeBackgroundColor({ color: '#C2410C' });
  await chrome.action.setTitle({ title: needs ? '2FA codes: a Gmail account needs you to sign in' : '2FA codes' });
}

async function ensureAlarm() {
  if (!(await chrome.alarms.get('check'))) {
    await chrome.alarms.create('check', { periodInMinutes: CHECK_EVERY_MINUTES, delayInMinutes: CHECK_EVERY_MINUTES });
  }
}

chrome.alarms.onAlarm.addListener((a) => {
  if (a.name !== 'check') return;
  checkNow();
  // Codes are kept for an hour at most (the privacy policy says so): drop older ones.
  getCodes().then((codes) => chrome.storage.session.set({ codes }));
});

chrome.runtime.onStartup.addListener(ensureAlarm);
chrome.runtime.onInstalled.addListener(async () => {
  await ensureAlarm();
  await updateBadge(await getAccounts());
  // Put the page script into tabs that were already open, so the card works there right away.
  const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
  for (const tab of tabs) {
    chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ['content.js'] }).catch(() => {});
  }
});

ensureAlarm();
