// primaryDomain / firstParty for IP and localhost hosts (2.12.1 live-sweep fix).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scanEndpoints } from '../../src/reconstruction/endpoint-scanner.js';

function harFile(urls) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdp-ep-'));
  const f = path.join(dir, 'x.har');
  fs.writeFileSync(f, JSON.stringify({ log: { entries: urls.map((url) => ({ request: { method: 'GET', url, headers: [] }, response: { status: 200, headers: [], content: { mimeType: 'application/json' } } })) } }));
  return f;
}

test('an IP host with a port is its own primary domain, not "0.1:47140"', () => {
  const r = scanEndpoints(harFile(['http://127.0.0.1:47140/api/data', 'http://127.0.0.1:47140/api/users']));
  assert.equal(r.summary.primaryDomain, '127.0.0.1');
  assert.ok(r.endpoints.every((e) => e.firstParty));
});

test('localhost and normal domains', () => {
  assert.equal(scanEndpoints(harFile(['http://localhost:3000/api/a'])).summary.primaryDomain, 'localhost');
  assert.equal(scanEndpoints(harFile(['https://api.example.com/v1/a', 'https://www.example.com/v1/b'])).summary.primaryDomain, 'example.com');
});
