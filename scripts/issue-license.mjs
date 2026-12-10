#!/usr/bin/env node
// Vendor-only: issue a signed XtraDevPilot license. Needs the private signing key, which
// is never in this repository.
//
//   node scripts/issue-license.mjs --key <path/to/license-signing-key.pem> \
//     --org "Acme Inc" --tier enterprise --seats 50 --days 365 [--grace 14] \
//     [--feature extra-feature ...] [--out acme.license.json]
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { signLicense, verifyLicense, TIER_FEATURES } from '../src/license/index.js';

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : def;
}
const multi = (name) => process.argv.flatMap((v, i) => (v === `--${name}` && process.argv[i + 1] ? [process.argv[i + 1]] : []));

const keyPath = arg('key');
const org = arg('org');
const tier = String(arg('tier', 'enterprise')).toLowerCase();
const seats = parseInt(arg('seats', '1'), 10);
const days = parseInt(arg('days', '365'), 10);
const grace = parseInt(arg('grace', '14'), 10);
if (!keyPath || !org || !TIER_FEATURES[tier] || !(seats > 0) || !(days > 0)) {
  console.error('Usage: node scripts/issue-license.mjs --key <private.pem> --org <name> --tier team|enterprise --seats <n> --days <n> [--grace <n>] [--feature f] [--out file]');
  process.exit(2);
}

const privateKey = fs.readFileSync(path.resolve(keyPath), 'utf8');
const now = new Date();
const license = signLicense({
  licenseId: 'lic_' + crypto.randomBytes(8).toString('hex'),
  org,
  tier,
  seats,
  features: multi('feature'),
  issuedAt: now.toISOString(),
  expiresAt: new Date(now.getTime() + days * 86400000).toISOString(),
  graceDays: grace
}, privateKey);

// Refuse to hand out a license the shipped public key would reject.
const check = verifyLicense(license);
if (!check.valid) {
  console.error(`Refusing to write: the license does not verify against the public key in src/license (${check.reason}). Wrong signing key?`);
  process.exit(1);
}

const out = arg('out', `${org.replace(/[^A-Za-z0-9_-]+/g, '-').toLowerCase()}.license.json`);
fs.writeFileSync(path.resolve(out), JSON.stringify(license, null, 2) + '\n', { flag: 'wx' });
console.log(`Wrote ${path.resolve(out)}: ${license.licenseId}, ${org}, ${tier}, ${seats} seats, features [${check.features.join(', ')}], expires ${license.expiresAt}`);
