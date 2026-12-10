// Audit webhook forwarder (design 6.3, A.5; SIEM formats: trust pack 6.4, 6.5 items 19-21).
// POSTs batches of audit records to a customer-owned endpoint. The local audit file stays the
// source of truth.
//   - batches of up to 100 records, or every 5 s;
//   - the auth secret is re-read before every POST (authFile, else authEnv);
//   - 2xx clears the batch; 408/429/5xx and network errors retry with backoff 1,2,4..60 s;
//   - 401: retry after re-reading auth; after 3 in a row the batch is dropped (reason 'auth');
//   - 413: the batch is split in half and retried; a single record that is too large is dropped;
//   - other 4xx drop the batch; a format error drops it (reason 'format'), never an endless retry;
//   - at most 10 000 queued records; overflow drops the oldest (onDrop).
import { formatBatch, endpoint } from './siem.js';

export function createWebhookForwarder({ config, url, authEnv, onDrop, fetchImpl, batchSize = 100, intervalMs = 5000, maxQueue = 10000, timeoutMs = 10000 } = {}) {
  const cfg = config || { url, authEnv, format: 'generic' };
  const doFetch = fetchImpl || globalThis.fetch;
  let origin = null;
  try { origin = new URL(endpoint(cfg)).origin; } catch (e) {}
  const queue = [];
  let ok = true;
  let inflight = null;
  let backoffS = 0;
  let retryTimer = null;
  let closed = false;
  let unauthorized = 0;
  let take = batchSize;
  const drop = (count, reason) => { if (onDrop) { try { onDrop(count, reason); } catch (e) {} } };

  const tick = setInterval(() => { if (!retryTimer) flush(); }, intervalMs);
  if (tick.unref) tick.unref();

  function scheduleRetry() {
    backoffS = backoffS ? Math.min(60, backoffS * 2) : 1;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => { retryTimer = null; flush(); }, backoffS * 1000);
    if (retryTimer.unref) retryTimer.unref();
  }

  async function post(req) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    if (t.unref) t.unref();
    try { return await doFetch(req.url, { method: 'POST', headers: req.headers, body: req.body, signal: ctrl.signal }); }
    finally { clearTimeout(t); }
  }

  // Returns true when the head of the queue was consumed (sent or dropped).
  async function sendBatch() {
    const n = Math.min(take, queue.length);
    const batch = queue.slice(0, n);
    let requests;
    try { requests = formatBatch(batch, cfg); } catch (e) {
      if (e.retry) { ok = false; scheduleRetry(); return false; }
      queue.splice(0, n); ok = false; drop(n, 'format'); return true;
    }
    // A batch split into several requests (Sentinel): records already delivered leave the queue
    // at once, so a later failure never re-sends or drops them.
    let sent = 0;
    const settle = () => { if (sent) { queue.splice(0, sent); } };
    for (const req of requests) {
      let res;
      try { res = await post(req); } catch (e) { settle(); ok = false; scheduleRetry(); return false; }
      if (res.status >= 200 && res.status < 300) { sent += req.count; continue; }
      settle();
      const left = n - sent;
      if (res.status === 401) {
        unauthorized++;
        if (unauthorized >= 3) { queue.splice(0, left); unauthorized = 0; ok = false; drop(left, 'auth'); return true; }
        ok = false; scheduleRetry(); return false;
      }
      if (res.status === 413) {
        if (left === 1) { queue.splice(0, 1); drop(1, 'too large'); take = batchSize; return true; }
        take = Math.max(1, Math.floor(left / 2)); return true;
      }
      if (res.status === 408 || res.status === 429 || res.status >= 500) { ok = false; scheduleRetry(); return false; }
      queue.splice(0, left); ok = false; drop(left, `http ${res.status}`); return true;
    }
    queue.splice(0, n);
    ok = true; backoffS = 0; unauthorized = 0;
    if (take < batchSize) take = Math.min(batchSize, take * 2);
    return true;
  }

  async function flush() {
    if (inflight) return inflight;
    if (!queue.length || !origin) return;
    inflight = (async () => {
      try {
        while (queue.length) {
          const progressed = await sendBatch();
          if (!progressed) break;
        }
      } finally { inflight = null; }
    })();
    return inflight;
  }

  return {
    origin,
    enqueue(record) {
      if (closed || !origin) return;
      queue.push(record);
      if (queue.length > maxQueue) {
        const extra = queue.length - maxQueue;
        queue.splice(0, extra);
        drop(extra, 'queue overflow');
      }
      if (queue.length >= batchSize && !retryTimer) flush();
    },
    flush,
    status() { return { origin, format: cfg.format || 'generic', ok, queued: queue.length }; },
    /** Try to deliver what is queued, waiting at most capMs (shutdown: 2 s). */
    async close(capMs = 2000) {
      closed = true;
      clearInterval(tick);
      clearTimeout(retryTimer);
      retryTimer = null;
      // The cap timer stays referenced: with a hung endpoint nothing else may keep the event loop
      // alive, and an unref'd timer would end the process (or a test) before close() returns.
      let capTimer;
      await Promise.race([flush(), new Promise((r) => { capTimer = setTimeout(r, capMs); })]);
      clearTimeout(capTimer);
    }
  };
}
