import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createWebhookForwarder } from '../../src/audit/webhook.js';

function server(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => handler(req, res, body ? JSON.parse(body) : null));
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, url: `http://127.0.0.1:${srv.address().port}/hook` }));
  });
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('batches records, sends the auth header from the env var, and clears on 2xx', async () => {
  const got = [];
  const { srv, url } = await server((req, res, body) => { got.push({ auth: req.headers.authorization, n: body.events.length }); res.end('ok'); });
  process.env.XDP_TEST_HOOK_AUTH = 'Bearer s3cret';
  const f = createWebhookForwarder({ url, authEnv: 'XDP_TEST_HOOK_AUTH', batchSize: 3, intervalMs: 60000 });
  for (let i = 0; i < 7; i++) f.enqueue({ seq: i });
  await f.close(2000);
  srv.close();
  assert.deepEqual(got.map((g) => g.n), [3, 3, 1]);
  assert.ok(got.every((g) => g.auth === 'Bearer s3cret'));
  assert.equal(f.status().queued, 0);
  assert.equal(f.status().origin, new URL(url).origin);
});

test('5xx keeps the batch and retries; 4xx drops it and reports', async () => {
  let calls = 0;
  const { srv, url } = await server((req, res) => { calls++; res.statusCode = calls === 1 ? 503 : 200; res.end(); });
  const f = createWebhookForwarder({ url, batchSize: 10, intervalMs: 60000 });
  f.enqueue({ seq: 1 });
  await f.flush();
  assert.equal(f.status().ok, false); assert.equal(f.status().queued, 1);
  await wait(1300); // first backoff is 1 s
  assert.equal(f.status().queued, 0); assert.equal(f.status().ok, true);
  await f.close(100);
  srv.close();

  const drops = [];
  const { srv: s2, url: u2 } = await server((req, res) => { res.statusCode = 400; res.end(); });
  const g = createWebhookForwarder({ url: u2, intervalMs: 60000, onDrop: (n, why) => drops.push([n, why]) });
  g.enqueue({ seq: 1 }); g.enqueue({ seq: 2 });
  await g.flush();
  assert.deepEqual(drops, [[2, 'http 400']]);
  assert.equal(g.status().queued, 0);
  await g.close(100);
  s2.close();
});

test('queue overflow drops the oldest records and reports how many', async () => {
  const drops = [];
  const f = createWebhookForwarder({ url: 'http://127.0.0.1:9/never', maxQueue: 5, batchSize: 1000, intervalMs: 60000, onDrop: (n, why) => drops.push([n, why]), fetchImpl: () => new Promise(() => {}) });
  for (let i = 0; i < 8; i++) f.enqueue({ seq: i });
  assert.equal(f.status().queued, 5);
  assert.deepEqual(drops, [[1, 'queue overflow'], [1, 'queue overflow'], [1, 'queue overflow']]);
  await f.close(50);
});
