import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findCode } from '../lib/extract.js';

// Short messages with no subject, like a text forwarded to Gmail or a one-line email.
const code = (text) => findCode({ subject: '', text })?.code ?? null;

test('finds codes in typical sign-in texts', () => {
  const cases = [
    ['G-662418 is your Google verification code.', '662418'],
    ['Your Uber code: 4821. Never share this code.', '4821'],
    ['<#> 552 019 is your WhatsApp code. Don\'t share it. 4sgLq1p5sV6', '552019'],
    ['Your TD verification code is 83920157. It expires in 5 minutes. Msg&data rates may apply.', '83920157'],
    ['Use 291044 to sign in to Instagram. We will never ask you for this code.', '291044'],
    ['Amazon: Your one-time password is 718236. Don\'t share it with anyone.', '718236'],
    ['Your Rogers security code is K7Q2MX', 'K7Q2MX'],
  ];
  for (const [text, expected] of cases) assert.equal(code(text), expected, text);
});

test('ignores texts that only have numbers in them', () => {
  const cases = [
    'Your order 784512 has shipped and arrives Friday.',
    'Reminder: your appointment is on 12/14 at 3:30 PM. Reply C to confirm or call 807-555-1234.',
    'Hey, can you send me 2500 by tomorrow?',
    'Your package was delivered to 1200 Main Street at 4:12 PM.',
  ];
  for (const text of cases) assert.equal(code(text), null, text);
});
