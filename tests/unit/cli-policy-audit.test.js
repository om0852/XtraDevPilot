import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createAuditLog } from '../../src/audit/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const cli = (args, home) => spawnSync(process.execPath, [path.join(ROOT, 'bin', 'devpilot.js'), ...args], {
  encoding: 'utf8', env: { ...process.env, XTRADEVPILOT_HOME: home, XTRADEVPILOT_MACHINE_DIR: path.join(home, 'machine'), XTRADEVPILOT_PORT: '42997', XTRADEVPILOT_AUDIT_DIR: '' }
});
const home = () => fs.mkdtempSync(path.join(os.tmpdir(), 'xdp-cli-'));

test('policy validate: exit 0 for the examples, 2 for invalid JSON or rules', () => {
  const h = home();
  for (const f of fs.readdirSync(path.join(ROOT, 'examples', 'policies'))) assert.equal(cli(['policy', 'validate', path.join(ROOT, 'examples', 'policies', f)], h).status, 0, f);
  fs.writeFileSync(path.join(h, 'bad.json'), '{"schemaVersion":1,"domains":{"allow":["a.com:80"]}}');
  const r = cli(['policy', 'validate', path.join(h, 'bad.json'), '--json'], h);
  assert.equal(r.status, 2);
  assert.match(JSON.parse(r.stdout).error, /port/);
  fs.writeFileSync(path.join(h, 'broken.json'), '{nope');
  assert.equal(cli(['policy', 'validate', path.join(h, 'broken.json')], h).status, 2);
});

test('policy show (no bridge): the user policy file is listed, an invalid one exits 2', () => {
  const h = home();
  fs.writeFileSync(path.join(h, 'policy.json'), JSON.stringify({ schemaVersion: 1, tools: { deny: ['execute_script'] } }));
  const r = cli(['policy', 'show', '--json'], h);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.layers.map((l) => l.source), ['user']);
  fs.writeFileSync(path.join(h, 'policy.json'), '{"schemaVersion":1,"bogus":true}');
  assert.equal(cli(['policy', 'show'], h).status, 2);
});

test('audit verify and tail: 4 with no files, 0 when intact, 3 when tampered', () => {
  const h = home();
  assert.equal(cli(['audit', 'verify'], h).status, 4);
  const log = createAuditLog({ dir: path.join(h, 'audit') });
  log.append({ tool: 'click_element', outcome: 'ok' });
  log.append({ tool: 'navigate', outcome: 'error', errorCode: 'POLICY_DENIED', decision: 'deny', rule: 'user:domains.allow' });
  log.close();
  assert.equal(cli(['audit', 'verify'], h).status, 0);
  const tail = JSON.parse(cli(['audit', 'tail', '-n', '5', '--json'], h).stdout);
  assert.deepEqual(tail.map((r) => r.tool), ['click_element', 'navigate']);
  const f = path.join(h, 'audit', fs.readdirSync(path.join(h, 'audit'))[0]);
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('click_element', 'type_text'));
  assert.equal(cli(['audit', 'verify'], h).status, 3);
});

test('audit security|a11y still go to the page audits, not the audit log', () => {
  const r = cli(['audit', 'security', '--json'], home());
  assert.doesNotMatch(r.stdout + r.stderr, /Usage: xtradevpilot audit tail/);
});
