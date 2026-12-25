import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mayPasteByItself, ownerDomain, sameOwner, senderDomain } from '../lib/site.js';

test('finds the part of a host one owner controls', () => {
  assert.equal(ownerDomain('accounts.google.com'), 'google.com');
  assert.equal(ownerDomain('GitHub.com.'), 'github.com');
  assert.equal(ownerDomain('login.bank.com.au'), 'bank.com.au');
  assert.equal(ownerDomain('impots.gouv.fr'), 'impots.gouv.fr');
  assert.equal(ownerDomain('someone.github.io'), 'someone.github.io');
  assert.equal(ownerDomain('github.io'), '');
  assert.equal(ownerDomain('localhost'), '');
  assert.equal(ownerDomain('192.168.0.1'), '');
  assert.equal(ownerDomain(''), '');
});

test('same owner: subdomains on either side are fine', () => {
  assert.ok(sameOwner('auth.openai.com', 'tm.openai.com'));
  assert.ok(sameOwner('github.com', 'github.com'));
  assert.ok(sameOwner('www.bank.co.uk', 'mail.bank.co.uk'));
});

test('different owner: lookalikes and shared endings are refused', () => {
  assert.ok(!sameOwner('github.com.evil.com', 'github.com'));
  assert.ok(!sameOwner('github.xyz', 'github.com'));
  assert.ok(!sameOwner('notgithub.com', 'github.com'));
  assert.ok(!sameOwner('evil.com.au', 'bank.com.au'));
  assert.ok(!sameOwner('evil.gouv.fr', 'impots.gouv.fr'));
  assert.ok(!sameOwner('evil.vercel.app', 'shop.vercel.app'));
});

test('sender domain', () => {
  assert.equal(senderDomain('No-Reply@GitHub.com'), 'github.com');
  assert.equal(senderDomain(''), '');
  assert.equal(senderDomain(undefined), '');
});

test('pastes by itself only on the sender\'s own site or a remembered one', () => {
  const box = { host: 'claude.ai', secure: true };
  const from = 'no-reply@mail.anthropic.com';
  assert.ok(!mayPasteByItself(box, from));
  assert.ok(mayPasteByItself(box, from, { 'claude.ai': ['mail.anthropic.com'] }));
  assert.ok(!mayPasteByItself({ host: 'evil.com', secure: true }, from, { 'claude.ai': ['mail.anthropic.com'] }));
  assert.ok(!mayPasteByItself({ host: 'constructor', secure: true }, from, {}));
  assert.ok(mayPasteByItself({ host: 'github.com', secure: true }, 'noreply@github.com'));
  assert.ok(!mayPasteByItself({ host: 'github.com', secure: false }, 'noreply@github.com'), 'not over plain http');
  assert.ok(!mayPasteByItself({ host: 'github.com', secure: true }, ''));
  assert.ok(!mayPasteByItself(null, 'noreply@github.com'));
});
