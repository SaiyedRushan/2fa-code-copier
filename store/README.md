# Chrome Web Store listing

Images for the listing, made from the HTML in `src/` with headless Chrome (1280x800 screenshots, 440x280 small tile, no alpha channel):

```sh
CH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
"$CH" --headless=new --hide-scrollbars --force-device-scale-factor=1 --user-data-dir="$(mktemp -d)" \
  --window-size=1280,800 --virtual-time-budget=5000 --screenshot="$PWD/shot1-card.png" "file://$PWD/src/shot1-card.html"
```

Then flatten to RGB (the store rejects PNGs with an alpha channel): `python3 -c "from PIL import Image; Image.open('shot1-card.png').convert('RGB').save('shot1-card.png')"`.

Listing settings: category Productivity > Tools, English (United States), official URL manymin.app, homepage https://manymin.app/2fa-code-copier/, support https://github.com/SaiyedRushan/2fa-code-copier/issues, free, public, all regions.

Privacy tab: declares personally identifiable information (the account addresses it saves), authentication information (codes and Google tokens), personal communications (emails it reads) and website content (input labels). The Chrome Web Store asks for local-only handling to be declared too. Each permission's reason is written to match the code; keep them in step when the code changes.
