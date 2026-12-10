// `xtradevpilot audit export` (Phase 2 design 6.2, 6.8 M5/M6, 6.9 items 1 and 8):
// CSV or JSONL for a date range, plus a manifest with the export's sha256 and the
// verification result of the chains it covers.
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { createAuditLog } from './index.js';

export const CSV_COLUMNS = ['ts', 'chain', 'seq', 'src', 'event', 'client_name', 'client_via', 'agent', 'user_label', 'browser_id',
  'tab_origin', 'tool', 'action', 'category', 'decision', 'rule', 'outcome', 'error_code', 'duration_ms', 'policy_hash', 'args_json'];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FORMULA_RE = /^[\s]*[=+\-@]|^[\t\r]/;

/** One CSV cell: formula guard (CWE-1236), then RFC 4180 quoting. */
export function csvCell(v) {
  let s = v === undefined || v === null ? '' : String(v);
  if (FORMULA_RE.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

export function csvRow(record, chain) {
  const r = record || {};
  const client = r.client && typeof r.client === 'object' ? r.client : {};
  const values = {
    ts: r.ts, chain, seq: r.seq, src: r.src, event: r.event || '', client_name: client.name, client_via: client.via,
    agent: r.agent, user_label: r.userLabel, browser_id: r.browserId, tab_origin: r.tabOrigin, tool: r.tool, action: r.action,
    category: r.category, decision: r.decision, rule: r.rule, outcome: r.outcome, error_code: r.errorCode,
    duration_ms: r.durationMs, policy_hash: r.policyHash, args_json: r.args ? JSON.stringify(r.args) : ''
  };
  return CSV_COLUMNS.map((c) => csvCell(values[c])).join(',');
}

export class ExportError extends Error {
  constructor(message, exitCode) { super(message); this.exitCode = exitCode; }
}

const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
function packageVersion() {
  try { return createRequire(import.meta.url)('../../package.json').version; } catch (e) { return null; }
}

/**
 * Write the export and its manifest. Returns the manifest.
 * @param {{format?: 'csv'|'jsonl', from?: string, to?: string, decision?: string, tool?: string,
 *          includeExtension?: boolean, out?: string, dir?: string, licenseId?: string|null,
 *          resolveOut?: (p: string) => string}} opts
 *   resolveOut: path check (the CLI passes its policy-aware writePath).
 * @throws {ExportError} exitCode 2 (bad input or existing file) / 4 (no audit files)
 */
export function exportAudit(opts = {}) {
  const format = opts.format || 'jsonl';
  if (!['csv', 'jsonl'].includes(format)) throw new ExportError(`unknown --format "${format}" (use csv or jsonl)`, 2);
  const to = opts.to || isoDay(Date.now());
  const from = opts.from || isoDay(Date.now() - 30 * 86400000);
  for (const [name, v] of [['--from', from], ['--to', to]]) {
    if (!DATE_RE.test(v) || Number.isNaN(Date.parse(v)) || new Date(`${v}T00:00:00.000Z`).toISOString().slice(0, 10) !== v) throw new ExportError(`${name} must be a real date, YYYY-MM-DD`, 2);
  }
  if (from > to) throw new ExportError('--from is later than --to', 2);
  if (opts.decision && !['allow', 'deny'].includes(opts.decision)) throw new ExportError('--decision must be allow or deny', 2);
  const log = createAuditLog({ dir: opts.dir, readOnly: true });
  let any = false;
  try { any = fs.readdirSync(log.dir).some((n) => n.endsWith('.jsonl')); } catch (e) {}
  if (!any) throw new ExportError(`no audit files in ${log.dir}`, 4);

  const resolve = opts.resolveOut || ((p) => p);
  const outPath = resolve(opts.out || `xtradevpilot-audit-${from}_${to}.${format}`);
  const manifestPath = resolve(`${outPath}.manifest.json`);
  for (const p of [outPath, manifestPath]) if (fs.existsSync(p)) throw new ExportError(`${p} already exists; choose another --out`, 2);

  const includeExtension = !!opts.includeExtension;
  const fd = fs.openSync(outPath, 'wx', 0o600);
  const hash = crypto.createHash('sha256');
  const write = (s) => { fs.writeSync(fd, s); hash.update(s, 'utf8'); };
  let count = 0;
  try {
    if (format === 'csv') write(CSV_COLUMNS.join(',') + '\r\n');
    for (const { chain, line, record } of log.records({ from, to, includeExtension })) {
      if (opts.decision && record.decision !== opts.decision) continue;
      if (opts.tool && record.tool !== opts.tool) continue;
      write(format === 'csv' ? csvRow(record, chain) + '\r\n' : line + '\n');
      count++;
    }
  } finally {
    fs.closeSync(fd);
  }
  const verified = log.verify({ from, to, includeExtension });
  let host = 'unknown', osUser = 'unknown';
  try { host = os.hostname(); osUser = os.userInfo().username; } catch (e) {}
  const manifest = {
    exportedAt: new Date().toISOString(), host, osUser, from, to,
    filters: { decision: opts.decision || null, tool: opts.tool || null, includeExtension },
    format, records: count, file: outPath, sha256: hash.digest('hex'),
    chains: verified.chains, ok: verified.ok,
    xtradevpilotVersion: packageVersion(), licenseId: opts.licenseId || null
  };
  try {
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  } catch (e) {
    try { fs.unlinkSync(outPath); } catch (e2) {}
    throw new ExportError(`could not write the manifest (${e.message}); the export was removed`, 1);
  }
  return manifest;
}
