import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xdp-apply-'));
process.env.XTRADEVPILOT_HOME = path.join(tmp, 'home');
process.env.XTRADEVPILOT_MACHINE_DIR = path.join(tmp, 'machine');
process.env.NODE_ENV = 'test';
delete process.env.XTRADEVPILOT_POLICY_FILE;
const { applyPolicy, removePolicy, diffDocs, ApplyError, targetFor } = await import('../../src/policy/apply.js');
const { backupName, writeFileSecure } = await import('../../src/util/machine-write.js');
const { fileURLToPath } = await import('node:url');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const example = (n) => path.join(ROOT, 'examples', 'policies', n);

test('apply to the user file: validates, writes, then backs up on the next apply', () => {
  const r1 = applyPolicy({ file: example('read-only.json') });
  assert.equal(r1.scope, 'user'); assert.equal(r1.backup, null);
  assert.deepEqual(Object.keys(r1.diff.added).sort(), ['schemaVersion', 'tools']);
  assert.deepEqual(JSON.parse(fs.readFileSync(targetFor(false), 'utf8')).tools.allowCategories, ['read', 'navigate']);
  const r2 = applyPolicy({ file: example('no-file-writes.json') });
  assert.ok(r2.backup && fs.existsSync(r2.backup));
  assert.deepEqual(Object.keys(r2.diff.changed), ['tools']);
});

test('dry run writes nothing; invalid policies exit 2 and write nothing', () => {
  const before = fs.readFileSync(targetFor(false), 'utf8');
  const r = applyPolicy({ file: example('corp-only-sites.json'), dryRun: true });
  assert.equal(r.dryRun, true); assert.ok(r.diff.added.domains);
  assert.equal(fs.readFileSync(targetFor(false), 'utf8'), before);
  const bad = path.join(tmp, 'bad.json');
  fs.writeFileSync(bad, '{"schemaVersion":1,"tools":{"denyCategories":["shell"]}}');
  assert.throws(() => applyPolicy({ file: bad }), (e) => e instanceof ApplyError && e.exitCode === 2);
  assert.equal(fs.readFileSync(targetFor(false), 'utf8'), before);
});

test('machine scope writes to the machine folder (test mode skips elevation and ACLs)', () => {
  const r = applyPolicy({ file: example('read-only.json'), machine: true });
  assert.equal(r.scope, 'machine');
  assert.equal(r.target, path.join(process.env.XTRADEVPILOT_MACHINE_DIR, 'policy.json'));
  assert.ok(fs.existsSync(r.target));
});

test('userLabel in a file policy gives a warning, not an error', () => {
  const f = path.join(tmp, 'label.json');
  fs.writeFileSync(f, '{"schemaVersion":1,"userLabel":"alice"}');
  const r = applyPolicy({ file: f, dryRun: true });
  assert.match(r.warnings[0], /userLabel/);
});

test('remove: backs up (reversible); a second remove has nothing to remove', () => {
  const r = removePolicy({});
  assert.equal(r.removed, true); assert.ok(fs.existsSync(r.backup));
  assert.equal(fs.existsSync(targetFor(false)), false);
  const again = removePolicy({});
  assert.equal(again.removed, false); assert.deepEqual(again.warnings, ['nothing to remove']);
});

test('links are refused; backups never collide', () => {
  const target = path.join(tmp, 'real.json');
  fs.writeFileSync(target, '{}');
  const link = path.join(tmp, 'link.json');
  let linked = true;
  try { fs.symlinkSync(target, link, 'file'); } catch (e) { linked = false; } // needs privilege on Windows
  if (linked) assert.throws(() => writeFileSecure(link, '{}'), /link or junction/);
  const a = backupName(target); fs.writeFileSync(a, 'x');
  assert.notEqual(backupName(target), a);
  assert.deepEqual(diffDocs({ a: 1, b: 2 }, { b: 3, c: 4 }), { added: { c: 4 }, removed: { a: 1 }, changed: { b: { before: 2, after: 3 } } });
});
