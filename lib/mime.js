// Turns a Gmail API message (format=full) into { subject, from, plain, html }.
// No DOM here: the service worker has no DOMParser, so HTML is stripped with regexes.

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', zwnj: '', zwj: '', shy: '' };

export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : all;
    }
    const v = ENTITIES[e.toLowerCase()];
    return v === undefined ? all : v;
  });
}

export function htmlToText(html) {
  return decodeEntities(
    String(html || '')
      .replace(/<(style|script|head|title|noscript)\b[\s\S]*?<\/\1\s*>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(?:br|hr)\b[^>]*>/gi, '\n')
      .replace(/<\/?(?:p|div|tr|table|tbody|thead|h[1-6]|li|ul|ol|blockquote|section|article|header|footer|center)\b[^>]*>/gi, '\n')
      .replace(/<\/t[dh]\s*>/gi, ' ')
      .replace(/<[^>]+>/g, ''),
  );
}

function base64UrlToBytes(data) {
  const b64 = data.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function decodeBody(data, charset) {
  const bytes = base64UrlToBytes(data);
  try {
    return new TextDecoder(charset || 'utf-8').decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

function header(headers, name) {
  const h = (headers || []).find((x) => x.name.toLowerCase() === name.toLowerCase());
  return h ? decodeEncodedWords(h.value) : '';
}

// RFC 2047 "=?UTF-8?B?...?=" words, in case a header arrives still encoded.
export function decodeEncodedWords(value) {
  return String(value || '')
    .replace(/\?=\s+=\?/g, '?==?')
    .replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=/gi, (all, charset, enc, text) => {
      try {
        let bytes;
        if (enc.toLowerCase() === 'b') {
          const bin = atob(text);
          bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
        } else {
          const s = text.replace(/_/g, ' ').replace(/=([0-9a-f]{2})/gi, (m, h) => String.fromCharCode(parseInt(h, 16)));
          bytes = Uint8Array.from(s, (c) => c.charCodeAt(0));
        }
        return new TextDecoder(charset).decode(bytes);
      } catch {
        return all;
      }
    });
}

export function parseFrom(from) {
  const s = String(from || '').trim();
  const m = s.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  if (m) return { name: m[1].trim() || m[2].trim(), address: m[2].trim() };
  return { name: s, address: s };
}

function walk(part, out) {
  if (!part) return;
  const type = (part.mimeType || '').toLowerCase();
  if (part.parts) part.parts.forEach((p) => walk(p, out));
  if (part.filename) return; // attachment
  const data = part.body && part.body.data;
  if (!data) return;
  const contentType = header(part.headers, 'Content-Type');
  const charset = (contentType.match(/charset="?([^";\s]+)"?/i) || [])[1];
  if (type === 'text/plain') out.plain.push(decodeBody(data, charset));
  else if (type === 'text/html') out.html.push(decodeBody(data, charset));
}

export function readMessage(msg) {
  const payload = msg.payload || {};
  const out = { plain: [], html: [] };
  walk(payload, out);
  const from = parseFrom(header(payload.headers, 'From'));
  return {
    subject: header(payload.headers, 'Subject'),
    fromName: from.name,
    fromAddress: from.address,
    snippet: decodeEntities(msg.snippet || ''),
    plain: out.plain.join('\n\n'),
    htmlText: htmlToText(out.html.join('\n\n')),
  };
}
