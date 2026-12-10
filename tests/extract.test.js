import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findCode } from '../lib/extract.js';
import { htmlToText, readMessage, parseFrom, decodeEncodedWords } from '../lib/mime.js';

const code = (subject, text) => findCode({ subject, text })?.code ?? null;

test('finds codes in common sign-in emails', () => {
  const cases = [
    ['Verify your email', 'Hi Sam,\nYour verification code is: 482917\nIt expires in 10 minutes.', '482917'],
    ['482917 is your Slack confirmation code', 'Confirm your email address. Your confirmation code is below.', '482917'],
    ['Slack confirmation code: 7ZT-NWQ', 'Your confirmation code is below — enter it in your open browser window.\n\n7ZT-NWQ', '7ZTNWQ'],
    ['Your Microsoft account security code', 'Please use the following security code for the Microsoft account ru**@gmail.com.\nSecurity code: 4829\nIf you don\'t recognize the Microsoft account, you can click here to remove your email address from that account.', '4829'],
    ['[GitHub] Please verify your device', 'Hey octocat!\nA sign in attempt requires further verification because we did not recognize your device.\nVerification code: 30491877\nIf you did not attempt to sign in to GitHub, please change your password immediately.', '30491877'],
    ['Sign in to Notion', 'Enter this code to sign in\n\n583 201\n\nThis code expires in 15 minutes. © 2026 Notion Labs', '583201'],
    ['Your one-time passcode', 'Your OTP is 9134. Do not share it with anyone. Call 1-800-555-1234 for help.', '9134'],
    ['Google verification code', 'G-662418 is your Google verification code.', '662418'],
    ['Login code', 'Your login code is K7Q2MX. Order #449201 was not affected.', 'K7Q2MX'],
    ['Your temporary login code', 'Your temporary login code is cRUs7w', 'cRUs7w'],
    ['Apple ID verification', 'Dear Sam,\nYour verification code is:\n\n640 913\n\nEnter this code in Safari to verify your email address.', '640913'],
    // GC Key (Government of Canada): 8 characters, letters and digits, on its own line.
    ['Verify your login', 'Verify your login\nYour one-time passcode to log in to your Government of Canada service is:\n\nB4N8QX2R\n\nThis email was sent to you@gmail.com.\nYou received this email because you signed up for a Government of Canada login account.', 'B4N8QX2R'],
    // The same email as Gmail's 200-character preview: no line breaks.
    ['Verify your login', 'Canada Verify your login Your one-time passcode to log in to your Government of Canada service is: B4N8QX2R This email was sent to you@gmail.com. You received this email because you signed up', 'B4N8QX2R'],
    ['Your code', 'Your verification code is 4829173', '4829173'],
    ['Sign in', 'Use 12345678 to sign in. It expires in 10 minutes.', '12345678'],
  ];
  for (const [subject, text, expected] of cases) {
    assert.equal(code(subject, text), expected, `subject: ${subject}`);
  }
});

test('ignores emails that only look like they have a code', () => {
  const cases = [
    ['Order #123456 confirmed', 'Thanks for your order. Order number: 784512. Total: $45.99. Use code SAVE10 for 10% off your next order.'],
    ['Your weekly summary', 'You had 4821 views this week. See you in 2026!'],
    ['Meeting tomorrow', 'Can we meet at 10:30 on 2026-12-11? Room 4401.'],
    ['Your card statement', 'Your card ending in 4821 has a new statement. Account number 99231877.'],
    ['Black Friday', 'Use promo code BF2026X at checkout to get 25% off. Sign in to your account to see your offers.'],
    ['Shipping update', 'Your package is on its way. Tracking number 92837465. Delivered to 1200 Main Street.'],
  ];
  for (const [subject, text] of cases) {
    assert.equal(code(subject, text), null, `subject: ${subject}`);
  }
});

test('strips html into readable lines', () => {
  const html = '<html><head><style>.x{color:#FF5733}</style></head><body><table><tr><td>Your code</td></tr><tr><td><b>482&nbsp;917</b></td></tr></table><a href="https://x.com/?t=99999999">Help</a></body></html>';
  const text = htmlToText(html);
  assert.match(text, /Your code/);
  assert.equal(code('Your verification code', text), '482917');
});

test('reads a Gmail API message', () => {
  const b64 = (s) => Buffer.from(s, 'utf8').toString('base64url');
  const msg = {
    snippet: 'Your code is 551204',
    payload: {
      mimeType: 'multipart/alternative',
      headers: [
        { name: 'Subject', value: '=?UTF-8?B?' + Buffer.from('Your sign-in code ✓').toString('base64') + '?=' },
        { name: 'From', value: '"Acme Security" <no-reply@acme.com>' },
      ],
      parts: [
        { mimeType: 'text/plain', headers: [{ name: 'Content-Type', value: 'text/plain; charset="UTF-8"' }], body: { data: b64('Your sign-in code is 551204') } },
        { mimeType: 'text/html', headers: [], body: { data: b64('<p>Your sign-in code is <b>551204</b></p>') } },
      ],
    },
  };
  const m = readMessage(msg);
  assert.equal(m.subject, 'Your sign-in code ✓');
  assert.equal(m.fromName, 'Acme Security');
  assert.equal(m.fromAddress, 'no-reply@acme.com');
  assert.match(m.plain, /551204/);
  assert.match(m.htmlText, /551204/);
  assert.equal(findCode({ subject: m.subject, text: m.plain }).code, '551204');
});

test('parses From headers', () => {
  assert.deepEqual(parseFrom('Slack <no-reply@slack.com>'), { name: 'Slack', address: 'no-reply@slack.com' });
  assert.deepEqual(parseFrom('no-reply@slack.com'), { name: 'no-reply@slack.com', address: 'no-reply@slack.com' });
  assert.equal(decodeEncodedWords('plain'), 'plain');
});
