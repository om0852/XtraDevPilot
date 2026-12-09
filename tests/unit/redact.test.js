import test from 'node:test';
import assert from 'node:assert/strict';
import { maskValue, redactCookies, redactStorage, redactHarHeaders, harEntries } from '../../src/redact/index.js';
import { buildReaEvidenceBundle } from '../../src/bridge/rea-exporter.js';

const HAR = {
  log: {
    version: '1.2',
    entries: [{
      request: { headers: [{ name: 'Authorization', value: 'Bearer abcdefgh123' }, { name: 'Accept', value: 'text/html' }, { name: 'X-Api-Key', value: 'k_123456789' }], cookies: [{ name: 'sid', value: 'session-secret' }] },
      response: { headers: [{ name: 'Set-Cookie', value: 'sid=session-secret; HttpOnly' }], cookies: [] }
    }]
  }
};

test('maskValue keeps 4 chars of long values and hides short ones', () => {
  assert.equal(maskValue('abcdefghij'), 'abcd…');
  assert.equal(maskValue('short'), '…');
});

test('redactHarHeaders masks auth headers and cookies but keeps others', () => {
  const r = redactHarHeaders(HAR, 'mask');
  const req = r.log.entries[0].request;
  assert.equal(req.headers.find((h) => h.name === 'Authorization').value, 'Bear…');
  assert.equal(req.headers.find((h) => h.name === 'Accept').value, 'text/html');
  assert.equal(req.headers.find((h) => h.name === 'X-Api-Key').value, 'k_12…');
  assert.equal(req.cookies[0].value, 'sess…');
  assert.equal(r.log.entries[0].response.headers[0].value, 'sid=…');
  // input untouched
  assert.equal(HAR.log.entries[0].request.headers[0].value, 'Bearer abcdefgh123');
});

test('redactHarHeaders drop removes secret headers; off is a no-op; extra patterns apply', () => {
  const dropped = redactHarHeaders(HAR, 'drop');
  assert.deepEqual(dropped.log.entries[0].request.headers.map((h) => h.name), ['Accept']);
  assert.equal(redactHarHeaders(HAR, 'off'), HAR);
  const extra = redactHarHeaders({ entries: [{ request: { headers: [{ name: 'X-Tenant-Secret', value: 'tenant-12345' }] } }] }, 'mask', ['^x-tenant-']);
  assert.equal(extra.entries[0].request.headers[0].value, 'tena…');
});

test('redactCookies and redactStorage', () => {
  assert.equal(redactCookies([{ name: 'a', value: 'abcdefghij' }], 'mask')[0].value, 'abcd…');
  assert.ok(!('value' in redactCookies([{ name: 'a', value: 'abcdefghij' }], 'drop')[0]));
  const st = redactStorage({ localStorage: { token: 'eyJhbGciOiJIUzI1NiJ9' }, cookies: 'a=1234567890; b=x' }, 'mask');
  assert.equal(st.localStorage.token, 'eyJh…');
  assert.equal(st.cookies, 'a=1234…; b=…');
});

test('harEntries accepts {log:{entries}} and {entries}', () => {
  assert.equal(harEntries(HAR).length, 1);
  assert.equal(harEntries({ entries: [1, 2] }).length, 2);
  assert.equal(harEntries(null).length, 0);
});

test('REA evidence counts requests from a full HAR and masks secrets by default', () => {
  const ev = buildReaEvidenceBundle({ harLog: HAR, cookies: [{ name: 'sid', value: 'session-secret' }] });
  assert.equal(ev.normalized_result.network.totalRequests, 1);
  assert.equal(ev.raw_result.cookies[0].value, 'sess…');
  assert.equal(ev.raw_result.har.log.entries[0].request.headers[0].value, 'Bear…');
  assert.ok(ev.limitations.length > 0);
  assert.match(ev.provider.version, /^\d+\.\d+\.\d+/);
});
