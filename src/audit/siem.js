// SIEM formats for the audit webhook (trust pack design 6.4, 6.5 items 19-21, 6.6 item 12):
// generic (unchanged), Splunk HEC, Microsoft Sentinel (Azure Monitor Logs Ingestion API) and
// Datadog Logs v2. Only the body, URL and headers differ; the forwarder's queue, retries and
// drop records are shared.
import fs from 'node:fs';

// Datadog log intake per site (full literals; the repo-hygiene test allow-lists these hosts).
export const DATADOG_INTAKE = {
  'datadoghq.com': 'https://http-intake.logs.datadoghq.com/api/v2/logs',
  'datadoghq.eu': 'https://http-intake.logs.datadoghq.eu/api/v2/logs',
  'us3.datadoghq.com': 'https://http-intake.logs.us3.datadoghq.com/api/v2/logs',
  'us5.datadoghq.com': 'https://http-intake.logs.us5.datadoghq.com/api/v2/logs',
  'ap1.datadoghq.com': 'https://http-intake.logs.ap1.datadoghq.com/api/v2/logs',
  'ddog-gov.com': 'https://http-intake.logs.ddog-gov.com/api/v2/logs'
};
export const SENTINEL_MAX_BYTES = 900 * 1024;

/** The URL a batch goes to. */
export function endpoint(config) {
  const fmt = config.format || 'generic';
  if (fmt === 'datadog') return config.url || DATADOG_INTAKE[(config.datadog && config.datadog.site) || 'datadoghq.com'] || null;
  if (fmt === 'sentinel') {
    const s = config.sentinel || {};
    if (!/^dcr-[0-9a-f]{32}$/.test(s.dcrImmutableId || '') || !/^Custom-[A-Za-z0-9_]{1,100}$/.test(s.streamName || '')) return null;
    return `${String(config.url).replace(/\/+$/, '')}/dataCollectionRules/${s.dcrImmutableId}/streams/${s.streamName}?api-version=2023-01-01`;
  }
  return config.url || null;
}

/** The secret, read fresh before every POST: authFile (re-read) wins over authEnv. */
export function readAuth(config) {
  if (config.authFile) {
    try { return fs.readFileSync(config.authFile, 'utf8').trim() || null; } catch (e) { return null; }
  }
  return config.authEnv ? (process.env[config.authEnv] || null) : null;
}

function authHeaders(config, secret) {
  if (!secret) return {};
  const fmt = config.format || 'generic';
  if (fmt === 'splunk-hec') return { Authorization: `Splunk ${secret}` };
  if (fmt === 'sentinel') return { Authorization: `Bearer ${secret}` };
  if (fmt === 'datadog') return { 'DD-API-KEY': secret };
  return { Authorization: secret };
}

const epochSeconds = (ts) => { const t = Date.parse(ts); return Number.isNaN(t) ? Date.now() / 1000 : t / 1000; };

function sentinelRow(r) {
  const row = { TimeGenerated: r.ts };
  for (const [k, v] of Object.entries(r)) {
    if (k === 'ts') continue;
    row[k] = v && typeof v === 'object' ? JSON.stringify(v) : v;
  }
  return row;
}

function datadogEntry(r, config) {
  const what = r.event || r.tool || r.action || 'record';
  return {
    ddsource: 'xtradevpilot', service: (config.datadog && config.datadog.service) || 'xtradevpilot', hostname: r.host || undefined,
    message: `${what} ${r.outcome || ''} ${r.tabOrigin || ''}`.replace(/\s+/g, ' ').trim(), xdp: r
  };
}

/**
 * Turn a batch into HTTP requests: [{url, headers, body, count}]. Sentinel batches are split
 * to stay under its 1 MB limit. Throws on a config that cannot produce a request.
 */
export function formatBatch(records, config) {
  const fmt = config.format || 'generic';
  const url = endpoint(config);
  if (!url) throw new Error(`no endpoint for webhook format ${fmt}`);
  const secret = readAuth(config);
  // A configured secret that can't be read right now (file mid-rotation, env unset): retry later
  // rather than send an unauthenticated request that the SIEM would reject and we would drop.
  if (!secret && (config.authFile || config.authEnv)) { const e = new Error('webhook auth is not readable yet'); e.retry = true; throw e; }
  const headers = { 'Content-Type': 'application/json', ...authHeaders(config, secret) };
  if (fmt === 'splunk-hec') {
    const body = records.map((r) => JSON.stringify({ time: epochSeconds(r.ts), host: r.host, source: 'xtradevpilot', sourcetype: 'xtradevpilot:audit', event: r })).join('\n');
    return [{ url, headers, body, count: records.length }];
  }
  if (fmt === 'datadog') return [{ url, headers, body: JSON.stringify(records.map((r) => datadogEntry(r, config))), count: records.length }];
  if (fmt === 'sentinel') {
    const out = [];
    let rows = [], size = 2;
    for (const r of records) {
      const row = JSON.stringify(sentinelRow(r));
      const bytes = Buffer.byteLength(row, 'utf8');
      if (rows.length && size + bytes + 1 > SENTINEL_MAX_BYTES) { out.push({ url, headers, body: `[${rows.join(',')}]`, count: rows.length }); rows = []; size = 2; }
      rows.push(row); size += bytes + 1;
    }
    if (rows.length) out.push({ url, headers, body: `[${rows.join(',')}]`, count: rows.length });
    return out;
  }
  return [{ url, headers, body: JSON.stringify({ events: records }), count: records.length }];
}
