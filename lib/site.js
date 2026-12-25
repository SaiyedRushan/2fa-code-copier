// Decides whether a code may be pasted into a site without a press.
// A page with a code box could ask another service to email you a code (a password reset, say) and
// wait for it to be pasted in. So a code is only pasted by itself when the email came from the site
// that's asking for it. Everywhere else the person presses "Paste it here".

// Second-level names that are public under a country ending: anyone can register under .com.au, .gouv.fr.
// Anything of 3 letters or fewer is treated as one too (see below).
const LONG_SUFFIXES = new Set(['gouv', 'asso', 'firm', 'info', 'name', 'govt', 'school', 'iwi', 'maori', 'press', 'store', 'shop', 'blog', 'tourism', 'medecin', 'priv', 'conf', 'police']);

// Hosts where every customer gets a subdomain, so two subdomains are two different owners.
const SHARED_HOSTS = new Set([
  'github.io', 'gitlab.io', 'pages.dev', 'workers.dev', 'vercel.app', 'netlify.app', 'web.app', 'firebaseapp.com', 'herokuapp.com',
  'onrender.com', 'fly.dev', 'up.railway.app', 'azurewebsites.net', 'cloudfront.net', 'amazonaws.com', 'appspot.com', 'run.app',
  'myshopify.com', 'wixsite.com', 'weebly.com', 'wordpress.com', 'blogspot.com', 'squarespace.com', 'webflow.io', 'framer.app',
  'notion.site', 'replit.app', 'repl.co', 'glitch.me', 'surge.sh', 'ngrok.io', 'ngrok.app', 'ngrok-free.app', 'trycloudflare.com',
  'googleusercontent.com', 'zendesk.com', 'atlassian.net', 'substack.com', 'tumblr.com', 'carrd.co', 'bubbleapps.io', 'uk.com', 'us.com', 'eu.com',
]);

const clean = (host) => String(host || '').toLowerCase().replace(/^\.+|\.+$/g, '');

export const senderDomain = (address) => clean(String(address || '').split('@')[1]);

// The part of a host name one owner controls: "accounts.google.com" gives "google.com".
// When unsure it keeps more of the name, which only means the person has to press the button.
export function ownerDomain(host) {
  const parts = clean(host).split('.');
  if (parts.length < 2 || parts.some((p) => !p) || /^\d+$/.test(parts.at(-1))) return '';
  for (let i = 0; i < parts.length; i++) {
    if (SHARED_HOSTS.has(parts.slice(i).join('.'))) return i > 0 ? parts.slice(i - 1).join('.') : '';
  }
  const [second, tld] = parts.slice(-2);
  const publicSecond = tld.length === 2 && (second.length <= 3 || LONG_SUFFIXES.has(second));
  return publicSecond && parts.length > 2 ? parts.slice(-3).join('.') : parts.slice(-2).join('.');
}

export function sameOwner(host, sender) {
  const owner = ownerDomain(host);
  return !!owner && owner === ownerDomain(sender);
}

// box: { host, secure } of the frame with the code box. remembered: { [site]: [sender domains] },
// the pairs the person has already pasted by pressing the button.
export function mayPasteByItself(box, fromAddress, remembered = {}) {
  const from = senderDomain(fromAddress);
  if (!box?.host || !box.secure || !from) return false;
  return sameOwner(box.host, from) || (Object.hasOwn(remembered, box.host) && remembered[box.host].includes(from));
}
