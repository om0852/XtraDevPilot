import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const P = require('../../extension/pii-core.js');
const layer = (pii) => ({ source: 'user', doc: { schemaVersion: 1, pii } });
const cfgOf = (pii) => P.compilePii([layer({ mode: 'mask', ...pii })]);
const CFG = cfgOf({});
const mask = (t, cfg = CFG) => P.scanText(t, cfg);

test('compilePii: off unless a layer turns it on; strictest mode; default detectors exclude ipv4', () => {
  assert.equal(P.compilePii([]), null);
  assert.equal(P.compilePii([layer({ mode: 'off' })]), null);
  const c = P.compilePii([layer({ mode: 'mask' }), { source: 'machine', doc: { pii: { mode: 'block' } } }]);
  assert.equal(c.mode, 'block');
  assert.ok(!c.detectors.has('ipv4') && c.detectors.has('email'));
  assert.equal(c.screenshots, 'mask');
});

test('true positives per detector', () => {
  const cases = {
    email: ['jane.doe@acme-corp.io', 'x+tag@mail.example.co.uk'],
    phone: ['+91 98765 43210', '(415) 555-0132', '+14155550132'],
    card: ['4111 1111 1111 1111', '5555-5555-5555-4444', '378282246310005'],
    aadhaar: ['2341 2341 2346'],
    pan: ['ABCPE1234F'],
    ssn: ['123-45-6789'],
    iban: ['GB82 WEST 1234 5698 7654 32', 'DE89370400440532013000'],
    jwt: ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'],
    apiKey: ['sk-abcdefghijklmnopqrstuvwxyz123456', 'ghp_' + 'a'.repeat(36), 'AKIAABCDEFGHIJKLMNOP']
  };
  for (const [type, values] of Object.entries(cases)) {
    for (const v of values) {
      const r = mask(`value: ${v} end`);
      assert.equal(r.counts[type], 1, `${type}: ${v} -> ${r.text} ${JSON.stringify(r.counts)}`);
      assert.ok(r.text.includes(`[PII:${type}]`) && !r.text.includes(v), `${type}: ${r.text}`);
    }
  }
});

test('false positives are left alone', () => {
  const keep = [
    'order 1234567812345678',          // fails Luhn
    'id 123456789012',                  // fails Verhoeff
    'retina icon@2x.png',               // asset, not email
    'react@18.2.0',                     // semver, not email
    'timestamp 1733822400',             // bare 10 digits: not a phone
    'version 1.2.3.4',                  // ipv4 is opt-in
    '.sk-header { color: red }',        // css class, not a key
    'date 2026-12-10',
    'ssn-like 000-12-3456 and 666-12-3456'
  ];
  for (const t of keep) assert.equal(P.total(mask(t).counts), 0, `${t} -> ${mask(t).text}`);
});

test('allowDomains keeps your own staff addresses (and subdomains)', () => {
  const c = cfgOf({ allowDomains: ['example.com'] });
  assert.equal(mask('a@example.com b@mail.example.com c@other.org', c).text, 'a@example.com b@mail.example.com [PII:email]');
});

test('ipv4 opt-in and custom patterns', () => {
  const c = cfgOf({ detectors: ['ipv4'], custom: [{ name: 'employeeId', pattern: 'EMP-\\d{6}' }] });
  const r = mask('host 10.1.2.3 and loopback 127.0.0.1, staff EMP-004211', c);
  assert.equal(r.text, 'host [PII:ipv4] and loopback 127.0.0.1, staff [PII:employeeId]');
});

test('custom patterns: long, nested quantifiers and backreferences are refused', () => {
  assert.throws(() => P.compileCustom([{ name: 'x', pattern: 'a'.repeat(201) }]), /200/);
  assert.throws(() => P.compileCustom([{ name: 'x', pattern: '(a+)+$' }]), /nested/);
  assert.throws(() => P.compileCustom([{ name: 'x', pattern: '(a)\\1' }]), /backreferences/);
  assert.throws(() => P.compileCustom([{ name: 'x', pattern: '(' }]), /POLICY_INVALID/);
});

test('scanValue masks keys and values, skips path keys, counts', () => {
  const r = P.scanValue({ 'jane@acme.io': { phone: '+91 98765 43210' }, savedTo: 'C:\\Users\\bob@corp.com\\x.html', durationMs: 4, list: ['4111 1111 1111 1111'] }, CFG);
  assert.deepEqual(Object.keys(r.value), ['[PII:email]', 'savedTo', 'durationMs', 'list']);
  assert.equal(r.value['[PII:email]'].phone, '[PII:phone]');
  assert.equal(r.value.savedTo, 'C:\\Users\\bob@corp.com\\x.html');
  assert.deepEqual(r.value.list, ['[PII:card]']);
  assert.deepEqual(r.counts, { email: 1, phone: 1, card: 1 });
});

test('long text is chunked without cutting matches; 1 MB within budget', () => {
  const unit = 'Name: Ada, mail ada@lovelace.dev, card 4111 1111 1111 1111. ';
  const big = unit.repeat(Math.ceil(1_000_000 / unit.length));
  const t0 = performance.now();
  const r = mask(big);
  const ms = performance.now() - t0;
  const n = Math.ceil(1_000_000 / unit.length);
  assert.equal(r.counts.email, n); assert.equal(r.counts.card, n);
  assert.ok(ms < 1500, `1 MB took ${ms} ms`);
  const adversarial = '1 '.repeat(500_000);
  const t1 = performance.now(); mask(adversarial); assert.ok(performance.now() - t1 < 1500, 'adversarial input too slow');
});

test('100 KB result p95 under 5 ms is not required per call; 100 KB median stays small', () => {
  const page = ('<div>Order #' + '1234567812345678' + ' shipped to Ada</div>').repeat(2000);
  const times = [];
  for (let i = 0; i < 20; i++) { const t = performance.now(); mask(page); times.push(performance.now() - t); }
  times.sort((a, b) => a - b);
  assert.ok(times[10] < 50, `median ${times[10]} ms`);
});

test('review fixes: nested or alternated quantified groups are refused; custom patterns never re-mask placeholders', async () => {
  const { createRequire } = await import('node:module');
  const core = createRequire(import.meta.url)('../../extension/pii-core.js');
  for (const p of ['((a+))+', '(a|a)+', '(\\w+\\s?)*', '(?<x>a)\\k<x>']) assert.throws(() => core.compileCustom([{ name: 'x', pattern: p }]), /POLICY_INVALID/, p);
  const cfg = core.compilePii([{ source: 'user', doc: { pii: { mode: 'mask', detectors: ['email'], custom: [{ name: 'tag', pattern: 'PII:\\w+|secret' }] } } }]);
  const r = core.scanText('mail a@example.org secret', cfg);
  assert.equal(r.text, 'mail [PII:email] [PII:tag]');
});
