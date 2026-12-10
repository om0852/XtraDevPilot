# Chrome Web Store: submission steps

1. Register a developer account at the Chrome Web Store Developer Dashboard (one-time $5 fee, paid by the owner).
2. Build the store package: `node scripts/pack-extension.mjs --store` gives `xtradevpilot-store.zip` (the `"key"` field is removed; the store assigns the ID).
3. New item, upload the zip.
4. Store listing: copy from [listing.md](listing.md); upload the screenshots from `store/screenshots/` (1280×800, made by `node scripts/store-assets.mjs`) and the 128 px icon from `extension/icons/`.
5. Privacy tab: single purpose, permission justifications and "remote code: no" from [listing.md](listing.md); privacy policy URL; certify the data-use statements (no data collected).
6. Submit for review. Expect extra review time because of `debugger` and `userScripts`.
7. After approval, the ID is fixed: give admins `fill-deploy-kit.mjs --store --chrome-id <ID>`.
