import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xdp-license-'));
process.env.XTRADEVPILOT_HOME = path.join(tmp, 'home');
process.env.XTRADEVPILOT_MACHINE_DIR = path.join(tmp, 'machine');
delete process.env.XTRADEVPILOT_LICENSE;
const { canonicalJson, signLicense, verifyLicense, loadLicense, hasFeature, VENDOR_PUBLIC_KEY } = await import('../../src/license/index.js');

// A throwaway vendor key: tests never touch the real signing key.
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const PUB = publicKey.export({ type: 'spki', format: 'pem' });
const PRIV = privateKey.export({ type: 'pkcs8', format: 'pem' });
const DAY = 86400000;
const base = (over = {}) => signLicense({
  licenseId: 'lic_test', org: 'Acme', tier: 'enterprise', seats: 5, features: [],
  issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 30 * DAY).toISOString(), graceDays: 14, ...over
}, PRIV);

test('canonical JSON sorts keys recursively and drops whitespace', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: 'x' } }), '{"a":{"c":"x","d":[2,{"y":2,"z":1}]},"b":1}');
});

test('a correctly signed enterprise license is valid and includes multi-agent', () => {
  const st = verifyLicense(base(), { publicKey: PUB });
  assert.equal(st.valid, true);
  assert.equal(st.tier, 'enterprise');
  assert.ok(hasFeature(st, 'multi-agent'));
});

test('team tier includes multi-agent, like enterprise (owner decision 2026-12-10)', () => {
  assert.equal(hasFeature(verifyLicense(base({ tier: 'team' }), { publicKey: PUB }), 'multi-agent'), true);
  assert.equal(hasFeature(verifyLicense(base({ tier: 'team', features: ['multi-agent'] }), { publicKey: PUB }), 'multi-agent'), true);
});

test('edited, unsigned, wrongly signed and unknown-tier licenses are rejected', () => {
  const lic = base();
  assert.match(verifyLicense({ ...lic, seats: 500 }, { publicKey: PUB }).reason, /signature/);
  assert.match(verifyLicense({ ...lic, sig: undefined }, { publicKey: PUB }).reason, /no signature/);
  assert.match(verifyLicense(lic).reason, /signature/); // our throwaway key is not the vendor key
  assert.match(verifyLicense(base({ tier: 'platinum' }), { publicKey: PUB }).reason, /unknown tier/);
  assert.notEqual(VENDOR_PUBLIC_KEY, PUB);
});

test('expiry: valid during grace (flagged), invalid after it', () => {
  const lic = base({ expiresAt: new Date(Date.now() - 2 * DAY).toISOString(), graceDays: 14 });
  const inGrace = verifyLicense(lic, { publicKey: PUB });
  assert.equal(inGrace.valid, true);
  assert.equal(inGrace.inGrace, true);
  const after = verifyLicense(lic, { publicKey: PUB, now: Date.now() + 20 * DAY });
  assert.equal(after.valid, false);
  assert.match(after.reason, /expired/);
});

test('loadLicense: community when nothing is installed; finds the user license; inline env wins', () => {
  assert.equal(loadLicense({ publicKey: PUB }).valid, false);
  fs.mkdirSync(process.env.XTRADEVPILOT_HOME, { recursive: true });
  fs.writeFileSync(path.join(process.env.XTRADEVPILOT_HOME, 'license.json'), JSON.stringify(base({ org: 'From Home' })));
  assert.equal(loadLicense({ publicKey: PUB }).org, 'From Home');
  process.env.XTRADEVPILOT_LICENSE = JSON.stringify(base({ org: 'Inline' }));
  try {
    assert.equal(loadLicense({ publicKey: PUB }).org, 'Inline');
  } finally {
    delete process.env.XTRADEVPILOT_LICENSE;
  }
});

test('loadLicense skips a broken file and falls back to the machine license', () => {
  fs.writeFileSync(path.join(process.env.XTRADEVPILOT_HOME, 'license.json'), '{not json');
  fs.mkdirSync(process.env.XTRADEVPILOT_MACHINE_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.XTRADEVPILOT_MACHINE_DIR, 'license.json'), JSON.stringify(base({ org: 'Machine' })));
  assert.equal(loadLicense({ publicKey: PUB }).org, 'Machine');
});

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
