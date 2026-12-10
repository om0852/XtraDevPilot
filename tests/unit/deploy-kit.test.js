import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fillKit, checkTypes, toReg, KitError } from '../../scripts/fill-deploy-kit.mjs';

const ID = 'abcdefghijklmnopabcdefghijklmnop';
const out = () => fs.mkdtempSync(path.join(os.tmpdir(), 'xdp-kit-'));

test('fills every template; JSON parses; ids and URLs filled; nothing left as a placeholder', () => {
  const dir = out();
  fillKit({ id: ID, updateUrl: 'https://intranet.example.com/xdp/update.xml', crxUrl: 'https://intranet.example.com/xdp/x.crx', out: dir });
  for (const f of ['extension-settings.json', 'managed-policy.json', 'linux/xtradevpilot.json']) JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  const all = ['extension-settings.json', 'update.xml', 'windows-gpo.reg', 'macos-xtradevpilot.mobileconfig', 'linux/xtradevpilot.json'].map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
  assert.doesNotMatch(all, /__[A-Z_]+__/);
  const linux = JSON.parse(fs.readFileSync(path.join(dir, 'linux/xtradevpilot.json'), 'utf8'));
  assert.equal(linux.ExtensionSettings[ID].installation_mode, 'force_installed');
  assert.deepEqual(linux['3rdparty'].extensions[ID].tools.denyCategories, ['file_write']);
  assert.ok(fs.existsSync(path.join(dir, 'install.ps1')));
});

test('the .reg uses nested keys, numbered list values, dwords and a JSON ExtensionSettings string', () => {
  const reg = toReg(ID, { [ID]: { installation_mode: 'force_installed' } }, { schemaVersion: 1, domains: { allow: ['a.example.com'] }, audit: { enabled: true, retentionDays: 90 } });
  assert.match(reg, /^Windows Registry Editor Version 5\.00/);
  assert.match(reg, /\[HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Google\\Chrome\]\r\n"ExtensionSettings"="\{\\"abcdefghijklmnopabcdefghijklmnop\\"/);
  assert.match(reg, new RegExp(`\\[HKEY_LOCAL_MACHINE\\\\SOFTWARE\\\\Policies\\\\Google\\\\Chrome\\\\3rdparty\\\\extensions\\\\${ID}\\\\policy\\\\domains\\\\allow\\]\\r\\n"1"="a\\.example\\.com"`));
  assert.match(reg, /"enabled"=dword:00000001/);
  assert.match(reg, /"retentionDays"=dword:0000005a/);
});

test('the .mobileconfig has both payloads', () => {
  const dir = out();
  fillKit({ id: ID, updateUrl: 'https://intranet.example.com/u.xml', out: dir });
  const m = fs.readFileSync(path.join(dir, 'macos-xtradevpilot.mobileconfig'), 'utf8');
  assert.equal((m.match(/<string>com\.apple\.ManagedClient\.preferences<\/string>/g) || []).length, 2);
  assert.match(m, /<key>com\.google\.Chrome<\/key>/);
  assert.match(m, new RegExp(`<key>com\\.google\\.Chrome\\.extensions\\.${ID}</key>`));
  assert.match(m, /<key>Forced<\/key>[\s\S]*<key>mcx_preference_settings<\/key>/);
  assert.match(m, /<key>denyCategories<\/key>/);
});

test('invalid input is refused: bad id, http URL, policy keys or types not in the schema', () => {
  assert.throws(() => fillKit({ id: 'nope', updateUrl: 'https://x.example.com', out: out() }), KitError);
  assert.throws(() => fillKit({ id: ID, updateUrl: 'http://x.example.com', out: out() }), KitError);
  const schema = JSON.parse(fs.readFileSync(new URL('../../extension/managed_schema.json', import.meta.url), 'utf8'));
  assert.throws(() => checkTypes({ audit: { retentionDays: '90' } }, schema), /integer/);
  assert.throws(() => checkTypes({ bogus: 1 }, schema), /not in managed_schema/);
  const bad = path.join(out(), 'p.json');
  fs.writeFileSync(bad, JSON.stringify({ tools: { denyCategories: ['shell'] } }));
  assert.throws(() => fillKit({ id: ID, updateUrl: 'https://x.example.com', policyFile: bad, out: out() }), /POLICY_INVALID/);
});

test('update.xml values are XML-escaped', () => {
  const dir = out();
  fillKit({ id: ID, updateUrl: "https://x.example.com/u.xml?a=1&b='2'", crxUrl: 'https://x.example.com/c.crx?x=$&', out: dir });
  const u = fs.readFileSync(path.join(dir, 'update.xml'), 'utf8');
  assert.match(u, /codebase='https:\/\/x\.example\.com\/c\.crx\?x=\$&amp;'/);
});
