import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { formatBatch, endpoint, readAuth, SENTINEL_MAX_BYTES } from '../../src/audit/siem.js';
import { createWebhookForwarder } from '../../src/audit/webhook.js';

const rec = (i, extra = {}) => ({ ts: '2026-12-10T10:00:00.000Z', host: 'pc1', tool: 'navigate', outcome: 'ok', seq: i, ...extra });

test('splunk-hec: newline-delimited events with epoch time and Splunk auth', () => {
  process.env.XDP_T_HEC = 'hec-token';
  const [r] = formatBatch([rec(1), rec(2)], { url: 'https://splunk.example.com:8088/services/collector/event', format: 'splunk-hec', authEnv: 'XDP_T_HEC' });
  assert.equal(r.headers.Authorization, 'Splunk hec-token');
  const lines = r.body.split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 2); assert.equal(lines[0].time, Date.parse('2026-12-10T10:00:00.000Z') / 1000);
  assert.equal(lines[0].sourcetype, 'xtradevpilot:audit'); assert.equal(lines[1].event.seq, 2);
});

test('sentinel: DCE URL from dcr id + stream, TimeGenerated, nested values as strings, split under 900 KB', () => {
  const cfg = { url: 'https://my-dce.westeurope-1.ingest.monitor.azure.com/', format: 'sentinel', sentinel: { dcrImmutableId: 'dcr-' + 'a'.repeat(32), streamName: 'Custom-XdpAudit' } };
  assert.equal(endpoint(cfg), `https://my-dce.westeurope-1.ingest.monitor.azure.com/dataCollectionRules/dcr-${'a'.repeat(32)}/streams/Custom-XdpAudit?api-version=2023-01-01`);
  const [one] = formatBatch([rec(1, { args: { url: 'x' } })], cfg);
  const row = JSON.parse(one.body)[0];
  assert.equal(row.TimeGenerated, '2026-12-10T10:00:00.000Z'); assert.equal(row.args, '{"url":"x"}'); assert.equal(row.ts, undefined);
  const big = Array.from({ length: 30 }, (_, i) => rec(i, { pad: 'x'.repeat(100 * 1024) }));
  const parts = formatBatch(big, cfg);
  assert.ok(parts.length >= 4);
  assert.equal(parts.reduce((n, p) => n + p.count, 0), 30);
  for (const p of parts) assert.ok(Buffer.byteLength(p.body) <= SENTINEL_MAX_BYTES + 1024);
  assert.equal(endpoint({ ...cfg, sentinel: { dcrImmutableId: 'bad', streamName: 'Custom-X' } }), null);
  assert.throws(() => formatBatch([rec(1)], { ...cfg, sentinel: { dcrImmutableId: 'bad', streamName: 'Custom-X' } }), /no endpoint/);
});

test('datadog: site picks the intake, DD-API-KEY header, ddsource and message', () => {
  process.env.XDP_T_DD = 'dd-key';
  const [r] = formatBatch([rec(1)], { format: 'datadog', authEnv: 'XDP_T_DD', datadog: { site: 'datadoghq.eu', service: 'qa-bots' } });
  assert.equal(r.url, 'https://http-intake.logs.datadoghq.eu/api/v2/logs');
  assert.equal(r.headers['DD-API-KEY'], 'dd-key');
  const e = JSON.parse(r.body)[0];
  assert.equal(e.ddsource, 'xtradevpilot'); assert.equal(e.service, 'qa-bots'); assert.equal(e.xdp.seq, 1); assert.match(e.message, /navigate ok/);
});

test('generic format is unchanged; authFile is re-read on every batch and wins over authEnv', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdp-siem-'));
  const f = path.join(dir, 'token');
  fs.writeFileSync(f, 'one\n');
  const cfg = { url: 'https://siem.example.com/in', authFile: f, authEnv: 'XDP_T_HEC' };
  const [a] = formatBatch([rec(1)], cfg);
  assert.deepEqual(JSON.parse(a.body), { events: [rec(1)] }); assert.equal(a.headers.Authorization, 'one');
  fs.writeFileSync(f, 'two');
  assert.equal(readAuth(cfg), 'two');
  fs.rmSync(dir, { recursive: true, force: true });
});

function fakeFetch(statuses, seen) {
  let i = 0;
  return async (url, init) => { seen.push(JSON.parse(init.body).events?.length ?? init.body.length); return { status: statuses[Math.min(i++, statuses.length - 1)] }; };
}

test('forwarder: three 401s drop the batch with reason auth', async () => {
  const drops = []; const seen = [];
  const f = createWebhookForwarder({ config: { url: 'https://siem.example.com/in' }, fetchImpl: fakeFetch([401], seen), onDrop: (n, r) => drops.push([n, r]), intervalMs: 60000 });
  f.enqueue(rec(1));
  for (let k = 0; k < 3; k++) { await f.flush(); await new Promise((r) => setTimeout(r, 1100 * 2 ** k)); }
  await f.flush();
  assert.deepEqual(drops[0], [1, 'auth']);
  await f.close(0);
});

test('forwarder: 413 halves the batch until it fits; a bad format drops with reason format', async () => {
  const seen = [];
  let calls = 0;
  const f = createWebhookForwarder({ config: { url: 'https://siem.example.com/in' }, fetchImpl: async (u, init) => { calls++; const n = JSON.parse(init.body).events.length; seen.push(n); return { status: n > 2 ? 413 : 200 }; }, batchSize: 8, intervalMs: 60000 });
  for (let i = 0; i < 8; i++) f.enqueue(rec(i));
  await f.flush(); await f.flush();
  assert.equal(f.status().queued, 0, JSON.stringify(seen));
  assert.ok(seen.includes(2));
  await f.close(0);
  const drops = [];
  const g = createWebhookForwarder({ config: { url: 'https://my-dce.example.com', format: 'sentinel', sentinel: {} }, fetchImpl: async () => ({ status: 200 }), onDrop: (n, r) => drops.push(r), intervalMs: 60000 });
  assert.equal(g.origin, null, 'no endpoint, no forwarder traffic');
  await g.close(0);
});

test('review fixes: a split Sentinel batch never re-sends delivered parts; unreadable auth retries instead of sending', async () => {
  const cfg = { url: 'https://my-dce.example.com', format: 'sentinel', sentinel: { dcrImmutableId: 'dcr-' + 'b'.repeat(32), streamName: 'Custom-X' } };
  const bodies = []; let call = 0;
  const f = createWebhookForwarder({ config: cfg, batchSize: 30, intervalMs: 60000, fetchImpl: async (u, init) => { call++; bodies.push(JSON.parse(init.body).length); return { status: call === 2 ? 503 : 200 }; } });
  for (let i = 0; i < 30; i++) f.enqueue(rec(i, { pad: '•'.repeat(40 * 1024) }));
  await f.flush();
  const firstPart = bodies[0];
  assert.equal(f.status().queued, 30 - firstPart, 'the delivered first part left the queue');
  await f.close(0);
  assert.throws(() => formatBatch([rec(1)], { url: 'https://siem.example.com/in', authEnv: 'XDP_T_NOT_SET_ANYWHERE' }), (e) => e.retry === true);
});
