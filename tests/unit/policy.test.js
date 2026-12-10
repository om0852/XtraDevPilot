import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(import.meta.url);
const P = require('../../extension/policy-core.js');

const layers = (...docs) => [P.defaultLayer(), ...docs.map((d, i) => P.compile(d.doc || d, d.source || `user${i || ''}`))];
const verdict = (L, req) => { const r = P.decide(L, req); return r.allow ? 'allow' : r.rule; };

test('sha256Hex matches node:crypto, including multi-byte text', () => {
  for (const t of ['', 'abc', 'héllo wörld 😀', 'x'.repeat(5000)]) {
    assert.equal(P.sha256Hex(t), crypto.createHash('sha256').update(t, 'utf8').digest('hex'));
  }
});

test('every MCP tool has a category, and every extension action maps to a tool', () => {
  const server = fs.readFileSync(path.join(ROOT, 'mcp-server', 'index.js'), 'utf8');
  const tools = [...server.matchAll(/^ {8}name: '([a-z_]+)'/gm)].map((m) => m[1]);
  assert.ok(tools.length >= 57, `found ${tools.length} tools`);
  const missing = tools.filter((t) => !P.TOOL_CATEGORY[t]);
  assert.deepEqual(missing, []);
  const bg = fs.readFileSync(path.join(ROOT, 'extension', 'background.js'), 'utf8');
  const actions = [...new Set([...bg.matchAll(/case '([A-Z_]+)':/g)].map((m) => m[1]))];
  const unmapped = actions.filter((a) => !P.ACTION_TOOL[a]);
  assert.deepEqual(unmapped, []);
});

test('no policy: everything is allowed, as in 2.9', () => {
  const L = [P.defaultLayer()];
  for (const tool of Object.keys(P.TOOL_CATEGORY)) {
    if (tool === 'fill_credential') continue; // never allowed without a credentials rule (trust pack 6.7)
    assert.equal(verdict(L, { tool, urls: ['https://anything.example.org/'] }), 'allow', tool);
  }
  assert.equal(P.decide(L, { tool: 'fill_credential', args: { ref: 'env://X' }, urls: ['https://example.org/'] }).code, 'CREDENTIAL_DENIED');
  assert.equal(verdict(L, { tool: 'some_future_tool' }), 'allow');
});

test('read-only mode: reads, waits, navigation and screenshots pass; input, scripts and cookies do not', () => {
  const L = layers(JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/policies/read-only.json'), 'utf8')));
  for (const t of ['get_clean_dom_snapshot', 'get_ax_tree', 'wait_for_element', 'open_tab', 'navigate', 'capture_screenshot', 'list_tabs', 'get_policy', 'resume_automation']) assert.equal(verdict(L, { tool: t }), 'allow', t);
  assert.equal(verdict(L, { tool: 'click_element' }), 'user:tools.allowCategories:input');
  assert.equal(verdict(L, { tool: 'execute_script' }), 'user:tools.allowCategories:script');
  assert.equal(verdict(L, { tool: 'manage_storage_and_cookies' }), 'user:tools.allowCategories:cookies');
  assert.equal(verdict(L, { tool: 'download_page_html' }), 'user:tools.allowCategories:file_write');
});

test('no-file-writes mode refuses every tool that writes a file, screenshots included', () => {
  const L = layers(JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/policies/no-file-writes.json'), 'utf8')));
  for (const t of ['capture_screenshot', 'export_har', 'download_sources', 'reconstruct_source_tree', 'export_rea_evidence']) assert.match(verdict(L, { tool: t }), /file_write/, t);
  assert.equal(verdict(L, { tool: 'click_element' }), 'allow');
  assert.equal(verdict(L, { tool: 'get_network_logs' }), 'allow');
});

test('domain allow and block lists: block wins, apex vs subdomain, ports ignored', () => {
  const L = layers(JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/policies/corp-only-sites.json'), 'utf8')));
  const nav = (u) => verdict(L, { tool: 'navigate', urls: [u] });
  assert.equal(nav('https://example.com/a'), 'allow');
  assert.equal(nav('https://app.example.com:8443/x'), 'allow');
  assert.equal(nav('https://admin.example.com/'), 'user:domains.block:admin.example.com');
  assert.equal(nav('https://example.com.evil.net/'), 'user:domains.allow');
  assert.equal(nav('https://notexample.com/'), 'user:domains.allow');
  assert.equal(nav('about:blank'), 'allow');
});

test('a *.x pattern does not match the apex, except for cookie domains', () => {
  const L = layers({ schemaVersion: 1, domains: { block: ['*.bank.com'] } });
  assert.equal(verdict(L, { tool: 'navigate', urls: ['https://bank.com/'] }), 'allow');
  assert.equal(verdict(L, { tool: 'navigate', urls: ['https://www.bank.com/'] }), 'user:domains.block:*.bank.com');
  assert.equal(verdict(L, { tool: 'manage_storage_and_cookies', cookieDomains: ['.bank.com'] }), 'user:domains.block:*.bank.com');
  assert.equal(P.urlAllowed(L, '.bank.com', { cookie: true }), false);
});

test('schemes: javascript always denied; file/chrome denied unless named; view-source and blob use the inner URL', () => {
  const L0 = [P.defaultLayer()];
  assert.equal(verdict(L0, { tool: 'navigate', urls: ['javascript:alert(1)'] }), 'url:javascript');
  assert.equal(verdict(L0, { tool: 'navigate', urls: ['file:///etc/passwd'] }), 'default:scheme:file');
  assert.equal(verdict(L0, { tool: 'navigate', urls: ['chrome-extension://abc/popup.html'] }), 'default:scheme:chrome-extension');
  assert.equal(verdict(L0, { tool: 'navigate', urls: ['data:text/html,hi'] }), 'allow');
  const L = layers({ schemaVersion: 1, domains: { allow: ['example.com', 'file://*'] } });
  assert.equal(verdict(L, { tool: 'navigate', urls: ['file:///c:/report.html'] }), 'allow');
  assert.equal(verdict(L, { tool: 'navigate', urls: ['data:text/html,hi'] }), 'user:domains.allow');
  assert.equal(verdict(L, { tool: 'navigate', urls: ['view-source:https://evil.com/'] }), 'user:domains.allow');
  assert.equal(verdict(L, { tool: 'get_dom_snapshot', urls: ['blob:https://example.com/123'] }), 'allow');
});

test('localhost also matches 127.0.0.1 and [::1]', () => {
  const L = layers({ schemaVersion: 1, domains: { allow: ['localhost'] } });
  for (const u of ['http://localhost:3000/', 'http://127.0.0.1:8080/', 'http://[::1]:5173/']) assert.equal(verdict(L, { tool: 'navigate', urls: [u] }), 'allow', u);
  assert.equal(verdict(L, { tool: 'navigate', urls: ['http://10.0.0.1/'] }), 'user:domains.allow');
});

test('layers are not merged: every layer must allow', () => {
  const L = layers({ source: 'machine', doc: { schemaVersion: 1, domains: { allow: ['a.example.com', 'b.example.com'] } } },
    { source: 'user', doc: { schemaVersion: 1, domains: { allow: ['b.example.com', 'c.example.com'] } } });
  assert.equal(verdict(L, { tool: 'navigate', urls: ['https://b.example.com/'] }), 'allow');
  assert.equal(verdict(L, { tool: 'navigate', urls: ['https://a.example.com/'] }), 'user:domains.allow');
  assert.equal(verdict(L, { tool: 'navigate', urls: ['https://c.example.com/'] }), 'machine:domains.allow');
});

test('composite tools are checked step by step', () => {
  const L = layers({ schemaVersion: 1, tools: { deny: ['click_element'] } });
  assert.equal(verdict(L, { tool: 'batch_execute', args: { actions: [{ action: 'type' }, { action: 'scroll' }] } }), 'allow');
  assert.equal(verdict(L, { tool: 'batch_execute', args: { actions: [{ action: 'type' }, { action: 'check' }] } }), 'user:tools.deny:click_element');
  assert.equal(verdict(L, { tool: 'trace_action_network', args: { action: 'click' } }), 'user:tools.deny:click_element');
  const C = layers({ schemaVersion: 1, tools: { denyCategories: ['cookies'] } });
  assert.equal(verdict(C, { tool: 'export_rea_evidence' }), 'user:tools.denyCategories:cookies');
});

test('confirm categories add up across layers and include file_write for writers', () => {
  const L = layers({ source: 'machine', doc: { schemaVersion: 1, confirm: { categories: ['script'] } } },
    { source: 'user', doc: { schemaVersion: 1, confirm: { categories: ['file_write'] } } });
  assert.deepEqual(P.decide(L, { tool: 'execute_script' }).confirmCategories, ['script']);
  assert.deepEqual(P.decide(L, { tool: 'capture_screenshot' }).confirmCategories, ['file_write']);
  assert.equal(P.decide(L, { tool: 'click_element' }).confirm, false);
});

test('meta tools pass even when denied by name; unknown tools are denied once a policy exists', () => {
  const L = layers({ schemaVersion: 1, tools: { deny: ['get_policy'], allowCategories: ['read'] } });
  assert.equal(verdict(L, { tool: 'get_policy' }), 'allow');
  const r = P.decide(L, { tool: 'brand_new_tool' });
  assert.equal(r.allow, false); assert.equal(r.code, 'UNKNOWN_ACTION');
});

test('validation: unknown keys, wrong types, bad enums, bad patterns, ports and paths are refused', () => {
  const bad = [
    [{ schemaVersion: 2 }, /schemaVersion/],
    [{ schemaVersion: 1, domain: {} }, /unknown key/],
    [{ schemaVersion: 1, tools: { denyCategories: ['shell'] } }, /unknown category/],
    [{ schemaVersion: 1, redaction: { cookies: 'hide' } }, /must be one of/],
    [{ schemaVersion: 1, redaction: { headerPatterns: ['('] } }, /bad pattern/],
    [{ schemaVersion: 1, domains: { allow: ['ex*ample.com'] } }, /leftmost label/],
    [{ schemaVersion: 1, domains: { allow: ['example.com:8080'] } }, /port/],
    [{ schemaVersion: 1, domains: { block: ['https://evil.com/path'] } }, /path or query/],
    [{ schemaVersion: 1, audit: { webhook: { url: 'http://insecure.example.com' } } }, /https/],
    [{ schemaVersion: 1, session: { maxMinutes: 'ten' } }, /number/]
  ];
  for (const [doc, re] of bad) assert.throws(() => P.compile(doc, 'user'), (e) => e instanceof P.PolicyError && re.test(e.message), JSON.stringify(doc));
  for (const f of fs.readdirSync(path.join(ROOT, 'examples/policies'))) P.compile(JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/policies', f), 'utf8')), 'user');
});

test('managed policies may omit schemaVersion, and {} is an empty layer (14.8 B6)', () => {
  const m = P.compile({}, 'managed:abc');
  assert.equal(verdict([P.defaultLayer(), m], { tool: 'execute_script', urls: ['https://x.example.org/'] }), 'allow');
  const m2 = P.compile({ domains: { block: ['evil.com'] } }, 'managed:abc');
  assert.equal(verdict([P.defaultLayer(), m2], { tool: 'navigate', urls: ['https://evil.com/'] }), 'managed:abc:domains.block:evil.com');
  assert.throws(() => P.compile({}, 'user'), /schemaVersion/);
});

test('merge rules: redaction strictest, maxMinutes minimum, agentCanResume false wins, audit.enabled (14.7 (1))', () => {
  const L = layers({ source: 'machine', doc: { schemaVersion: 1, redaction: { cookies: 'mask' }, session: { maxMinutes: 60 }, audit: { enabled: true, includeArgs: 'full', retentionDays: 90 } } },
    { source: 'user', doc: { schemaVersion: 1, redaction: { cookies: 'drop' }, session: { maxMinutes: 120 }, stopButton: { agentCanResume: false }, audit: { enabled: false, includeArgs: 'none', retentionDays: 7 } } });
  assert.equal(P.redactionLevel(L, 'cookies'), 'drop');
  assert.equal(P.redactionLevel(L, 'passwords'), 'drop');
  assert.equal(P.redactionLevel(L, 'storage'), 'off');
  assert.equal(P.redactionLevel([P.defaultLayer()], 'authHeaders', { explicitOnly: true }), 'off');
  assert.deepEqual(P.sessionSettings(L), { maxMinutes: 60, allowMultiBrowser: true, agentCanResume: false });
  const a = P.auditSettings(L);
  assert.equal(a.enabled, true, 'a user file cannot switch off an admin-enabled audit');
  assert.equal(a.includeArgs, 'none'); assert.equal(a.retentionDays, 90);
  assert.equal(P.auditSettings([P.defaultLayer(), P.compile({ schemaVersion: 1, audit: { enabled: false } }, 'user')]).enabled, false);
  assert.equal(P.auditSettings([P.defaultLayer()]).enabled, true);
});

test('extension id pins come from machine/user layers only, and every pinning layer must list the id', () => {
  const L = [P.compile({ schemaVersion: 1, bridge: { extensionIdPin: ['a', 'b'] } }, 'machine'), P.compile({ bridge: { extensionIdPin: ['zzz'] } }, 'managed:1')];
  assert.equal(P.pinAllows(L, 'a'), true);
  assert.equal(P.pinAllows(L, 'c'), false);
});

test('effective() and policyHash are stable', () => {
  const docs = [{ source: 'user', doc: { schemaVersion: 1, tools: { deny: ['execute_script'] } } }, { source: 'machine', doc: { schemaVersion: 1 } }];
  assert.equal(P.policyHash(docs), P.policyHash([...docs].reverse()));
  assert.match(P.policyHash(docs), /^[0-9a-f]{16}$/);
  const e = P.effective([P.defaultLayer(), P.compile(docs[0].doc, 'user')]);
  assert.deepEqual(e.tools[1].deny, ['execute_script']);
  assert.equal(e.redaction.passwords, 'drop');
});

test('a policy check stays under 2 ms at p95', () => {
  const L = layers(JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/policies/corp-only-sites.json'), 'utf8')), { schemaVersion: 1, tools: { denyCategories: ['cookies'] } });
  const times = [];
  for (let i = 0; i < 10000; i++) {
    const t0 = performance.now();
    P.decide(L, { tool: 'batch_execute', args: { actions: [{ action: 'click' }, { action: 'type' }] }, urls: [`https://app${i % 7}.example.com/page`] });
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  assert.ok(times[Math.floor(times.length * 0.95)] < 2, `p95 ${times[Math.floor(times.length * 0.95)]} ms`);
});

test('review fixes: a trailing dot does not escape host rules; secrets never reach audit args', () => {
  const L = layers({ schemaVersion: 1, domains: { block: ['bank.example', '*.bank.example'] } });
  assert.equal(verdict(L, { tool: 'navigate', urls: ['https://bank.example./login'] }), 'user:domains.block:bank.example');
  assert.equal(verdict(L, { tool: 'navigate', urls: ['https://www.bank.example../'] }), 'user:domains.block:*.bank.example');
  const R = require('../../extension/redact-core.js');
  const out = R.redactArgs('get_tab_info', { token: 'abc123secret', password: 'p', tabId: 4 });
  assert.equal(out.token, '[redacted]'); assert.equal(out.password, '[redacted]'); assert.equal(out.tabId, 4);
});

// ---- trust pack (6.5, 6.6, 6.7)
test('credentials: exact origins, ref wildcards, refs validated, no rule = no fill', () => {
  const L = layers({ schemaVersion: 1, credentials: { allow: [
    { ref: 'op://Engineering/staging-admin/*', origins: ['https://staging.example.com'] },
    { ref: 'env://CI_LOGIN', origins: ['http://localhost:3000'] } ] } });
  const ok = (ref, origin) => P.credentialAllowed(L, ref, origin).allow;
  assert.equal(ok('op://Engineering/staging-admin/password', 'https://staging.example.com'), true);
  assert.equal(ok('op://Engineering/staging-admin/password', 'https://staging.example.com:443'), true);
  assert.equal(ok('op://Engineering/staging-admin/password', 'https://evil.example.com'), false);
  assert.equal(ok('op://Engineering/other/password', 'https://staging.example.com'), false);
  assert.equal(ok('op://Engineering/staging-admin/sec/password', 'https://staging.example.com'), false, 'wildcard is one segment');
  assert.equal(ok('env://CI_LOGIN', 'http://localhost:3000'), true);
  assert.equal(P.decide(L, { tool: 'fill_credential', args: { ref: 'env://CI_LOGIN' }, credentialOrigin: 'http://localhost:3000' }).allow, true);
  for (const bad of ['op://a/../b', 'op://a/b', 'bw://item/attachment', 'env://XTRADEVPILOT_TOKEN', 'env://BW_SESSION', 'env://*', 'ftp://x', 'op://a/b%2Fc/d']) {
    assert.throws(() => P.parseCredentialRef(bad), Error, bad);
  }
  assert.throws(() => P.compile({ schemaVersion: 1, credentials: { allow: [{ ref: 'env://X', origins: ['https://example.com/path'] }] } }, 'user'), /exact origin/);
  assert.throws(() => P.compile({ schemaVersion: 1, credentials: { allow: [{ ref: 'env://X', origins: [] }] } }, 'user'), /at least one origin/);
});

test('pii and webhook policy fields validate', () => {
  P.compile({ schemaVersion: 1, pii: { mode: 'mask', detectors: ['email', 'ipv4'], custom: [{ name: 'employeeId', pattern: 'EMP-\\d{6}' }], allowDomains: ['example.com'], screenshots: 'mask' } }, 'user');
  for (const [doc, re] of [
    [{ pii: { mode: 'hide' } }, /off, mask or block/],
    [{ pii: { detectors: ['dna'] } }, /unknown detector/],
    [{ pii: { custom: [{ name: 'email', pattern: 'x' }] } }, /built-in/],
    [{ pii: { custom: [{ name: 'x', pattern: '(a+)+' }] } }, /nested/],
    [{ audit: { webhook: { format: 'sentinel', url: 'https://x.ingest.monitor.azure.com' } } }, /dcr-/],
    [{ audit: { webhook: { format: 'datadog', datadog: { site: 'evil.com' } } } }, /must be one of/],
    [{ audit: { webhook: { format: 'splunk-hec' } } }, /url/],
    [{ audit: { webhook: { url: 'http://siem.example.com/x' } } }, /http only for localhost/]
  ]) assert.throws(() => P.compile({ schemaVersion: 1, ...doc }, 'user'), re, JSON.stringify(doc));
  P.compile({ schemaVersion: 1, audit: { webhook: { format: 'datadog', authEnv: 'DD_KEY' } } }, 'user');
  P.compile({ schemaVersion: 1, audit: { webhook: { url: 'http://127.0.0.1:9000/hook' } } }, 'user');
  const w = P.auditSettings([P.compile({ schemaVersion: 1, audit: { webhook: { format: 'datadog', authEnv: 'DD_KEY', datadog: { site: 'datadoghq.eu' } } } }, 'user')]).webhooks;
  assert.equal(w.length, 1); assert.equal(w[0].format, 'datadog'); assert.ok(w[0].key);
});
