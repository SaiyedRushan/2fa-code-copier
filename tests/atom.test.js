import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAtom } from '../lib/atom.js';
import { findCode } from '../lib/extract.js';

const FEED = `<?xml version="1.0" encoding="UTF-8"?><feed version="0.3" xmlns="http://purl.org/atom/ns#">
<title>Gmail - Inbox for you@gmail.com</title><tagline>New messages in your Gmail Inbox</tagline><fullcount>2</fullcount>
<link rel="alternate" href="https://mail.google.com/mail/u/0" type="text/html" /><modified>2026-12-10T16:00:05Z</modified>
<entry><title>Verify your login</title><summary>Canada Verify your login Your one-time passcode to log in to your Government of Canada service is: B4N8QX2R This email was sent to you@gmail.com. You received this email because you signed up</summary>
<link rel="alternate" href="https://mail.google.com/mail/u/0?account_id=you@gmail.com&amp;message_id=19a1b2c3d4e5f607&amp;view=conv&amp;extsrc=atom" type="text/html" />
<modified>2026-12-10T16:00:01Z</modified><issued>2026-12-10T16:00:01Z</issued><id>tag:gmail.google.com,2004:1884204084912345678</id>
<author><name>GCKey</name><email>no-reply@gckey.gc.ca</email></author></entry>
<entry><title>Tom &amp; Jerry&#39;s weekly deals</title><summary>Save 20% this week only</summary>
<link rel="alternate" href="https://mail.google.com/mail/u/0?account_id=you@gmail.com&amp;message_id=19a1b2c3d4e5f608&amp;view=conv&amp;extsrc=atom" type="text/html" />
<modified>2026-12-10T15:00:00Z</modified><issued>2026-12-10T15:00:00Z</issued><id>tag:gmail.google.com,2004:1884204084912345000</id>
<author><name>Deals</name><email>deals@example.com</email></author></entry>
</feed>`;

test('parses the Gmail inbox feed', () => {
  const { account, entries } = parseAtom(FEED);
  assert.equal(account, 'you@gmail.com');
  assert.equal(entries.length, 2);
  const [gc, deals] = entries;
  assert.equal(gc.id, '1884204084912345678');
  assert.equal(gc.subject, 'Verify your login');
  assert.equal(gc.fromName, 'GCKey');
  assert.equal(gc.fromAddress, 'no-reply@gckey.gc.ca');
  assert.equal(gc.issued, Date.parse('2026-12-10T16:00:01Z'));
  assert.match(gc.link, /&message_id=19a1b2c3d4e5f607&/);
  assert.equal(deals.subject, "Tom & Jerry's weekly deals");
  assert.equal(findCode({ subject: gc.subject, text: gc.snippet })?.code, 'B4N8QX2R');
  assert.equal(findCode({ subject: deals.subject, text: deals.snippet }), null);
});

test('a page that is not a feed has no account', () => {
  assert.equal(parseAtom('<html><title>Sign in - Google Accounts</title></html>').account, null);
});
