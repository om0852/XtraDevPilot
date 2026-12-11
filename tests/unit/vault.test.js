import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRef, resolveSecret, commandFor, registerSecret, scrub, scrubValue, VaultError, _resetForTests } from '../../src/vault/index.js';

const fakeRunner = (calls, result) => async (cmd, args) => { calls.push([cmd, args]); return result; };

test('refs: valid ones parse; bad ones are CREDENTIAL_DENIED', () => {
  assert.deepEqual(parseRef('op://Eng/staging-admin/password'), { scheme: 'op', parts: ['Eng', 'staging-admin', 'password'] });
  for (const bad of ['op://a/b', 'bw://x/attachment', 'akv://v', 'env://lower', 'env://XTRADEVPILOT_TOKEN', 'op://a/b/c;rm', 'op://a/b/"x"']) {
    assert.throws(() => parseRef(bad), (e) => e instanceof VaultError && e.code === 'CREDENTIAL_DENIED' && e.exitCode === 2, bad);
  }
});

test('CLI commands use argument arrays, never a shell string', () => {
  assert.deepEqual(commandFor(parseRef('op://Eng/item/password')), ['op', ['read', '--no-newline', 'op://Eng/item/password']]);
  assert.deepEqual(commandFor(parseRef('bw://my item/password')), ['bw', ['get', 'password', 'my item']]);
  assert.deepEqual(commandFor(parseRef('akv://corp-kv/db-pass')), ['az', ['keyvault', 'secret', 'show', '--vault-name', 'corp-kv', '--name', 'db-pass', '--query', 'value', '-o', 'tsv']]);
});

test('resolveSecret: runner output, missing CLI, failures, empty, bw lock, env rules', async () => {
  const calls = [];
  assert.equal(await resolveSecret('op://Eng/item/password', { runner: fakeRunner(calls, { code: 0, stdout: 's3cr3t-value\n', stderr: '' }) }), 's3cr3t-value');
  assert.equal(calls[0][0], 'op');
  await assert.rejects(resolveSecret('op://Eng/item/password', { runner: fakeRunner([], { code: 127, stdout: '', stderr: '' }) }), /CREDENTIAL_UNAVAILABLE\] op not found/);
  await assert.rejects(resolveSecret('akv://kv/name', { runner: fakeRunner([], { code: 1, stdout: '', stderr: 'ERROR: token AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA expired' }) }), (e) => e.code === 'CREDENTIAL_UNAVAILABLE' && !e.message.includes('AAAAAAAAAAAAAAAAAAAAAAAA'));
  await assert.rejects(resolveSecret('op://Eng/item/password', { runner: fakeRunner([], { code: 0, stdout: '\n', stderr: '' }) }), /empty secret/);
  await assert.rejects(resolveSecret('bw://item/password', { env: {}, runner: fakeRunner([], { code: 0, stdout: 'x', stderr: '' }) }), /BW_SESSION/);
  assert.equal(await resolveSecret('env://CI_LOGIN', { env: { CI_LOGIN: 'ci-pass' } }), 'ci-pass');
  await assert.rejects(resolveSecret('env://CI_LOGIN', { env: {} }), /not set/);
  await assert.rejects(resolveSecret('env://SIEM_TOKEN', { env: { SIEM_TOKEN: 'x' }, forbiddenEnv: ['SIEM_TOKEN'] }), /reserved/);
  await assert.rejects(resolveSecret('op://Eng/item/*'), /one field/);
});

test('scrubbing hides a registered secret in all its encodings, everywhere', () => {
  _resetForTests();
  assert.equal(scrub('nothing registered').count, 0);
  registerSecret('p@ss w0rd&"<x>');
  const t = 'raw p@ss w0rd&"<x> url p%40ss%20w0rd%26%22%3Cx%3E json p@ss w0rd&\\"<x> html p@ss w0rd&amp;&quot;&lt;x&gt;';
  const r = scrub(t);
  assert.equal(r.count, 4, r.text);
  assert.ok(!r.text.includes('w0rd'), r.text);
  const v = scrubValue({ 'p@ss w0rd&"<x>': ['p@ss w0rd&"<x>'] });
  assert.equal(v.count, 2); assert.deepEqual(v.value, { '[SECRET]': ['[SECRET]'] });
  const big = 'x'.repeat(1_000_000) + 'p@ss w0rd&"<x>';
  const t0 = performance.now(); scrub(big); assert.ok(performance.now() - t0 < 50);
  _resetForTests();
});

test('review fixes: refs cannot start with - or @; a short secret never cuts into a longer one; form-encoded spaces', () => {
  for (const bad of ['akv://vault/--debug', 'bw://-x/password', 'akv://@file/x']) assert.throws(() => parseRef(bad), /CREDENTIAL_DENIED/, bad);
  _resetForTests();
  registerSecret('pass'); registerSecret('password123'); registerSecret('my secret');
  assert.equal(scrub('password123 and pass and my+secret').text, '[SECRET] and [SECRET] and [SECRET]');
  _resetForTests();
});

test('scrubValue masks a numeric secret value too (a PIN passed as a number)', () => {
  _resetForTests();
  registerSecret('482913');
  const r = scrubValue({ expected: 482913, other: 5, text: 'pin 482913' });
  assert.equal(r.value.expected, '[SECRET]');
  assert.equal(r.value.other, 5);
  assert.ok(!JSON.stringify(r.value).includes('482913'));
  _resetForTests();
});
