import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createAuditLog, GENESIS } from '../../src/audit/index.js';
import { exportAudit, csvCell, csvRow, ExportError } from '../../src/audit/export.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'xdp-export-'));
const today = new Date().toISOString().slice(0, 10);
const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

function seed(dir) {
  const log = createAuditLog({ dir });
  log.append({ client: { via: 'mcp', name: 'claude-code' }, tool: 'click_element', category: 'input', decision: 'allow', outcome: 'ok', args: { selector: '#a' }, tabOrigin: 'https://app.example.com' });
  log.append({ client: { via: 'ws', name: 'xtraos' }, tool: 'navigate', decision: 'deny', rule: 'user:domains.allow', outcome: 'error', errorCode: 'POLICY_DENIED' });
  log.append({ tool: 'type_text', decision: 'allow', outcome: 'ok', rule: '=HYPERLINK("http://evil")', userLabel: '\t=cmd' });
  log.close();
  return log;
}

test('JSONL export: original lines, manifest with sha256 and verified chains', () => {
  const dir = tmp(); seed(dir);
  const out = path.join(dir, 'out.jsonl');
  const m = exportAudit({ dir, out, format: 'jsonl' });
  const text = fs.readFileSync(out, 'utf8');
  assert.equal(m.records, 3);
  assert.equal(m.sha256, sha(text));
  assert.equal(m.ok, true);
  const src = fs.readFileSync(path.join(dir, fs.readdirSync(dir).find((n) => n.startsWith('bridge-'))), 'utf8');
  assert.equal(text, src, 'lines are exported exactly as stored');
  assert.deepEqual(JSON.parse(fs.readFileSync(out + '.manifest.json', 'utf8')).filters, { decision: null, tool: null, includeExtension: false });
});

test('CSV export: columns, client mapping, formula guard, filters', () => {
  const dir = tmp(); seed(dir);
  const out = path.join(dir, 'deny.csv');
  const m = exportAudit({ dir, out, format: 'csv', decision: 'deny' });
  const lines = fs.readFileSync(out, 'utf8').split('\r\n').filter(Boolean);
  assert.equal(m.records, 1);
  assert.match(lines[0], /^ts,chain,seq,src,event,client_name,client_via/);
  assert.match(lines[1], /,bridge,2,bridge,,xtraos,ws,/);
  const all = path.join(dir, 'all.csv');
  exportAudit({ dir, out: all, format: 'csv' });
  const text = fs.readFileSync(all, 'utf8');
  assert.ok(text.includes(`"'=HYPERLINK(""http://evil"")"`), 'formula cell neutralised and quoted');
  assert.ok(text.includes("'\t=cmd"), 'tab-prefixed formula neutralised');
});

test('csvCell guards every formula prefix', () => {
  for (const v of ['=1+1', '+1', '-1', '@SUM(A1)', ' =1', '\t1', '\r1']) assert.ok(csvCell(v).replace(/^"/, '').startsWith("'"), JSON.stringify(v));
  assert.equal(csvCell('plain'), 'plain');
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvRow({ ts: 't', event: 'audit_anchor' }, 'bridge').split(',').length, 21);
});

test('bad input exits 2; no audit files exits 4; never overwrites', () => {
  const dir = tmp();
  assert.throws(() => exportAudit({ dir, format: 'xml' }), (e) => e instanceof ExportError && e.exitCode === 2);
  assert.throws(() => exportAudit({ dir, from: '2026-13-01' }), (e) => e.exitCode === 2);
  assert.throws(() => exportAudit({ dir, from: '2026-12-10', to: '2026-12-01' }), (e) => e.exitCode === 2);
  assert.throws(() => exportAudit({ dir }), (e) => e.exitCode === 4);
  seed(dir);
  const out = path.join(dir, 'x.jsonl');
  exportAudit({ dir, out });
  assert.throws(() => exportAudit({ dir, out }), (e) => e.exitCode === 2 && /already exists/.test(e.message));
});

test('no matching records: an empty export, exit-0 manifest', () => {
  const dir = tmp(); seed(dir);
  const m = exportAudit({ dir, out: path.join(dir, 'none.jsonl'), tool: 'nothing_like_this' });
  assert.equal(m.records, 0); assert.equal(m.ok, true);
});

test('verify with --from: a tampered first record in range is caught (no shortcut)', () => {
  const dir = tmp();
  // day 1 (yesterday), then day 2 (today)
  const y = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const l1 = JSON.stringify({ v: 1, src: 'bridge', ts: `${y}T10:00:00.000Z`, seq: 1, prev: GENESIS, tool: 'a' });
  fs.writeFileSync(path.join(dir, `bridge-${y}.jsonl`), l1 + '\n');
  const good = JSON.stringify({ v: 1, src: 'bridge', ts: `${today}T10:00:00.000Z`, seq: 2, prev: sha(l1), tool: 'b' });
  fs.writeFileSync(path.join(dir, `bridge-${today}.jsonl`), good + '\n');
  const log = createAuditLog({ dir, readOnly: true });
  assert.equal(log.verify({ from: today }).ok, true);
  const forged = JSON.stringify({ v: 1, src: 'bridge', ts: `${today}T10:00:00.000Z`, seq: 2, prev: 'f'.repeat(64), tool: 'b' });
  fs.writeFileSync(path.join(dir, `bridge-${today}.jsonl`), forged + '\n');
  const v = createAuditLog({ dir, readOnly: true }).verify({ from: today });
  assert.equal(v.ok, false);
  assert.match(v.chains[0].brokenAt.reason, /does not link/);
});

test('verify --from walks back past an empty file before the range', () => {
  const dir = tmp();
  const d1 = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
  const d2 = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const l1 = JSON.stringify({ v: 1, src: 'bridge', ts: `${d1}T10:00:00.000Z`, seq: 1, prev: GENESIS, tool: 'a' });
  fs.writeFileSync(path.join(dir, `bridge-${d1}.jsonl`), l1 + '\n');
  fs.writeFileSync(path.join(dir, `bridge-${d2}.jsonl`), '');
  const l2 = JSON.stringify({ v: 1, src: 'bridge', ts: `${today}T10:00:00.000Z`, seq: 2, prev: sha(l1), tool: 'b' });
  fs.writeFileSync(path.join(dir, `bridge-${today}.jsonl`), l2 + '\n');
  assert.equal(createAuditLog({ dir, readOnly: true }).verify({ from: today }).ok, true);
  assert.throws(() => exportAudit({ dir, from: '2026-02-30' }), (e) => e.exitCode === 2);
});
