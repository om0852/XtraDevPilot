#!/usr/bin/env node
// Store screenshots (trust pack 6.3): renders 1280x800 PNGs of the popup and the website through
// XtraDevPilot itself. Needs a running bridge and the extension connected.
//   node scripts/store-assets.mjs [--site https://...] [--out store/screenshots]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BridgeClient } from '../cli/bridge-client.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; };
const OUT = path.resolve(arg('out', path.join(ROOT, 'store', 'screenshots')));
const SITE = arg('site', 'https://github.com/om0852/XtraDevPilot');

const client = new BridgeClient(parseInt(process.env.XTRADEVPILOT_PORT, 10) || 42819);
await client.connect();
fs.mkdirSync(OUT, { recursive: true });
const shots = [];
const browsers = await client.call('LIST_BROWSERS', {}).catch(() => null);
const info = (Array.isArray(browsers) ? browsers : (browsers && browsers.browsers) || []).find((b) => b && (b.extensionId || (b.meta && b.meta.extensionId)));
if (info && !info.extensionId) info.extensionId = info.meta.extensionId;
const pages = [['site', SITE]];
if (info && info.extensionId) pages.unshift(['popup', `chrome-extension://${info.extensionId}/popup.html`]);
for (const [name, url] of pages) {
  const tab = await client.call('OPEN_TAB', { url, background: true });
  try {
    await client.call('SET_VIEWPORT_SIZE', { tabId: tab.tabId, width: 1280, height: 800 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 1500));
    const dataUrl = await client.call('CAPTURE_SCREENSHOT', { tabId: tab.tabId }, 30000);
    const b64 = String(dataUrl.dataUrl || dataUrl).replace(/^data:image\/\w+;base64,/, '');
    const file = path.join(OUT, `${name}-1280x800.png`);
    fs.writeFileSync(file, Buffer.from(b64, 'base64'));
    shots.push(file);
  } finally {
    await client.call('CLOSE_TAB', { tabId: tab.tabId }).catch(() => {});
  }
}
console.log(`Wrote:\n  ${shots.join('\n  ')}`);
process.exit(0);
