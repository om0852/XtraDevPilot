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

// ---- Phase 2 (design 2026-12-10-phase2 6.1, 6.8, 6.9)
test('Team and Enterprise unlock audit-export and policy-apply; Enterprise adds its labels', () => {
  const team = verifyLicense(base({ tier: 'team' }), { publicKey: PUB });
  const ent = verifyLicense(base({ tier: 'enterprise' }), { publicKey: PUB });
  for (const f of ['multi-agent', 'audit-export', 'policy-apply']) { assert.ok(hasFeature(team, f), f); assert.ok(hasFeature(ent, f), f); }
  assert.ok(hasFeature(ent, 'fleet-kit') && hasFeature(ent, 'priority-support'));
  assert.ok(!hasFeature(team, 'fleet-kit'));
});

test('paidThrough, daysLeft and graceDaysLeft', () => {
  const now = Date.now();
  const fresh = verifyLicense(base({ expiresAt: new Date(now + 10 * DAY).toISOString() }), { publicKey: PUB, now });
  assert.equal(fresh.daysLeft, 10); assert.equal(fresh.graceDaysLeft, null); assert.equal(fresh.paidThrough, fresh.expiresAt); assert.equal(fresh.inGrace, false);
  const grace = verifyLicense(base({ expiresAt: new Date(now - 3 * DAY).toISOString(), graceDays: 14 }), { publicKey: PUB, now });
  assert.equal(grace.valid, true); assert.equal(grace.inGrace, true); assert.equal(grace.daysLeft, -3); assert.equal(grace.graceDaysLeft, 11);
  const gone = verifyLicense(base({ expiresAt: new Date(now - 20 * DAY).toISOString(), graceDays: 14 }), { publicKey: PUB, now });
  assert.equal(gone.valid, false); assert.equal(gone.graceDaysLeft, null);
});

test('requireFeature: returns the status when licensed, throws LICENSE_REQUIRED with the pricing link otherwise', async () => {
  const { requireFeature, LicenseError, pricingUrl, userLicensePath } = await import('../../src/license/index.js');
  fs.rmSync(userLicensePath(), { force: true });
  fs.rmSync(path.join(process.env.XTRADEVPILOT_MACHINE_DIR, 'license.json'), { force: true });
  assert.throws(() => requireFeature('audit-export', { publicKey: PUB }), (e) => e instanceof LicenseError && e.code === 'LICENSE_REQUIRED' && e.message.includes(pricingUrl()));
  fs.mkdirSync(path.dirname(userLicensePath()), { recursive: true });
  fs.writeFileSync(userLicensePath(), JSON.stringify(base({ tier: 'team' })));
  assert.equal(requireFeature('audit-export', { publicKey: PUB }).tier, 'team');
  fs.rmSync(userLicensePath());
});

test('the test public key is honoured only with NODE_ENV=test', async () => {
  const { testPublicKey } = await import('../../src/license/index.js');
  const saved = { env: process.env.NODE_ENV, key: process.env.XTRADEVPILOT_LICENSE_TEST_PUBKEY };
  process.env.XTRADEVPILOT_LICENSE_TEST_PUBKEY = PUB;
  process.env.NODE_ENV = 'production';
  assert.equal(testPublicKey(), null);
  assert.equal(verifyLicense(base()).valid, false);
  process.env.NODE_ENV = 'test';
  assert.equal(verifyLicense(base()).valid, true);
  process.env.NODE_ENV = saved.env; if (saved.key === undefined) delete process.env.XTRADEVPILOT_LICENSE_TEST_PUBKEY; else process.env.XTRADEVPILOT_LICENSE_TEST_PUBKEY = saved.key;
  if (saved.env === undefined) delete process.env.NODE_ENV;
});
