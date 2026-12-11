import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xdp-safepath-'));
process.env.XTRADEVPILOT_HOME = path.join(tmp, 'home');
process.env.XTRADEVPILOT_MACHINE_DIR = path.join(tmp, 'machine');
const { safeJoin, resolveWithin, PathPolicyError } = await import('../../src/util/safe-path.js');
const { normalizeSourcePath } = await import('../../src/reconstruction/sourcemap-unpacker.js');
const { saveSources } = await import('../../src/io/files.js');

test('safeJoin keeps normal relative paths inside base', () => {
  const base = path.join(tmp, 'out');
  assert.equal(safeJoin(base, 'scripts/app.js'), path.join(base, 'scripts', 'app.js'));
  assert.equal(safeJoin(base, './styles/./a.css'), path.join(base, 'styles', 'a.css'));
});

test('safeJoin refuses every escape', () => {
  const base = path.join(tmp, 'out');
  for (const bad of ['../x', './../x', 'a/../../x', '..\\x', 'C:/Windows/x', 'C:\\x', '//server/share/x', '\\\\server\\x', '', '.', 'a\0b']) {
    assert.equal(safeJoin(base, bad), null, `should refuse ${JSON.stringify(bad)}`);
  }
});

test('safeJoin keeps an absolute-looking page path inside base', () => {
  const base = path.join(tmp, 'out');
  assert.equal(safeJoin(base, '/etc/passwd'), path.join(base, 'etc', 'passwd'));
});

test('normalizeSourcePath drops every .. segment, not only leading ones', () => {
  assert.equal(normalizeSourcePath('./../../x.js'), 'x.js');
  assert.equal(normalizeSourcePath('a/../../../x'), 'a/x');
  assert.equal(normalizeSourcePath('webpack:///../node_modules/a.js'), 'node_modules/a.js');
  assert.ok(!normalizeSourcePath('..').includes('..'));
});

test('resolveWithin denies the bridge home, ~/.ssh and the machine policy folder', () => {
  for (const p of [path.join(process.env.XTRADEVPILOT_HOME, 'bridge-token'), path.join(os.homedir(), '.ssh', 'id_rsa'), path.join(process.env.XTRADEVPILOT_MACHINE_DIR, 'policy.json')]) {
    assert.throws(() => resolveWithin(undefined, p, { mode: 'read' }), (e) => e instanceof PathPolicyError && /POLICY_DENIED/.test(e.message), p);
  }
});

test('resolveWithin allows ordinary paths and enforces roots when given', () => {
  const ok = path.join(tmp, 'work', 'file.txt');
  assert.equal(resolveWithin(undefined, ok, { mode: 'write' }), ok);
  assert.equal(resolveWithin([path.join(tmp, 'work')], ok, { mode: 'write' }), ok);
  assert.throws(() => resolveWithin([path.join(tmp, 'other')], ok, { mode: 'write' }), /outside the allowed folders/);
  assert.equal(resolveWithin(undefined, 'rel.txt', { base: tmp }), path.join(tmp, 'rel.txt'));
});

test('resolveWithin rejects empty, NUL and (on Windows) UNC paths', () => {
  assert.throws(() => resolveWithin(undefined, '', {}), /empty path/);
  assert.throws(() => resolveWithin(undefined, 'a\0b', {}), /NUL/);
  if (process.platform === 'win32') {
    assert.throws(() => resolveWithin(undefined, '\\\\server\\share\\x', {}), /network and device paths/);
  }
});

test('saveSources writes safe entries and skips escaping ones', () => {
  const out = path.join(tmp, 'sources');
  const res = saveSources(out, {
    files: [
      { relativePath: 'scripts/a.js', content: 'ok' },
      { relativePath: '../escape.js', content: 'bad' },
      { relativePath: 'images/p.png', isBinary: true, base64: Buffer.from('png').toString('base64') }
    ],
    manifest: []
  });
  assert.equal(res.totalFiles, 2);
  assert.deepEqual(res.skipped, ['../escape.js']);
  assert.ok(fs.existsSync(path.join(out, 'scripts', 'a.js')));
  assert.ok(!fs.existsSync(path.join(tmp, 'escape.js')));
  assert.equal(res.breakdown.scripts, 1);
  assert.equal(res.breakdown.images, 1);
});

test('resolveWithin follows a dangling symlink into a protected folder', (t) => {
  const link = path.join(tmp, 'sneaky-link');
  const target = path.join(process.env.XTRADEVPILOT_HOME, 'policy.json');
  fs.mkdirSync(process.env.XTRADEVPILOT_HOME, { recursive: true });
  try { fs.symlinkSync(target, link); } catch (e) { t.skip('symlinks not permitted here'); return; }
  assert.throws(() => resolveWithin(undefined, link, { mode: 'write' }), /POLICY_DENIED/);
});

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('the license signing key folder and credential stores are protected', () => {
  for (const p of ['~/.xtradevpilot-license-signing/license-signing-key.pem', '~/.aws/credentials', '~/.npmrc', '~/.git-credentials', '~/.docker/config.json']) {
    assert.throws(() => resolveWithin(undefined, p, { mode: 'read' }), PathPolicyError, p);
    assert.throws(() => resolveWithin(undefined, p, { mode: 'write' }), PathPolicyError, p);
  }
});
