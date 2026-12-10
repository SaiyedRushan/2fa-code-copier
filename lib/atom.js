// Reads Gmail's inbox feed (mail.google.com/mail/u/<account>/feed/atom).
// The feed works with the Gmail session already in the Chrome profile, so no Google sign-in
// window is needed. It lists up to 20 unread inbox emails with the subject, sender and the
// first ~200 characters of the body. Regex parsing because the service worker has no DOMParser.

import { decodeEntities } from './mime.js';

function tag(xml, name) {
  const m = xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
  return m ? decodeEntities(m[1]).trim() : '';
}

/**
 * @returns {{ account: string|null, entries: Array<{id, subject, snippet, fromName, fromAddress, issued, link}> }}
 */
export function parseAtom(xml) {
  const text = String(xml || '');
  const feedTitle = tag(text.replace(/<entry>[\s\S]*$/, ''), 'title');
  const account = (feedTitle.match(/ for (\S+@\S+)$/) || [])[1] || null;

  const entries = [...text.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(([, e]) => {
    const author = (e.match(/<author>([\s\S]*?)<\/author>/) || [])[1] || '';
    const fromAddress = tag(author, 'email');
    const link = decodeEntities((e.match(/<link[^>]*href="([^"]*)"/) || [])[1] || '');
    return {
      id: tag(e, 'id').split(':').pop(),
      subject: tag(e, 'title'),
      snippet: tag(e, 'summary'),
      fromName: tag(author, 'name') || fromAddress,
      fromAddress,
      issued: Date.parse(tag(e, 'issued')) || 0,
      link,
    };
  });
  return { account, entries };
}
