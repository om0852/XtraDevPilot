// Audit webhook forwarder (design 6.3, A.5): POSTs batches of audit records to a
// customer-owned HTTPS endpoint. The local audit file stays the source of truth.
//   - batches of up to 100 records, or every 5 s;
//   - Authorization header value read from the env var named by authEnv (never a file);
//   - 2xx clears the batch; 408/429/5xx and network errors retry with backoff 1,2,4..60 s;
//     other 4xx drop the batch (reported through onDrop);
//   - at most 10 000 queued records; overflow drops the oldest (onDrop).

export function createWebhookForwarder({ url, authEnv, onDrop, fetchImpl, batchSize = 100, intervalMs = 5000, maxQueue = 10000, timeoutMs = 10000 } = {}) {
  const doFetch = fetchImpl || globalThis.fetch;
  let origin = null;
  try { origin = new URL(url).origin; } catch (e) {}
  const queue = [];
  let ok = true;
  let inflight = null;
  let backoffS = 0;
  let retryTimer = null;
  let closed = false;
  const drop = (count, reason) => { if (onDrop) { try { onDrop(count, reason); } catch (e) {} } };

  const tick = setInterval(() => { if (!retryTimer) flush(); }, intervalMs);
  if (tick.unref) tick.unref();

  function scheduleRetry() {
    backoffS = backoffS ? Math.min(60, backoffS * 2) : 1;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => { retryTimer = null; flush(); }, backoffS * 1000);
    if (retryTimer.unref) retryTimer.unref();
  }

  async function sendBatch() {
    const batch = queue.slice(0, batchSize);
    const headers = { 'Content-Type': 'application/json' };
    if (authEnv && process.env[authEnv]) headers.Authorization = process.env[authEnv];
    let res;
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), timeoutMs);
      if (t.unref) t.unref();
      res = await doFetch(url, { method: 'POST', headers, body: JSON.stringify({ events: batch }), signal: ctrl.signal });
      clearTimeout(t);
    } catch (e) {
      ok = false;
      scheduleRetry();
      return false;
    }
    if (res.status >= 200 && res.status < 300) {
      queue.splice(0, batch.length);
      ok = true;
      backoffS = 0;
      return true;
    }
    if (res.status === 408 || res.status === 429 || res.status >= 500) {
      ok = false;
      scheduleRetry();
      return false;
    }
    queue.splice(0, batch.length);
    ok = false;
    drop(batch.length, `http ${res.status}`);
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
    status() { return { origin, ok, queued: queue.length }; },
    /** Try to deliver what is queued, waiting at most capMs (shutdown: 2 s). */
    async close(capMs = 2000) {
      closed = true;
      clearInterval(tick);
      clearTimeout(retryTimer);
      retryTimer = null;
      await Promise.race([flush(), new Promise((r) => { const t = setTimeout(r, capMs); if (t.unref) t.unref(); })]);
    }
  };
}
