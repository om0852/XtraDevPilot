# Microsoft Edge Add-ons: submission steps

1. Register in Microsoft Partner Center for Edge extensions (free).
2. Upload the same `xtradevpilot-store.zip` (`node scripts/pack-extension.mjs --store`).
3. Availability: public (or hidden, for a private link).
4. Properties: category Developer Tools; privacy policy URL from [listing.md](listing.md); "does not collect personal data".
5. Store listing: name, descriptions and screenshots as for Chrome ([listing.md](listing.md)).
6. Notes for certification: paste the permission justifications and explain how to test (install `npx xtradevpilot`, run `npx xtradevpilot mcp` or the CLI, pair the extension).
7. After approval, give admins `fill-deploy-kit.mjs --store --edge-id <ID>` (Edge update URL `https://edge.microsoft.com/extensionwebstorebase/v1/crx`).
