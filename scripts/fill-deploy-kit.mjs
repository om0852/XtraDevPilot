#!/usr/bin/env node
// Build a customer's fleet kit from the templates in deploy/ (Phase 2 design 6.6, 6.8 M9,
// 6.9 item 7). One source of truth, deploy/chrome/managed-policy.example.json (or --policy),
// becomes the Windows .reg, the macOS .mobileconfig and the Linux policy JSON.
//
//   node scripts/fill-deploy-kit.mjs --id <extensionId> --update-url <https://.../update.xml>
//     [--crx-url <https://.../xtradevpilot.crx>] [--policy <policy.json>] --out <dir>
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const core = require('../extension/policy-core.js');
const SCHEMA = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'managed_schema.json'), 'utf8'));
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

export class KitError extends Error {}

/** Check a policy document's value types against the Chrome managed schema. */
export function checkTypes(value, schema, where = 'policy') {
  const t = schema.type;
  if (t === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new KitError(`${where}: must be an object`);
    for (const [k, v] of Object.entries(value)) {
      if (!schema.properties[k]) throw new KitError(`${where}.${k}: not in managed_schema.json`);
      checkTypes(v, schema.properties[k], `${where}.${k}`);
    }
  } else if (t === 'array') {
    if (!Array.isArray(value)) throw new KitError(`${where}: must be a list`);
    value.forEach((v, i) => checkTypes(v, schema.items, `${where}[${i}]`));
  } else if (t === 'integer') {
    if (!Number.isInteger(value)) throw new KitError(`${where}: must be an integer`);
  } else if (t === 'boolean' || t === 'string' || t === 'number') {
    if (typeof value !== (t === 'integer' ? 'number' : t)) throw new KitError(`${where}: must be a ${t}`);
  }
}

// ---- Windows registry (.reg): objects are subkeys, arrays are subkeys with values 1, 2, ...
const regStr = (s) => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
const dword = (n) => 'dword:' + (n >>> 0).toString(16).padStart(8, '0');
function regValue(v) {
  if (typeof v === 'boolean') return dword(v ? 1 : 0);
  if (Number.isInteger(v)) return dword(v);
  return regStr(v);
}
function regKeys(key, value, out) {
  const scalars = [];
  const children = [];
  for (const [k, v] of Object.entries(value)) {
    if (Array.isArray(v)) children.push([`${key}\\${k}`, Object.fromEntries(v.map((x, i) => [String(i + 1), x]))]);
    else if (v && typeof v === 'object') children.push([`${key}\\${k}`, v]);
    else scalars.push(`${regStr(k)}=${regValue(v)}`);
  }
  out.push(`[${key}]`, ...scalars, '');
  for (const [k, v] of children) regKeys(k, v, out);
}
export function toReg(id, extensionSettings, policy) {
  const out = ['Windows Registry Editor Version 5.00', ''];
  out.push('[HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Google\\Chrome]', `"ExtensionSettings"=${regStr(JSON.stringify(extensionSettings))}`, '');
  regKeys(`HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Google\\Chrome\\3rdparty\\extensions\\${id}\\policy`, policy, out);
  return out.join('\r\n');
}

// ---- macOS configuration profile: two payloads (Chrome's ExtensionSettings, the extension policy)
const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function plist(v, ind = '') {
  if (Array.isArray(v)) return `${ind}<array>\n${v.map((x) => plist(x, ind + '  ')).join('\n')}\n${ind}</array>`;
  if (v && typeof v === 'object') return `${ind}<dict>\n${Object.entries(v).map(([k, x]) => `${ind}  <key>${xml(k)}</key>\n${plist(x, ind + '  ')}`).join('\n')}\n${ind}</dict>`;
  if (typeof v === 'boolean') return `${ind}<${v}/>`;
  if (Number.isInteger(v)) return `${ind}<integer>${v}</integer>`;
  return `${ind}<string>${xml(v)}</string>`;
}
const uuid = () => crypto.randomUUID().toUpperCase();
// Custom preference payloads go through com.apple.ManagedClient.preferences with a Forced
// mcx_preference_settings dictionary per domain (review #2).
export function toMobileconfig(id, extensionSettings, policy) {
  const payload = (domain, settings, name) => ({
    PayloadType: 'com.apple.ManagedClient.preferences', PayloadIdentifier: `com.xtradevpilot.${name}.${id}`, PayloadUUID: uuid(), PayloadVersion: 1, PayloadDisplayName: name,
    PayloadContent: { [domain]: { Forced: [{ mcx_preference_settings: settings }] } }
  });
  const profile = {
    PayloadType: 'Configuration', PayloadVersion: 1, PayloadIdentifier: `com.xtradevpilot.profile.${id}`, PayloadUUID: uuid(),
    PayloadDisplayName: 'XtraDevPilot for Chrome', PayloadScope: 'System',
    PayloadContent: [
      payload('com.google.Chrome', { ExtensionSettings: extensionSettings }, 'chrome-extension-settings'),
      payload(`com.google.Chrome.extensions.${id}`, policy, 'xtradevpilot-policy')
    ]
  };
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n${plist(profile)}\n</plist>\n`;
}

export function fillKit({ id, updateUrl, crxUrl, policyFile, out }) {
  if (!/^[a-p]{32}$/.test(id || '')) throw new KitError('--id must be a 32-letter Chrome extension id (a-p)');
  if (!/^https:\/\//.test(updateUrl || '')) throw new KitError('--update-url must be an https:// URL (your update.xml)');
  if (crxUrl && !/^https:\/\//.test(crxUrl)) throw new KitError('--crx-url must be an https:// URL');
  if (!out) throw new KitError('--out is required');
  const policyPath = policyFile ? path.resolve(policyFile) : path.join(ROOT, 'deploy', 'chrome', 'managed-policy.example.json');
  const policy = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
  checkTypes(policy, SCHEMA);
  core.compile(policy, `managed:${id}`); // throws [POLICY_INVALID] ...
  // Replacer functions (no $& surprises); XML-escaped values for update.xml (review #12).
  const xmlAttr = (v) => String(v).replace(/&/g, '&amp;').replace(/'/g, '&apos;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const fillWith = (esc) => (s) => s.replace(/__EXTENSION_ID__/g, () => id).replace(/__UPDATE_URL__/g, () => esc(updateUrl))
    .replace(/__CRX_URL__/g, () => esc(crxUrl || 'https://REPLACE-ME/xtradevpilot.crx')).replace(/__VERSION__/g, () => VERSION);
  const fill = fillWith((v) => v);
  const fillXml = fillWith(xmlAttr);
  const extensionSettings = JSON.parse(fill(fs.readFileSync(path.join(ROOT, 'deploy', 'chrome', 'extension-settings.json'), 'utf8')));
  fs.mkdirSync(path.join(out, 'linux'), { recursive: true });
  const files = {
    'extension-settings.json': JSON.stringify(extensionSettings, null, 2) + '\n',
    'managed-policy.json': JSON.stringify(policy, null, 2) + '\n',
    'update.xml': fillXml(fs.readFileSync(path.join(ROOT, 'deploy', 'chrome', 'update.xml'), 'utf8')),
    'windows-gpo.reg': toReg(id, extensionSettings, policy) + '\r\n',
    'macos-xtradevpilot.mobileconfig': toMobileconfig(id, extensionSettings, policy),
    'linux/xtradevpilot.json': JSON.stringify({ ExtensionSettings: extensionSettings, '3rdparty': { extensions: { [id]: policy } } }, null, 2) + '\n'
  };
  for (const [rel, content] of Object.entries(files)) fs.writeFileSync(path.join(out, rel), content);
  for (const f of ['install.ps1', 'uninstall.ps1']) fs.copyFileSync(path.join(ROOT, 'deploy', 'windows', f), path.join(out, f));
  return Object.keys(files);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };
  try {
    const written = fillKit({ id: arg('id'), updateUrl: arg('update-url'), crxUrl: arg('crx-url'), policyFile: arg('policy'), out: arg('out') && path.resolve(arg('out')) });
    console.log(`Fleet kit written to ${path.resolve(arg('out'))}:\n  ${[...written, 'install.ps1', 'uninstall.ps1'].join('\n  ')}`);
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
}
