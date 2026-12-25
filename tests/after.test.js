import { test } from 'node:test';
import assert from 'node:assert/strict';
import { afterCopyText, changeWords, changesEmail, pastWords } from '../lib/after.js';

test('says nothing when both options are off', () => {
  const off = { markRead: false, trash: false };
  assert.equal(changesEmail(off), false);
  assert.equal(afterCopyText(off), null);
  assert.equal(changeWords(off), '');
  assert.equal(pastWords(off), '');
  assert.equal(changesEmail(undefined), false);
});

test('words for each option and for both', () => {
  assert.equal(afterCopyText({ markRead: true }), 'marks this email as read');
  assert.equal(afterCopyText({ trash: true }), 'moves this email to Trash');
  assert.equal(afterCopyText({ markRead: true, trash: true }), 'marks this email as read and moves it to Trash');
  assert.equal(changeWords({ markRead: true, trash: true }), 'mark emails as read and move them to Trash');
  assert.equal(pastWords({ markRead: true, trash: true }), 'marked as read and moved to Trash');
  assert.equal(pastWords({ markRead: true, trash: true }, 'or'), 'marked as read or moved to Trash');
  assert.equal(pastWords({ trash: true }), 'moved to Trash');
});
