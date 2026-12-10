// Finds the sign-in code in an email's subject and body.
//
// The approach: collect every token that could be a code (4–8 digits, "123 456",
// uppercase letter+digit mixes like K7Q2MX, Slack-style ABC-123), score each by how
// close it sits to words like "code" / "verification" / "sign in", penalise things
// that look like order numbers, years, prices or promo codes, and return the best
// one if it clears a threshold. Pure functions, no DOM, so it runs in the service
// worker and in node tests alike.

// The email as a whole must look like a sign-in code email before we look for a code.
const GATE =
  /(verif|one[- ]?time|\botp\b|passcode|\b2fa\b|two[- ](?:factor|step)|\bmfa\b|security code|\blog[- ]?in\b|\bsign[- ]?in\b|authenticat|confirmation code|access code|single[- ]use|temporary code|your code|the code|this code|code is|code\s*:|login code|\bpin\b|\bis your [\w' -]{0,30}?\b(?:code|passcode|pin|password)\b)/i;

// Words that, near a number, suggest that number is the code.
const NEAR = /\b(?:codes?|passcode|otp|pin|one[- ]time|verification|verify|2fa|two[- ]factor|mfa|authentication|login|log in|sign[- ]?in|confirmation)\b/gi;

// Words right before a number that say it is NOT a sign-in code.
const NOT_CODE_BEFORE =
  /\b(?:order|invoice|receipt|account|acct|ref|reference|ticket|case|id|no\.?|number|phone|tel|call|fax|zip|postal|suite|apt|unit|box|ending in|last \d|card|promo|promotional|discount|coupon|voucher|gift|referral|invite|invitation|redeem|tracking|booking|confirmation number|member|customer)\b[^\n\d]{0,18}$/i;

// Words right after a number that say it is a quantity, not a code.
const NOT_CODE_AFTER =
  /^\s*(?:%|percent|off\b|usd|cad|eur|gbp|dollars?|minutes?|mins?|hours?|hrs?|days?|seconds?|secs?|people|users|items|points|pts|reviews|followers|views|miles|km|st\b|street|ave|avenue|rd\b|road)/i;

const COPYRIGHT_BEFORE = /(?:©|\(c\)|copyright)\s*$/i;

const PATTERNS = [
  // Plain digits: 4–8 of them, not part of a price, date, time, phone, URL or bigger number.
  {
    kind: 'digits',
    re: /(?<![\w$€£¥#@.,:/+]|\d-)(\d{4,8})(?![\w@%]|[.,:/-]\d)/g,
    code: (m) => m[1],
  },
  // Digits split in two: "123 456" or "123-456".
  {
    kind: 'split',
    re: /(?<![\w$€£¥#@.,:/+-])(\d{3})[ -](\d{3})(?![\w@%]|[.,:/-]\d)/g,
    code: (m) => m[1] + m[2],
  },
  // Uppercase letters and digits mixed: "K7Q2MX".
  {
    kind: 'alnum',
    re: /(?<![\w#-])(?=[A-Z0-9]{5,8}(?![\w-]))(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])([A-Z0-9]{5,8})(?![\w-])/g,
    code: (m) => m[1],
  },
  // Two uppercase groups with a dash, at least one letter: Slack's "7ZT-NWQ".
  {
    kind: 'dashed',
    re: /(?<![\w#-])(?=[A-Z0-9-]*[A-Z])([A-Z0-9]{3,4})-([A-Z0-9]{3,4})(?![\w-])/g,
    code: (m) => m[1] + m[2],
  },
  // Anything with a digit straight after "code is" / "code:" — catches mixed case like "cRUs7w".
  {
    kind: 'cued',
    re: /\b(?:code|passcode|otp|pin)\b(?:\s+is)?\s*[:\-]?\s*([A-Za-z0-9]{4,10})\b/gi,
    code: (m) => m[1],
    valid: (c) => /\d/.test(c),
  },
];

const MIN_SCORE = 5;

export function cleanText(s) {
  return String(s || '')
    .replace(/\r\n?/g, '\n')
    .replace(/https?:\/\/[^\s<>"')]+/g, ' ') // links carry long numbers (tracking ids)
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, ' ') // email addresses
    .replace(/[  -​  　]/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function lastMatchEnd(text, re) {
  re.lastIndex = 0;
  let end = -1;
  let m;
  while ((m = re.exec(text))) end = m.index + m[0].length;
  return end;
}

function firstMatchIndex(text, re) {
  re.lastIndex = 0;
  const m = re.exec(text);
  return m ? m.index : -1;
}

function score(text, start, end, kind, code) {
  const raw = text.slice(start, end);
  const before = text.slice(Math.max(0, start - 80), start);
  const after = text.slice(end, end + 60);
  let s = 0;

  const kwEnd = lastMatchEnd(before, NEAR);
  if (kwEnd >= 0) {
    const gap = before.length - kwEnd;
    s += gap <= 4 ? 6 : gap <= 20 ? 5 : gap <= 50 ? 3 : 1;
  }

  const kwAfter = firstMatchIndex(after, NEAR);
  if (kwAfter >= 0) s += kwAfter <= 40 ? 4 : 1;

  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const lineEndAt = text.indexOf('\n', end);
  const line = text.slice(lineStart, lineEndAt === -1 ? text.length : lineEndAt).trim();
  if (line === raw) s += 3;

  if (kind === 'digits' || kind === 'split') s += code.length === 6 ? 2 : 1;
  if (kind === 'cued') s += 2;
  // Letters and digits mixed, like D7A4LP2T: few ordinary words or numbers look like that.
  if ((kind === 'alnum' || kind === 'dashed') && /(?:\d.*){2}/.test(code) && /(?:[A-Z].*){2}/.test(code)) s += 1;
  // "... is: D7A4LP2T" / "code: 123456" — the code is what the sentence ends on.
  if (/(?:\bis|:)\s*$/i.test(before)) s += 2;

  if (NOT_CODE_BEFORE.test(before)) s -= 8;
  if (NOT_CODE_AFTER.test(after)) s -= 8;
  if (COPYRIGHT_BEFORE.test(before)) s -= 10;
  if (/^(?:19|20)\d\d$/.test(code)) s -= 4; // looks like a year
  if (/^(\d)\1+$/.test(code) || code === '123456' || code === '1234') s -= 3; // placeholder-ish

  return s;
}

function candidates(text) {
  const found = [];
  for (const p of PATTERNS) {
    p.re.lastIndex = 0;
    let m;
    while ((m = p.re.exec(text))) {
      const code = p.code(m);
      if (p.valid && !p.valid(code)) continue;
      // For "cued" the match includes the cue word; score only the code itself.
      const start = p.kind === 'cued' ? m.index + m[0].lastIndexOf(m[1]) : m.index;
      const end = p.kind === 'cued' ? start + m[1].length : m.index + m[0].length;
      found.push({ kind: p.kind, code, start, end });
    }
  }
  return found;
}

/**
 * @param {{subject?: string, text?: string}} mail
 * @returns {{code: string, where: 'subject'|'body', score: number} | null}
 */
export function findCode({ subject = '', text = '' } = {}) {
  const subj = cleanText(subject);
  const body = cleanText(text).slice(0, 6000);
  if (!GATE.test(subj) && !GATE.test(body.slice(0, 4000))) return null;

  let best = null;
  const sources = [
    { where: 'subject', text: subj, bonus: GATE.test(subj) ? 3 : 0 },
    { where: 'body', text: body, bonus: 0 },
  ];
  for (const src of sources) {
    for (const c of candidates(src.text)) {
      const s = score(src.text, c.start, c.end, c.kind, c.code) + src.bonus;
      if (!best || s > best.score) best = { code: c.code, where: src.where, score: s };
    }
  }
  return best && best.score >= MIN_SCORE ? best : null;
}
