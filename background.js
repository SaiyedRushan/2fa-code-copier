// Service worker: signs in to Gmail accounts, checks them for new sign-in codes,
// and when one arrives copies it, pastes it into the page's code box, plays a chime and shows it
// on the current tab.

import { GOOGLE_CLIENT_ID } from './config.js';
import { findCode } from './lib/extract.js';
import { readMessage } from './lib/mime.js';
import { parseAtom } from './lib/atom.js';
import { afterCopyText, changesEmail, pastWords } from './lib/after.js';
import { mayPasteByItself, senderDomain } from './lib/site.js';

const READ_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
// Asked for only when a "When you press Copy or Paste" option is on: needed to mark an email as read or move it to Trash.
const CHANGE_SCOPE = 'https://www.googleapis.com/auth/gmail.modify';
const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const CHECK_EVERY_MINUTES = 0.5; // Chrome's minimum alarm period (30 s)
const FAST_GAP_MS = 3000; // while a page shows a code box
const MAX_AGE_MS = 10 * 60 * 1000; // older emails are not worth alerting about
const KEEP_CODES_MS = 60 * 60 * 1000; // recent list in the popup
const SEEN_LIMIT = 300;
const DEFAULT_SETTINGS = { autoCopy: true, autoPaste: true, sound: true, markRead: false, trash: false };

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
// Never call serial() from inside a function that is already running in it: it would wait for itself.
let chain = Promise.resolve();
function serial(fn) {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

function updateAccount(email, changes) {
  return serial(async () => {
    const accounts = await getAccounts();
    const acc = accounts.find((a) => a.email === email);
    if (!acc) return;
    Object.assign(acc, changes);
    await setAccounts(accounts);
  });
}

// ---------- Google sign-in (OAuth implicit flow through launchWebAuthFlow) ----------

// change: also ask for permission to change email (mark as read, move to Trash).
// prompt: for interactive calls; the default shows the account picker and Google's permission screen.
async function authorize({ email, interactive, change = false, prompt = 'select_account consent' }) {
  if (!GOOGLE_CLIENT_ID) throw new AuthError('no_client_id');
  const state = crypto.randomUUID();
  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    response_type: 'token',
    redirect_uri: chrome.identity.getRedirectURL(),
    scope: change ? `${READ_SCOPE} ${CHANGE_SCOPE}` : READ_SCOPE,
    state,
    include_granted_scopes: 'true',
    // Interactive: always show Google's permission screen, so each sign-in makes a fresh grant
    // (one made while the app was in Testing would still expire after 7 days).
    prompt: interactive ? prompt : 'none',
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
  // Google's permission screen lets each permission be unticked: reading is required, changing is not.
  const granted = (out.get('scope') || '').split(' ');
  if (!granted.includes(READ_SCOPE) && !granted.includes(CHANGE_SCOPE)) throw new AuthError('scope_not_granted');
  return {
    token: out.get('access_token'),
    expiresAt: Date.now() + Number(out.get('expires_in') || 3600) * 1000,
    canChange: granted.includes(CHANGE_SCOPE),
  };
}

// body: send a POST with this JSON body instead of a GET.
async function api(token, path, query, body) {
  const url = `${API}/${path}${query ? `?${new URLSearchParams(query)}` : ''}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  });
  if (res.status === 401) throw new AuthError('token_rejected');
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    if (res.status === 403 && /accessNotConfigured|SERVICE_DISABLED/.test(text)) throw new Error('gmail_api_off');
    if (res.status === 403 && /insufficient|SCOPE_INSUFFICIENT/i.test(text)) throw new Error('no_change_permission');
    throw new Error(`Gmail API ${res.status}: ${text.slice(0, 200)}`);
  }
  return res.json();
}

// A token for this account, refreshed without any window if it is about to expire.
// Updates acc.canChange from what Google gave; the caller saves the account.
async function tokenFor(acc) {
  const t = (await getTokens())[acc.email];
  if (t && t.expiresAt - Date.now() > 60_000) return t.token;
  // An account that allowed changes asks for both permissions, so the new token can still change email.
  // If that permission was taken back in the Google Account, fall back to reading only.
  let fresh = acc.canChange ? await authorize({ email: acc.email, interactive: false, change: true }).catch(() => null) : null;
  fresh ??= await authorize({ email: acc.email, interactive: false });
  const profile = await api(fresh.token, 'profile');
  if (profile.emailAddress.toLowerCase() !== acc.email.toLowerCase()) throw new AuthError('wrong_account');
  acc.canChange = fresh.canChange;
  await saveToken(acc.email, fresh);
  return fresh.token;
}

async function recentIds(token) {
  const list = await api(token, 'messages', { maxResults: '15', includeSpamTrash: 'true' });
  return (list.messages || []).map((m) => m.id);
}

async function addAccount(hintEmail) {
  // With a "When you press Copy or Paste" option on, ask for both permissions in the same Google window.
  const change = changesEmail(await getSettings());
  const t = await authorize({ email: hintEmail, interactive: true, change });
  const { emailAddress: email } = await api(t.token, 'profile');
  await saveToken(email, t);
  const ids = await recentIds(t.token); // everything already in the inbox counts as seen
  await serial(async () => {
    const accounts = await getAccounts();
    const acc = accounts.find((a) => a.email.toLowerCase() === email.toLowerCase());
    if (acc && acc.method === 'feed') {
      // Was added without sign-in; from now on read the whole email instead.
      Object.assign(acc, { method: 'google', since: Date.now(), seen: ids, needsSignIn: false, canChange: t.canChange });
      delete acc.signedOut;
    } else if (acc) {
      acc.needsSignIn = false;
      acc.canChange = t.canChange;
      acc.seen = [...new Set([...acc.seen, ...ids])].slice(-SEEN_LIMIT);
    } else {
      accounts.push({ email, method: 'google', since: Date.now(), seen: ids, needsSignIn: false, canChange: t.canChange });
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

// ---------- "When you press Copy or Paste": mark the email as read, move it to Trash ----------

// Opens one Google window per Google sign-in account that hasn't allowed changes yet (or just `only`).
async function allowChanges(only) {
  const todo = (await getAccounts()).filter((a) => a.method !== 'feed' && !a.canChange && (!only || a.email === only));
  const allowed = [];
  for (const acc of todo) {
    // 'consent' without 'select_account': the login hint picks the account, so there is no account list to choose from.
    const t = await authorize({ email: acc.email, interactive: true, change: true, prompt: 'consent' });
    const { emailAddress } = await api(t.token, 'profile');
    if (emailAddress.toLowerCase() !== acc.email.toLowerCase()) throw new AuthError('wrong_account');
    await saveToken(acc.email, t);
    await updateAccount(acc.email, { canChange: t.canChange, needsSignIn: false });
    if (!t.canChange) throw new AuthError('change_not_granted');
    allowed.push(acc.email);
  }
  return { allowed };
}

// What pressing Copy will do to this code's email, or null if nothing (option off, no permission,
// an account read through the inbox feed, or a test code).
async function afterCopyFor(entry, settings) {
  if (!changesEmail(settings) || entry.id === 'test' || entry.id.startsWith('feed:')) return null;
  const acc = (await getAccounts()).find((a) => a.email === entry.account);
  if (!acc || acc.method === 'feed' || !acc.canChange) return null;
  return afterCopyText(settings);
}

// Called after the person presses Copy (on the card, in the popup or on a notification).
// Only acts on codes this extension found itself, so nothing else can ask it to change an email.
async function afterCopy(id) {
  const settings = await getSettings();
  if (!id || !changesEmail(settings)) return;
  const entry = (await getCodes()).find((c) => c.id === id);
  if (!entry || entry.id.startsWith('feed:')) return;
  const acc = (await getAccounts()).find((a) => a.email === entry.account);
  if (!acc || acc.method === 'feed' || !acc.canChange) return;

  const want = { markRead: settings.markRead && !entry.done?.markRead, trash: settings.trash && !entry.done?.trash };
  if (!want.markRead && !want.trash) return;
  const done = { ...entry.done };
  const run = async () => {
    const token = await tokenFor(acc);
    if (!acc.canChange) throw new Error('no_change_permission'); // a renewed token came without it
    if (want.markRead && !done.markRead) {
      await api(token, `messages/${id}/modify`, null, { removeLabelIds: ['UNREAD'] });
      done.markRead = true;
    }
    if (want.trash && !done.trash) {
      await api(token, `messages/${id}/trash`, null, {});
      done.trash = true;
    }
  };
  try {
    try {
      await run();
    } catch (e) {
      if (!(e instanceof AuthError && e.reason === 'token_rejected')) throw e;
      await dropToken(acc.email); // token was revoked or expired early; get a new one once
      await run();
    }
  } catch (e) {
    const failed = { markRead: want.markRead && !done.markRead, trash: want.trash && !done.trash };
    if (e?.message === 'no_change_permission') await updateAccount(acc.email, { canChange: false });
    notifyChangeFailed(entry, failed, e);
  }
  await setDone(id, done);
}

async function setDone(id, done) {
  const codes = await getCodes();
  const entry = codes.find((c) => c.id === id);
  if (!entry) return;
  entry.done = done;
  await chrome.storage.session.set({ codes });
}

function notifyChangeFailed(entry, failed, e) {
  const permission = e?.message === 'no_change_permission';
  const signedOut = e instanceof AuthError;
  chrome.notifications.create(`error|${Date.now()}`, {
    type: 'basic',
    iconUrl: 'icons/128.png',
    title: `Email not ${pastWords(failed, 'or')}`,
    message: permission
      ? `2FA Code Copier isn't allowed to change emails in ${entry.account}. Open it from the toolbar and press "Give permission".`
      : signedOut
        ? `You're signed out of ${entry.account}. Open 2FA Code Copier from the toolbar and press "Sign in again".`
        : `Gmail didn't answer. Open the email from ${entry.fromName || entry.fromAddress} in Gmail to do it yourself.`,
    priority: 1,
  });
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

// ---------- delivering a code: copy, paste, chime, card, notification ----------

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

// Pasting. content.js finds the box and fills it; this side decides whether it may (lib/site.js).

const withTimeout = (p, ms) => Promise.race([p, new Promise((done) => setTimeout(done, ms, null))]);
const canRunOn = (tab) => !!tab?.id && /^(https?|file):/.test(tab.url || '');
const getPasteSites = async () => (await chrome.storage.local.get('pasteSites')).pasteSites ?? {};

// The code box on this tab, or null: { tabId, frameId, host, secure, trusted }.
async function findBox(tab, entry) {
  if (!canRunOn(tab)) return null;
  const run = chrome.scripting
    .executeScript({
      target: { tabId: tab.id, allFrames: true },
      injectImmediately: true, // don't wait for a page that is still loading
      func: (code) => globalThis.__twofaCodeBox?.find(code) ?? null,
      args: [entry.code],
    })
    .catch(() => null);
  const frames = (await withTimeout(run, 1000)) ?? [];
  const remembered = await getPasteSites();
  const boxes = frames
    .filter((f) => f.result)
    .map((f) => ({
      tabId: tab.id,
      frameId: f.frameId,
      host: f.result.host,
      secure: f.result.secure,
      trusted: entry.id === 'test' || mayPasteByItself(f.result, entry.fromAddress, remembered),
    }));
  // Prefer a box on the sender's own site, then the page itself over a frame inside it.
  return boxes.sort((a, b) => b.trusted - a.trusted || a.frameId - b.frameId)[0] ?? null;
}

async function pasteInto(box, code, byItself) {
  const run = chrome.scripting
    .executeScript({
      target: { tabId: box.tabId, frameIds: [box.frameId] },
      injectImmediately: true,
      func: (...args) => globalThis.__twofaCodeBox?.paste(...args) ?? false,
      args: [code, box.host, byItself],
    })
    .catch(() => null);
  return !!(await withTimeout(run, 2000))?.[0]?.result;
}

// The card said codes from this sender will be pasted on this site by themselves from now on.
async function rememberSite(box, entry) {
  const from = senderDomain(entry.fromAddress);
  if (!from || !box.host) return;
  const sites = await getPasteSites();
  const senders = Object.hasOwn(sites, box.host) ? sites[box.host] : [];
  if (senders.includes(from)) return;
  await chrome.storage.local.set({ pasteSites: { ...sites, [box.host]: [...senders, from] } });
}

// The paste button on the card or a notification was pressed. host: only paste if the box is on that site.
async function pressedPaste({ tab, id, code, remember = false, host }) {
  const entry = (await getCodes()).find((c) => c.id === id) ?? { id, code, fromAddress: '' };
  const ok = await copyText(code);
  const box = await findBox(tab, { ...entry, code });
  const pasted = !!box && (host === undefined || host === box.host) && (await pasteInto(box, code, false));
  if (pasted && remember) await rememberSite(box, entry);
  return { ok, pasted };
}

const currentTab = async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];

async function showCard(tab, entry, copied, after, paste) {
  if (!canRunOn(tab)) return false;
  const msg = { type: 'show-code', entry, copied, after, paste };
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

// box: the code box on the page in Chrome, or null. The button pastes into it if there is one.
function notifyCode(entry, copied, after, box, pasted) {
  const site = box?.host || 'the page';
  const button = box ? `Paste it ${pasted ? 'again on' : 'on'} ${site}` : copied ? 'Copy it again' : 'Copy the code';
  chrome.notifications.create(`code|${entry.code}|${entry.id}|${Date.now()}|${box ? `${box.tabId}|${box.host}` : ''}`, {
    type: 'basic',
    iconUrl: 'icons/128.png',
    title: pasted ? `${entry.code} is pasted on ${site}` : copied ? `${entry.code} is copied` : `Your code is ${entry.code}`,
    message: `From ${entry.fromName}. Sent to ${entry.account}.${after ? ` The button below also ${after}.` : ''}`,
    contextMessage: entry.subject || '',
    buttons: [{ title: button }],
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
  const tab = await currentTab();
  const box = await findBox(tab, entry);
  const pasted = !!box?.trusted && settings.autoPaste && (await pasteInto(box, entry.code, true));
  const after = await afterCopyFor(entry, settings);
  const win = await chrome.windows.getLastFocused().catch(() => null);
  const shown = await showCard(tab, entry, copied, after, {
    box: box ? box.host : null,
    pasted,
    // Set when the only reason it wasn't pasted is that the email came from somewhere else.
    otherSender: box?.host && box.secure && !box.trusted && settings.autoPaste ? senderDomain(entry.fromAddress) : '',
  });
  // If Chrome isn't the app in front, the card alone would go unseen.
  if (!shown || !win?.focused) notifyCode(entry, copied, after, box, pasted);
}

// Pastes only into the tab and site the notification named, whatever is in front by now.
async function pasteFromNotification({ code, id, tabId, host, button }) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const { ok, pasted } = await pressedPaste({ tab, id, code, host });
  if (button && (ok || pasted)) afterCopy(id);
}

// button: the notification's button was pressed, not the notification itself. Only the button,
// whose consequence the notification spells out, marks the email as read or moves it to Trash.
function onNotificationPressed(id, button) {
  const [kind, a, b, , tabId, host] = id.split('|');
  if (kind === 'code' && !tabId) copyText(a).then((ok) => ok && button && afterCopy(b));
  if (kind === 'code' && tabId) pasteFromNotification({ code: a, id: b, tabId: Number(tabId), host, button });
  if (kind === 'signin') addAccount(a).catch((e) => notifyError(e));
  if (kind === 'gmail') chrome.tabs.create({ url: gmailSignInUrl(a) });
  chrome.notifications.clear(id);
}
chrome.notifications.onClicked.addListener((id) => onNotificationPressed(id, false));
chrome.notifications.onButtonClicked.addListener((id) => onNotificationPressed(id, true));

// ---------- messages from the popup and pages ----------

function explain(e) {
  const reason = e instanceof AuthError ? e.reason : e?.message;
  switch (reason) {
    case 'no_client_id':
      return 'No Google sign-in client is set in config.js, so the extension cannot sign in to Gmail yet.';
    case 'cancelled':
    case 'access_denied':
      return 'The Google window was closed before it finished. Press the same button to try again.';
    case 'scope_not_granted':
      return 'Google did not give permission to read your email. Try again and tick the box that lets 2FA Code Copier read your Gmail.';
    case 'change_not_granted':
      return 'Google did not give permission to change your email. Press "Give permission" and tick the box that lets 2FA Code Copier change your Gmail.';
    case 'wrong_account':
      return 'You chose a different Google account from the one in the list. Press "Give permission" again and choose that account.';
    case 'no_gmail_session':
      return 'No Gmail account is signed in to this Chrome profile. Sign in at gmail.com, then press this again.';
    case 'gmail_api_off':
      return 'The Gmail API is turned off in the Google Cloud project. Turn it on, then try again.';
    default:
      return `Could not sign in to Gmail (${reason || 'unknown error'}). Try again.`;
  }
}

function notifyError(e, title = 'Gmail account not added') {
  chrome.notifications.create(`error|${Date.now()}`, {
    type: 'basic',
    iconUrl: 'icons/128.png',
    title,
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
  // From the code card: copy, then do what "When you press Copy or Paste" says to the email.
  if (msg.type === 'copy') {
    copyText(String(msg.text || '')).then((ok) => {
      sendResponse({ ok });
      if (ok && msg.id) afterCopy(String(msg.id));
    });
    return true;
  }
  // From the card, when the page has a code box: copy, paste into the box, then the same as above.
  if (msg.type === 'paste') {
    const id = String(msg.id || '');
    pressedPaste({ tab: sender.tab, id, code: String(msg.text || ''), remember: !!msg.remember }).then(
      (r) => {
        sendResponse(r);
        if (id && (r.ok || r.pasted)) afterCopy(id);
      },
      () => sendResponse({ ok: false, pasted: false }),
    );
    return true;
  }
  // From the popup, or from the card when it had to copy by itself.
  if (msg.type === 'copied') {
    if (msg.id) afterCopy(String(msg.id));
    return;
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
    case 'allow-changes':
      // Like add-account: Google's window closes the popup, so the outcome is told by notification.
      return reply(
        allowChanges(msg.email).then(
          async (r) => {
            const words = pastWords(await getSettings());
            if (r.allowed.length && words) {
              chrome.notifications.create(`added|${Date.now()}`, {
                type: 'basic',
                iconUrl: 'icons/128.png',
                title: 'Permission given',
                message: `When you press Copy or Paste, code emails sent to ${r.allowed.join(', ')} will be ${words}.`,
                priority: 0,
              });
            }
            return r;
          },
          (e) => {
            if (!(e instanceof AuthError && e.reason === 'cancelled')) notifyError(e, 'Permission not given');
            throw e;
          },
        ),
      );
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
