// Owner license scripts with a throwaway key (Phase 2 design 6.4, 6.9 item 2).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const PUB = publicKey.export({ type: 'spki', format: 'pem' });
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'xdp-lscripts-'));
const keyFile = path.join(work, 'key.pem');
fs.writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }));
const signDir = path.join(work, 'signing');
const env = { ...process.env, NODE_ENV: 'test', XTRADEVPILOT_LICENSE_TEST_PUBKEY: PUB, XTRADEVPILOT_LICENSE_SIGNING_DIR: signDir };
const run = (script, args) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', script), ...args], { encoding: 'utf8', env, cwd: work });

test('issue: paid-through expiry, kept copy, ledger row, email text without secrets', () => {
  const r = run('issue-license.mjs', ['--key', keyFile, '--org', 'Acme, Inc.', '--tier', 'team', '--seats', '3', '--paid-through', '2027-01-31',
    '--order', 'ord_1', '--subscription', 'sub_9', '--email', 'buyer@example.com']);
  assert.equal(r.status, 0, r.stderr);
  const id = /Issued (lic_[0-9a-f]+)/.exec(r.stdout)[1];
  const lic = JSON.parse(fs.readFileSync(path.join(work, `${id}.license.json`), 'utf8'));
  assert.equal(lic.expiresAt, '2027-01-31T23:59:59.000Z');
  assert.equal(lic.graceDays, 14);
  assert.equal(fs.readdirSync(path.join(signDir, 'issued')).filter((n) => n.startsWith(id)).length, 1);
  const ledger = fs.readFileSync(path.join(signDir, 'ledger.csv'), 'utf8').trim().split('\r\n');
  assert.match(ledger[0], /^issuedAt,action,licenseId,org,tier,seats,expiresAt,lemonSubscriptionId,lemonOrderId,buyerEmail$/);
  assert.match(ledger[1], /,issue,lic_[0-9a-f]+,"Acme, Inc\.",team,3,2027-01-31T23:59:59\.000Z,sub_9,ord_1,buyer@example\.com$/);
  assert.match(r.stdout, /----- email to buyer@example\.com -----/);
  assert.doesNotMatch(r.stdout, /PRIVATE KEY|"sig"/);
});

test('renew keeps the license id and features, changes the period and optionally the seats', () => {
  const first = run('issue-license.mjs', ['--key', keyFile, '--org', 'Beta', '--tier', 'enterprise', '--seats', '5', '--paid-through', '2027-01-31']);
  const id = /Issued (lic_[0-9a-f]+)/.exec(first.stdout)[1];
  const renewed = run('issue-license.mjs', ['--key', keyFile, '--renew', id, '--paid-through', '2027-02-28', '--seats', '8', '--out', 'renewed.json']);
  assert.equal(renewed.status, 0, renewed.stderr);
  const lic = JSON.parse(fs.readFileSync(path.join(work, 'renewed.json'), 'utf8'));
  assert.equal(lic.licenseId, id); assert.equal(lic.org, 'Beta'); assert.equal(lic.seats, 8); assert.equal(lic.tier, 'enterprise');
  assert.equal(lic.expiresAt, '2027-02-28T23:59:59.000Z');
  assert.equal(fs.readdirSync(path.join(signDir, 'issued')).filter((n) => n.startsWith(id)).length, 2, 'both versions kept, never overwritten');
  assert.equal(run('issue-license.mjs', ['--key', keyFile, '--renew', 'lic_00000000deadbeef', '--paid-through', '2027-02-28']).status, 1);
  assert.equal(run('issue-license.mjs', ['--key', keyFile, '--renew', 'lic_nope', '--paid-through', '2027-02-28']).status, 2);
});

test('ledger --due lists the newest row per license; formula cells are neutralised', async () => {
  run('issue-license.mjs', ['--key', keyFile, '--org', '=HYPERLINK("x")', '--tier', 'team', '--seats', '1', '--days', '3']);
  const due = run('license-ledger.mjs', ['--due', '10']);
  assert.equal(due.status, 0);
  assert.match(due.stdout, /=HYPERLINK/);
  assert.doesNotMatch(due.stdout, /2027-01-31/, 'licenses due later are not listed');
  const raw = fs.readFileSync(path.join(signDir, 'ledger.csv'), 'utf8');
  assert.ok(raw.includes(`"'=HYPERLINK(""x"")"`));
});

test('bad input exits 2', () => {
  assert.equal(run('issue-license.mjs', ['--key', keyFile, '--org', 'X', '--tier', 'gold', '--seats', '1', '--days', '30']).status, 2);
  assert.equal(run('issue-license.mjs', ['--key', keyFile, '--org', 'X', '--tier', 'team', '--seats', '1', '--paid-through', '31-01-2027']).status, 2);
});

test('review fixes: impossible dates refused; a same-day second renewal builds on the newest copy', () => {
  assert.equal(run('issue-license.mjs', ['--key', keyFile, '--org', 'X', '--tier', 'team', '--seats', '1', '--paid-through', '2026-02-30']).status, 2);
  const first = run('issue-license.mjs', ['--key', keyFile, '--org', 'Gamma', '--tier', 'team', '--seats', '2', '--paid-through', '2027-01-31', '--out', 'g0.json']);
  const id = /Issued (lic_[0-9a-f]+)/.exec(first.stdout)[1];
  assert.equal(run('issue-license.mjs', ['--key', keyFile, '--renew', id, '--paid-through', '2027-02-28', '--seats', '4', '--out', 'g1.json']).status, 0);
  const r = run('issue-license.mjs', ['--key', keyFile, '--renew', id, '--paid-through', '2027-03-31', '--out', 'g2.json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(work, 'g2.json'), 'utf8')).seats, 4, 'kept the seats of the newest renewal');
  const exists = run('issue-license.mjs', ['--key', keyFile, '--renew', id, '--paid-through', '2027-04-30', '--out', 'g2.json']);
  assert.equal(exists.status, 1);
  assert.equal(fs.readdirSync(path.join(signDir, 'issued')).filter((n) => n.startsWith(id)).length, 3, 'a refused issue leaves no kept copy');
});
