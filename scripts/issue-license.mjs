#!/usr/bin/env node
// Vendor-only: issue or renew a signed XtraDevPilot license (Phase 2 design 6.4, 6.8 B4, 6.9
// item 2). Needs the private signing key, which is never in this repository.
//
// New:    node scripts/issue-license.mjs --key <pem> --org "Acme" --tier team|enterprise --seats 5
//           (--paid-through YYYY-MM-DD | --days 365) [--grace 14] [--feature f]
//           [--order <id>] [--subscription <id>] [--email <buyer>] [--out <file>]
// Renew:  node scripts/issue-license.mjs --key <pem> --renew <licenseId> --paid-through YYYY-MM-DD
//           [--seats N] [--order <id>] [--email <buyer>] [--out <file>]
//
// Every license is also kept in <signing dir>/issued/<licenseId>-<YYYYMMDD>.license.json and
// recorded in <signing dir>/ledger.csv (signing dir: $XTRADEVPILOT_LICENSE_SIGNING_DIR or
// ~/.xtradevpilot-license-signing). With --email, a ready-to-send message is printed.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { signLicense, verifyLicense, TIER_FEATURES, testPublicKey } from '../src/license/index.js';
import { appendLedger, signingDir } from './license-ledger.mjs';

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : def;
}
const multi = (name) => process.argv.flatMap((v, i) => (v === `--${name}` && process.argv[i + 1] ? [process.argv[i + 1]] : []));
const fail = (msg, code = 2) => { console.error(msg); process.exit(code); };
const USAGE = 'Usage: node scripts/issue-license.mjs --key <pem> (--org <name> --tier team|enterprise --seats <n> (--paid-through YYYY-MM-DD | --days <n>) | --renew <licenseId> --paid-through YYYY-MM-DD [--seats <n>]) [--grace <n>] [--feature f] [--order <id>] [--subscription <id>] [--email <address>] [--out <file>]';

const keyPath = arg('key');
if (!keyPath) fail(USAGE);
const issuedDir = path.join(signingDir(), 'issued');
const now = new Date();
const stamp = now.toISOString().slice(0, 10).replace(/-/g, '');

function expiryFrom(paidThrough, days) {
  if (paidThrough) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(paidThrough) || Number.isNaN(Date.parse(paidThrough)) || new Date(`${paidThrough}T00:00:00.000Z`).toISOString().slice(0, 10) !== paidThrough) fail('--paid-through must be a real date, YYYY-MM-DD');
    return `${paidThrough}T23:59:59.000Z`;
  }
  const d = parseInt(days, 10);
  if (!(d > 0)) fail(USAGE);
  return new Date(now.getTime() + d * 86400000).toISOString();
}

// Newest kept copy: by date, then by same-day counter (-2, -3 ...), compared as numbers (review #7).
function newestIssued(licenseId) {
  if (!/^lic_[0-9a-f]+$/.test(licenseId)) fail(`--renew needs a license id like lic_0123abcd, not ${licenseId}`);
  const re = new RegExp(`^${licenseId}-(\\d{8})(?:-(\\d+))?\\.license\\.json$`);
  let files = [];
  try { files = fs.readdirSync(issuedDir).map((n) => [n, re.exec(n)]).filter(([, m]) => m); } catch (e) {}
  if (!files.length) fail(`No issued license ${licenseId} in ${issuedDir}.`, 1);
  files.sort((a, b) => a[1][1].localeCompare(b[1][1]) || Number(a[1][2] || 1) - Number(b[1][2] || 1));
  return JSON.parse(fs.readFileSync(path.join(issuedDir, files[files.length - 1][0]), 'utf8'));
}

let fields, action;
const renewId = arg('renew');
if (renewId) {
  if (!arg('paid-through')) fail('--renew needs --paid-through YYYY-MM-DD');
  const old = newestIssued(renewId);
  const { sig, ...body } = old;
  fields = { ...body, seats: arg('seats') ? parseInt(arg('seats'), 10) : body.seats, issuedAt: now.toISOString(), expiresAt: expiryFrom(arg('paid-through')) };
  action = 'renew';
} else {
  const org = arg('org');
  const tier = String(arg('tier', 'enterprise')).toLowerCase();
  const seats = parseInt(arg('seats', '1'), 10);
  if (!org || !TIER_FEATURES[tier] || !(seats > 0)) fail(USAGE);
  fields = {
    licenseId: 'lic_' + crypto.randomBytes(8).toString('hex'), org, tier, seats, features: multi('feature'),
    issuedAt: now.toISOString(), expiresAt: expiryFrom(arg('paid-through'), arg('days', '365')),
    graceDays: parseInt(arg('grace', '14'), 10)
  };
  action = 'issue';
}
if (!(fields.seats > 0)) fail('--seats must be a positive number');

const license = signLicense(fields, fs.readFileSync(path.resolve(keyPath), 'utf8'));
// Refuse to hand out a license the shipped public key would reject (tests: the test key).
const check = verifyLicense(license, testPublicKey() ? { publicKey: testPublicKey() } : {});
if (!check.valid) fail(`Refusing to write: the license does not verify against the public key in src/license (${check.reason}). Wrong signing key?`, 1);

const json = JSON.stringify(license, null, 2) + '\n';
const out = path.resolve(arg('out', `${license.licenseId}.license.json`));
// Check the output first, so a failure never leaves a kept copy without a ledger row (review #13).
if (fs.existsSync(out)) fail(`${out} already exists; choose another --out`, 1);
if (!fs.existsSync(path.dirname(out))) fail(`folder ${path.dirname(out)} does not exist`, 1);
fs.mkdirSync(issuedDir, { recursive: true, mode: 0o700 });
let kept = path.join(issuedDir, `${license.licenseId}-${stamp}.license.json`);
for (let i = 2; fs.existsSync(kept); i++) kept = path.join(issuedDir, `${license.licenseId}-${stamp}-${i}.license.json`);
const written = [];
try {
  fs.writeFileSync(kept, json, { flag: 'wx', mode: 0o600 }); written.push(kept);
  fs.writeFileSync(out, json, { flag: 'wx' }); written.push(out);
  appendLedger({
    issuedAt: license.issuedAt, action, licenseId: license.licenseId, org: license.org, tier: license.tier, seats: license.seats,
    expiresAt: license.expiresAt, lemonSubscriptionId: arg('subscription', ''), lemonOrderId: arg('order', ''), buyerEmail: arg('email', '')
  });
} catch (e) {
  for (const f of written) { try { fs.unlinkSync(f); } catch (e2) {} }
  fail(`Not issued: ${e.message}`, 1);
}

console.log(`${action === 'renew' ? 'Renewed' : 'Issued'} ${license.licenseId}: ${license.org}, ${license.tier}, ${license.seats} seat(s), features [${check.features.join(', ')}], paid through ${license.expiresAt.slice(0, 10)}`);
console.log(`Wrote ${out}\nKept  ${kept}`);

const email = arg('email');
if (email) {
  const fileName = path.basename(out);
  console.log(`
----- email to ${email} -----
Subject: Your XtraDevPilot ${license.tier === 'enterprise' ? 'Enterprise' : 'Team'} license (${license.org})

Hi,

Thank you for buying XtraDevPilot ${license.tier === 'enterprise' ? 'Enterprise' : 'Team'} for ${license.seats} seat(s).
Your license file is attached (${fileName}). It is valid until ${license.expiresAt.slice(0, 10)}${action === 'renew' ? ' and replaces your previous one' : ''}.

Install it on each machine (no restart needed):

  npm install -g xtradevpilot
  xtradevpilot license install ${fileName}
  xtradevpilot license status

For every user on a machine, run the install from an elevated shell with --machine.
This unlocks multi-agent mode, audit export and policy apply.

Questions: just reply to this email.
-----------------------------
Attach: ${out}`);
}
