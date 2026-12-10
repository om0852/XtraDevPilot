// Phase 2 CLI commands end to end, with a throwaway signing key (NODE_ENV=test).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { signLicense } from '../../src/license/index.js';
import { createAuditLog } from '../../src/audit/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const PUB = publicKey.export({ type: 'spki', format: 'pem' });
const PRIV = privateKey.export({ type: 'pkcs8', format: 'pem' });

function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'xdp-p2cli-'));
  const env = { ...process.env, NODE_ENV: 'test', XTRADEVPILOT_LICENSE_TEST_PUBKEY: PUB, XTRADEVPILOT_HOME: home,
    XTRADEVPILOT_MACHINE_DIR: path.join(home, 'machine'), XTRADEVPILOT_PORT: '42996', XTRADEVPILOT_AUDIT_DIR: '' };
  delete env.XTRADEVPILOT_LICENSE; delete env.XTRADEVPILOT_POLICY_FILE;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'xdp-p2work-'));
  const cli = (args) => spawnSync(process.execPath, [path.join(ROOT, 'bin', 'devpilot.js'), ...args], { encoding: 'utf8', env, cwd: work });
  return { home, work, cli };
}
const license = (tier = 'team') => signLicense({ licenseId: 'lic_cli', org: 'Acme', tier, seats: 3, features: [], issuedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 30 * 86400000).toISOString(), graceDays: 14 }, PRIV);

test('without a license: audit export and policy apply exit 5 with the pricing link (JSON envelope)', () => {
  const { cli } = setup();
  for (const args of [['audit', 'export', '--json'], ['policy', 'apply', path.join(ROOT, 'examples', 'policies', 'read-only.json'), '--json']]) {
    const r = cli(args);
    assert.equal(r.status, 5, r.stdout + r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.error.code, 'LICENSE_REQUIRED'); assert.equal(out.exitCode, 5);
    assert.match(out.error.message, /github\.com\/om0852\/XtraDevPilot#pricing/);
  }
});

test('with a Team license: install, status, export CSV, apply a policy (switches before the file work)', () => {
  const { home, work, cli } = setup();
  const licFile = path.join(work, 'lic.json');
  fs.writeFileSync(licFile, JSON.stringify(license('team')));
  assert.equal(cli(['license', 'install', licFile]).status, 0);
  const st = JSON.parse(cli(['license', 'status', '--json']).stdout);
  assert.equal(st.edition, 'team'); assert.equal(st.daysLeft, 30); assert.equal(st.graceDaysLeft, null);

  const log = createAuditLog({ dir: path.join(home, 'audit') });
  log.append({ tool: 'click_element', decision: 'allow', outcome: 'ok' });
  log.close();
  const exp = cli(['audit', 'export', '--format', 'csv', '--include-extension', '--out', 'a.csv', '--json']);
  assert.equal(exp.status, 0, exp.stdout + exp.stderr);
  const m = JSON.parse(exp.stdout);
  assert.equal(m.records, 1); assert.equal(m.licenseId, 'lic_cli'); assert.equal(m.filters.includeExtension, true);
  assert.ok(fs.existsSync(path.join(work, 'a.csv.manifest.json')));

  const applied = cli(['policy', 'apply', '--dry-run', path.join(ROOT, 'examples', 'policies', 'read-only.json'), '--json']);
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  assert.equal(JSON.parse(applied.stdout).dryRun, true, '--dry-run did not swallow the file argument');
  const machine = cli(['policy', 'apply', '--machine', path.join(ROOT, 'examples', 'policies', 'read-only.json'), '--json']);
  assert.equal(machine.status, 0, machine.stdout + machine.stderr);
  assert.equal(JSON.parse(machine.stdout).scope, 'machine');
  const both = cli(['policy', 'apply', '--remove', 'x.json', '--json']);
  assert.equal(both.status, 2);
});

test('license install --machine writes the machine license (test mode) and backs up the old one', () => {
  const { home, cli } = setup();
  const licFile = path.join(home, 'lic.json');
  fs.writeFileSync(licFile, JSON.stringify(license('enterprise')));
  const first = JSON.parse(cli(['license', 'install', licFile, '--machine', '--json']).stdout);
  assert.equal(first.path, path.join(home, 'machine', 'license.json')); assert.equal(first.backup, null);
  const second = JSON.parse(cli(['license', 'install', licFile, '--machine', '--json']).stdout);
  assert.ok(second.backup && fs.existsSync(second.backup));
});

test('audit export: bad input exits 2', () => {
  const { home, cli } = setup();
  const licFile = path.join(home, 'lic.json');
  fs.writeFileSync(licFile, JSON.stringify(license('team')));
  cli(['license', 'install', licFile]);
  assert.equal(cli(['audit', 'export', '--format', 'xml']).status, 2);
  assert.equal(cli(['audit', 'export', '--from', '2026-12-10', '--to', '2026-12-01']).status, 2);
});
