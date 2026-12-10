#!/bin/bash
# Builds the two zips in release/:
#   2FA-Code-Copier.zip            the download on manymin.app. Has a "2FA Code Copier" folder for
#                                  Chrome's "Load unpacked". Keeps the manifest "key", so the ID stays
#                                  nopbpecfeifnkpimbpanbedngdmjphnl and Google sign-in works.
#   2FA-Code-Copier-webstore.zip   for the Chrome Web Store. No "key" in the manifest and no key file:
#                                  the store item already exists with this ID, so updates don't need one.
# The private key is kept outside this folder (~/.config/2fa-code-copier/extension-key.pem), because
# Chrome warns about any key file inside a folder loaded with "Load unpacked".
# Then copies the download zip into ../manymin/site/files/ (deploy manymin to publish it).
set -euo pipefail
cd "$(dirname "$0")/.."
VERSION=$(node -p "require('./manifest.json').version")
FILES=(manifest.json config.js background.js content.js offscreen.html offscreen.js popup.html popup.css popup.js lib icons)
OUT="$PWD/release"
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT
rm -rf "$OUT" && mkdir -p "$OUT"

# Download zip
mkdir -p "$STAGE/dl/2FA Code Copier"
cp -R "${FILES[@]}" "$STAGE/dl/2FA Code Copier/"
(cd "$STAGE/dl" && zip -qrX "$OUT/2FA-Code-Copier.zip" "2FA Code Copier" -x '*.DS_Store')

# Web Store zip
mkdir -p "$STAGE/ws"
cp -R "${FILES[@]}" "$STAGE/ws/"
node -e "const f='$STAGE/ws/manifest.json',m=require(f);delete m.key;require('fs').writeFileSync(f,JSON.stringify(m,null,2)+'\n')"
(cd "$STAGE/ws" && zip -qrX "$OUT/2FA-Code-Copier-webstore.zip" . -x '*.DS_Store')

SITE="../manymin/site/files"
if [ -d ../manymin/site ]; then mkdir -p "$SITE" && cp "$OUT/2FA-Code-Copier.zip" "$SITE/"; fi
echo "Version $VERSION"
ls -l "$OUT"
