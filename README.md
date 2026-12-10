# 2FA Code Copier for Gmail

A Chrome extension. When an email with a sign-in code reaches your Gmail, it copies the code to your clipboard, plays a short sound, and shows a card on the page you're on with the code, who sent it, which of your accounts it went to, and the subject.

Website: https://manymin.app/2fa-code-copier/

## What it does with your email

This is the question most people ask first, so here is the whole answer.

- **Everything runs inside Chrome on your computer.** There is no server of ours. The extension talks to Google (Gmail and Google sign-in) and nobody else: no analytics, no ads, no tracking.
- **It reads only what it needs.** It looks at emails that arrive while it's running, and only looks for a code in ones received in the last 10 minutes. It can't send, delete or change anything in your Gmail.
- **It keeps almost nothing.** The codes it found (with the sender, account and subject) stay in memory for up to an hour and are erased when Chrome quits. Sign-in tokens are also memory only. What it saves: the email addresses of the accounts you added, the IDs of the last 300 emails it checked in each one (so it doesn't check them twice), and your two settings. It never saves the text of your emails.
- **On other websites**, a small script looks at the input boxes on the page (their names and labels, never what you type) so it can check faster when a site asks for a code, and draws the code card. Nothing from the page is saved or sent.
- **Removing an account** asks Google to cancel the extension's access. Removing the extension deletes everything it saved.

You don't have to take this on trust: all of the code is in this repository. `background.js` is everything that talks to Google; `content.js` is everything that runs on web pages. The full privacy policy is at https://manymin.app/2fa-code-copier/privacy.

## Two ways to connect a Gmail account

**Already signed in to Gmail (no sign-in window).** "Add accounts already signed in to Gmail" adds every Gmail account signed in to that Chrome profile. It reads Gmail's inbox feed using the session the profile already has, so Google never asks for permission and never shows a warning. The feed only has unread inbox emails, and only the subject and the first 200 characters of each, so a code further down an email can be missed.

**Google sign-in.** "Add an account with Google sign-in" opens Google's own sign-in window and uses the Gmail API with read-only access (`gmail.readonly`), so it reads the whole email. Google shows a "hasn't verified this app" page the first time: verification for apps that read Gmail needs a paid security assessment every year, which this free project doesn't have. Press Continue.

An account added the first way can be switched to the second by adding it again with Google sign-in.

## What happens when a code arrives

1. The code is copied to your clipboard (you can switch this off).
2. A two-note sound plays (this can be switched off too).
3. A card appears in the top right of the page you're on. Copy the code from it, open the email in Gmail, or close it; it goes by itself after 45 seconds.

If Chrome isn't the app in front, you also get a notification from your computer. The toolbar popup lists the codes from the last hour. "Show a test code" runs the whole thing with a made-up code so you can see it work.

It checks every 30 seconds, and every 3 seconds while the page you're on has a box for a code, for up to 5 minutes.

## Codes it finds

Codes of 4 to 8 digits, including "123 456" and "123-456", and codes that mix capital letters and digits, like `B4N8QX2R` or `7ZT-NWQ`. It picks the one next to words like "code", "verification" or "sign in", and ignores order numbers, prices, years and phone numbers. See `lib/extract.js` and the tests in `tests/`.

## Install

From the Chrome Web Store (link on the website once it's approved), or from a folder:

1. Download the zip from https://manymin.app/download/2fa-code-copier and unzip it, or clone this repository.
2. Open `chrome://extensions` and switch on **Developer mode** (top right).
3. Press **Load unpacked** and choose the folder.
4. Pin the extension, open it and add your Gmail accounts.

## Develop

No build step and no dependencies. Load the folder as above, and run the tests with:

```sh
npm test
```

| File | What it does |
| --- | --- |
| `background.js` | Google sign-in, checking Gmail, copying, the sound, the card and notifications |
| `lib/extract.js` | Finds the code in an email (scores every candidate by how close it is to words like "code") |
| `lib/mime.js` | Turns a Gmail API message into subject, sender and plain text |
| `lib/atom.js` | Reads Gmail's inbox feed, for the no-sign-in method |
| `content.js` | Runs on web pages: spots code boxes, draws the card |
| `offscreen.html`, `offscreen.js` | Hidden page that writes to the clipboard and plays the sound |
| `popup.*` | The toolbar popup |

### Using your own Google project

The Google sign-in method uses the OAuth client in `config.js`, which belongs to this project's Google Cloud project and only accepts the extension ID `nopbpecfeifnkpimbpanbedngdmjphnl` (fixed by the `key` in `manifest.json`). To run your own copy with a different ID, make a Google Cloud project with the Gmail API turned on and an OAuth client of type "Web application" whose redirect URI is `https://<your extension id>.chromiumapp.org/`, and put its client ID in `config.js`. The no-sign-in method needs none of this.

## Maintainer notes

- The Google Cloud project is published but unverified, so Google allows up to 100 accounts in total for the Google sign-in method. The homepage and privacy policy it requires live at https://manymin.app/2fa-code-copier/ and .../privacy. Don't upload a logo on the Branding page: that forces Google verification.
- **Release:** bump `version` in `manifest.json`, run `scripts/package.sh`, then deploy the website. The script builds `release/2FA-Code-Copier.zip` (the website download, keeps the manifest `key`) and `release/2FA-Code-Copier-webstore.zip` (no `key` and no key file; upload it to the existing Web Store item, which already has this ID), and copies the download into the website's `site/files/`.
- The private key that fixes the ID is kept outside this folder, at `~/.config/2fa-code-copier/extension-key.pem`: Chrome warns about any key file inside a folder loaded with "Load unpacked", and it must never be committed. It's only needed to make a new Web Store item or a signed .crx with the same ID.

## Licence

MIT. See `LICENSE`.
