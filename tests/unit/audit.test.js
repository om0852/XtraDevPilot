import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createAuditLog, GENESIS } from '../../src/audit/index.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'xdp-audit-'));
const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

test('records form a hash chain that verifies, and tampering breaks it', () => {
  const dir = tmp();
  const log = createAuditLog({ dir });
  for (let i = 0; i < 5; i++) log.append({ tool: 'click_element', outcome: 'ok', i });
  const file = log.currentFile;
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(JSON.parse(lines[0]).prev, GENESIS);
  assert.equal(JSON.parse(lines[1]).prev, sha(lines[0]));
  assert.equal(log.verify().ok, true);
  lines[2] = lines[2].replace('"i":2', '"i":99');
  fs.writeFileSync(file, lines.join('\n') + '\n');
  const v = createAuditLog({ dir, readOnly: true }).verify();
  assert.equal(v.ok, false);
  assert.equal(v.chains[0].brokenAt.seq, 4);
});

test('server-controlled fields cannot be set by the event', () => {
  const log = createAuditLog({ dir: tmp() });
  log.append({ tool: 'x' });
  const r = log.append({ seq: 999, prev: 'f'.repeat(64), src: 'extension', host: 'spoof', tool: 'y' });
  assert.equal(r.seq, 2);
  const last = log.tail(1)[0];
  assert.equal(last.src, 'bridge'); assert.notEqual(last.host, 'spoof'); assert.equal(last.seq, 2);
});

test('the chain continues across restarts; a partial last line is truncated and recorded', () => {
  const dir = tmp();
  const a = createAuditLog({ dir });
  a.append({ tool: 'one' }); a.append({ tool: 'two' });
  fs.appendFileSync(a.currentFile, '{"v":1,"src":"bridge","seq":3,"pr');
  const b = createAuditLog({ dir });
  const tail = b.tail(5);
  assert.equal(tail.at(-1).event, 'audit_recovered');
  assert.ok(tail.at(-1).truncatedBytes > 0);
  b.append({ tool: 'three' });
  assert.equal(b.verify().ok, true);
  assert.equal(b.lastSeq, 4);
});

test('retention deletes old files after writing an anchor, and verify accepts the anchor', () => {
  const dir = tmp();
  // A chain written "40 days ago".
  const old = createAuditLog({ dir });
  old.append({ tool: 'old-1' }); old.append({ tool: 'old-2' });
  const oldName = `bridge-${new Date(Date.now() - 40 * 86400000).toISOString().slice(0, 10)}.jsonl`;
  fs.renameSync(old.currentFile, path.join(dir, oldName));
  const log = createAuditLog({ dir, retentionDays: 30 });
  assert.equal(fs.existsSync(path.join(dir, oldName)), false);
  const anchor = log.tail(5).find((r) => r.event === 'audit_anchor');
  assert.ok(anchor && anchor.file === oldName && anchor.lastSeq === 2);
  log.append({ tool: 'new' });
  assert.equal(log.verify().ok, true);
});

test('extension lines are stored byte for byte; gaps are recorded and accepted by verify', () => {
  const dir = tmp();
  const log = createAuditLog({ dir });
  const mk = (seq, prev) => JSON.stringify({ v: 1, src: 'extension', ts: new Date().toISOString(), seq, prev, tool: 'get_dom_snapshot' });
  const l1 = mk(1, GENESIS); const l2 = mk(2, sha(l1));
  let r = log.appendExtensionLines('sessA', [l1, l2, l2]);
  assert.equal(r.lastAckedSeq, 2); assert.equal(r.gap, null);
  // The ring overflowed while offline: seq 3-9 were lost, seq 10 continues from its own prev.
  const l10 = mk(10, sha('lost line'));
  r = log.appendExtensionLines('sessA', [l10]);
  assert.equal(r.lastAckedSeq, 10);
  assert.deepEqual([r.gap.fromSeq, r.gap.toSeq], [3, 9]);
  const extFile = fs.readdirSync(dir).find((n) => n.startsWith('extension-sessA-'));
  assert.deepEqual(fs.readFileSync(path.join(dir, extFile), 'utf8').trim().split('\n'), [l1, l2, l10]);
  const v = log.verify();
  assert.equal(v.ok, true, JSON.stringify(v));
  assert.equal(createAuditLog({ dir, readOnly: true }).lastAckedSeq('sessA'), 10, 'lastAckedSeq survives a restart');
});

test('readOnly never truncates or deletes', () => {
  const dir = tmp();
  const a = createAuditLog({ dir });
  a.append({ tool: 'x' });
  fs.appendFileSync(a.currentFile, '{"partial');
  const before = fs.readFileSync(a.currentFile, 'utf8');
  createAuditLog({ dir, readOnly: true }).tail(5);
  assert.equal(fs.readFileSync(a.currentFile, 'utf8'), before);
});

test('an append stays under 1 ms at p95', () => {
  const log = createAuditLog({ dir: tmp() });
  const times = [];
  for (let i = 0; i < 1000; i++) {
    const t0 = performance.now();
    log.append({ tool: 'click_element', category: 'input', args: { selector: '#save' }, decision: 'allow', outcome: 'ok', durationMs: 12 });
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  assert.ok(times[949] < 1, `p95 ${times[949]} ms`);
});
