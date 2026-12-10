// Offline license check for XtraDevPilot Team/Enterprise features.
//
// A license is a JSON file signed with the vendor's Ed25519 key. It is verified locally
// with the public key below: no network call, no phone-home, works air-gapped.
// Licenses unlock *convenience* features (multi-agent mode, ...). Safety features
// (bridge auth, path checks, redaction, Stop) never depend on a license.
//
// License JSON:
//   { "licenseId", "org", "tier": "team"|"enterprise", "seats", "features": [...],
//     "issuedAt", "expiresAt", "graceDays", "sig" }
// `sig` is base64 Ed25519 over canonicalJson(license without sig): keys sorted
// recursively, no whitespace, UTF-8.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { xtradevpilotHome, machineDir } from '../util/safe-path.js';

export const VENDOR_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAoN8W3AKm+TzQWuLRPDY1qvryL/uM2jZ2Gd1JF7Lvb3c=
-----END PUBLIC KEY-----
`;

// Features each tier includes (a license may also list extra features explicitly).
// Owner decision 2026-12-10: Team gets the same product features as Enterprise; Enterprise
// adds the fleet kit, compliance documents and priority support (design section 15).
// Phase 2 (design 2026-12-10-phase2 6.1): fleet-kit and priority-support are labels, they gate no code.
export const TIER_FEATURES = {
  team: ['multi-agent', 'audit-export', 'policy-apply'],
  enterprise: ['multi-agent', 'audit-export', 'policy-apply', 'fleet-kit', 'priority-support']
};

const DAY_MS = 86400000;

/** Test-only public key: honoured only with NODE_ENV=test (Phase 2 6.9 item 5). */
export function testPublicKey() {
  return process.env.NODE_ENV === 'test' && process.env.XTRADEVPILOT_LICENSE_TEST_PUBKEY ? process.env.XTRADEVPILOT_LICENSE_TEST_PUBKEY : null;
}

/** Where to buy, from package.json (xtradevpilot.pricingUrl). */
export function pricingUrl() {
  try { return createRequire(import.meta.url)('../../package.json').xtradevpilot.pricingUrl; } catch (e) { return 'https://github.com/om0852/XtraDevPilot#pricing'; }
}

export function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}

export function signLicense(fields, privateKeyPem) {
  const { sig, ...body } = fields;
  const signature = crypto.sign(null, Buffer.from(canonicalJson(body), 'utf8'), privateKeyPem);
  return { ...body, sig: signature.toString('base64') };
}

/**
 * Verify a license object. Returns a status object; never throws.
 * @param {object} lic
 * @param {{publicKey?: string, now?: number}} opts
 */
export function verifyLicense(lic, opts = {}) {
  const publicKey = opts.publicKey || testPublicKey() || VENDOR_PUBLIC_KEY;
  const now = opts.now != null ? opts.now : Date.now();
  if (!lic || typeof lic !== 'object') return { valid: false, reason: 'no license' };
  const { sig, ...body } = lic;
  if (typeof sig !== 'string') return { valid: false, reason: 'license has no signature' };
  let ok = false;
  try {
    ok = crypto.verify(null, Buffer.from(canonicalJson(body), 'utf8'), publicKey, Buffer.from(sig, 'base64'));
  } catch (e) {
    ok = false;
  }
  if (!ok) return { valid: false, reason: 'signature does not match (not issued by XtraDevPilot, or edited)' };
  const tier = String(body.tier || '').toLowerCase();
  if (!TIER_FEATURES[tier]) return { valid: false, reason: `unknown tier "${body.tier}"` };
  const expires = Date.parse(body.expiresAt);
  if (Number.isNaN(expires)) return { valid: false, reason: 'license has no valid expiresAt' };
  const graceMs = Math.max(0, Number(body.graceDays) || 0) * DAY_MS;
  const expired = now > expires;
  const daysLeft = Math.ceil((expires - now) / DAY_MS) || 0;
  if (now > expires + graceMs) {
    return { valid: false, reason: `license expired on ${body.expiresAt}`, licenseId: body.licenseId, org: body.org, tier, expiresAt: body.expiresAt, paidThrough: body.expiresAt, daysLeft, inGrace: false, graceDaysLeft: null };
  }
  const features = [...new Set([...(TIER_FEATURES[tier] || []), ...(Array.isArray(body.features) ? body.features : [])])];
  return {
    valid: true,
    inGrace: expired,
    licenseId: body.licenseId,
    org: body.org,
    tier,
    seats: body.seats,
    features,
    expiresAt: body.expiresAt,
    paidThrough: body.expiresAt,
    daysLeft,
    graceDaysLeft: expired ? Math.ceil((expires + graceMs - now) / DAY_MS) : null
  };
}

export function userLicensePath() {
  return path.join(xtradevpilotHome(), 'license.json');
}

export function machineLicensePath() {
  return path.join(machineDir(), 'license.json');
}

/** Where licenses are looked up, in order. */
export function licenseCandidates() {
  const out = [];
  const env = process.env.XTRADEVPILOT_LICENSE;
  if (env && env.trim()) out.push(env.trim().startsWith('{') ? { inline: env.trim() } : { file: path.resolve(env.trim()) });
  out.push({ file: userLicensePath() });
  out.push({ file: machineLicensePath() });
  return out;
}

/**
 * Find and verify the license. Returns { valid, source, ... } or { valid:false, reason, tried }.
 * The first license that verifies wins; otherwise the most informative failure is returned.
 */
export function loadLicense(opts = {}) {
  const tried = [];
  let firstFailure = null;
  for (const c of licenseCandidates()) {
    let raw;
    try {
      raw = c.inline !== undefined ? c.inline : fs.readFileSync(c.file, 'utf8');
    } catch (e) {
      continue;
    }
    const source = c.inline !== undefined ? 'XTRADEVPILOT_LICENSE (inline)' : c.file;
    tried.push(source);
    let lic;
    try { lic = JSON.parse(raw); } catch (e) {
      firstFailure = firstFailure || { valid: false, reason: 'license file is not valid JSON', source };
      continue;
    }
    const st = verifyLicense(lic, opts);
    if (st.valid) return { ...st, source };
    firstFailure = firstFailure || { ...st, source };
  }
  return firstFailure ? { ...firstFailure, tried } : { valid: false, reason: 'no license installed', tried };
}

export function hasFeature(status, feature) {
  return !!(status && status.valid && Array.isArray(status.features) && status.features.includes(feature));
}

export class LicenseError extends Error {
  constructor(message) { super(message); this.code = 'LICENSE_REQUIRED'; }
}

/** The license status when it unlocks `feature`; otherwise throws LicenseError (exit 5 in the CLI). */
export function requireFeature(feature, opts = {}) {
  const st = loadLicense(opts);
  if (hasFeature(st, feature)) return st;
  const why = st.valid ? `your ${st.tier} license does not include ${feature}` : st.reason;
  throw new LicenseError(`[LICENSE_REQUIRED] ${feature} needs a Team or Enterprise license (${why}). Buy: ${pricingUrl()} ; install: xtradevpilot license install <file>`);
}
