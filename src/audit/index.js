// Hash-chained local audit log (design 6.3, 14.4, 14.10 R6).
//
// Files (one dir, default $XTRADEVPILOT_HOME/audit or XTRADEVPILOT_AUDIT_DIR):
//   bridge-YYYY-MM-DD.jsonl                     the bridge chain (one writer per machine)
//   extension-<installSessionId>-YYYY-MM-DD.jsonl  each browser's own chain, written byte-for-byte
// A record's hash is sha256 of its JSON line (without the newline); the next record's
// `prev` is that hash. Genesis prev is 64 zeros. Records about extension chains (gaps,
// anchors, sessions) live in the bridge chain.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { xtradevpilotHome } from '../util/safe-path.js';

export const GENESIS = '0'.repeat(64);
const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const day = (ts) => new Date(ts).toISOString().slice(0, 10);
const DAY_MS = 86400000;

export function auditDir() {
  return process.env.XTRADEVPILOT_AUDIT_DIR ? path.resolve(process.env.XTRADEVPILOT_AUDIT_DIR) : path.join(xtradevpilotHome(), 'audit');
}

// bridge-YYYY-MM-DD.jsonl for the default port; bridge-p<port>-YYYY-MM-DD.jsonl for a bridge on
// another port (e.g. the 42820 fallback), so two bridges never interleave one chain.
const BRIDGE_RE = /^bridge-(?:p(\d+)-)?(\d{4}-\d{2}-\d{2})\.jsonl$/;
const bridgeChainOf = (n) => { const m = BRIDGE_RE.exec(n); return m && m[1] ? `bridge-p${m[1]}` : 'bridge'; };
const bridgeDayOf = (n) => BRIDGE_RE.exec(n)[2];
const EXT_RE = /^extension-(.+)-(\d{4}-\d{2}-\d{2})\.jsonl$/;
const safeId = (id) => String(id || 'unknown').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80);

function listFiles(dir) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) { return { bridge: [], ext: new Map() }; }
  const bridge = names.filter((n) => BRIDGE_RE.test(n)).sort((a, b) => bridgeDayOf(a).localeCompare(bridgeDayOf(b)));
  const ext = new Map();
  for (const n of names) {
    const m = EXT_RE.exec(n);
    if (!m) continue;
    if (!ext.has(m[1])) ext.set(m[1], []);
    ext.get(m[1]).push(n);
  }
  for (const list of ext.values()) list.sort((a, b) => EXT_RE.exec(a)[2].localeCompare(EXT_RE.exec(b)[2]));
  return { bridge, ext };
}

function readLines(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return []; }
  return text.split('\n').filter((l) => l.length);
}

// The last complete line of a file; truncates a partial last line (crash mid-write).
function lastLineRepairing(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return { line: null, truncated: 0 }; }
  if (!text) return { line: null, truncated: 0 };
  let truncated = 0;
  if (!text.endsWith('\n')) {
    const cut = text.lastIndexOf('\n') + 1;
    truncated = Buffer.byteLength(text.slice(cut));
    text = text.slice(0, cut);
    fs.writeFileSync(file, text);
  }
  const lines = text.split('\n').filter((l) => l.length);
  // A complete-looking but unparseable last line is also cut away.
  while (lines.length) {
    try { JSON.parse(lines[lines.length - 1]); break; } catch (e) {
      truncated += Buffer.byteLength(lines.pop()) + 1;
      fs.writeFileSync(file, lines.length ? lines.join('\n') + '\n' : '');
    }
  }
  return { line: lines.length ? lines[lines.length - 1] : null, truncated };
}

/**
 * @param {{dir?: string, retentionDays?: number, readOnly?: boolean, onRecord?: (record: object) => void}} opts
 *   onRecord: called with every record written (bridge and extension), e.g. for the webhook.
 */
export function createAuditLog(opts = {}) {
  const dir = opts.dir || auditDir();
  // chain: 'bridge' (default port) or 'bridge-p<port>'.
  const chain = opts.chain || 'bridge';
  const mine = (n) => bridgeChainOf(n) === chain;
  const readOnly = !!opts.readOnly;
  let retentionDays = opts.retentionDays || 30;
  const onRecord = typeof opts.onRecord === 'function' ? opts.onRecord : null;
  const host = os.hostname();
  let osUser = 'unknown';
  try { osUser = os.userInfo().username; } catch (e) {}
  let seq = 0;
  let prev = GENESIS;
  let lastRetentionDay = null;
  const extState = new Map(); // id -> { lastSeq, lastHash }
  let fd = null, fdFile = null; // open handle of the current bridge file (see writeLine)

  if (!readOnly) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const bridge = listFiles(dir).bridge.filter(mine);
    let truncatedTotal = 0;
    // The newest file may be empty or only hold a torn line: walk back to the last record (review #11).
    for (let i = bridge.length - 1; i >= 0; i--) {
      const { line, truncated } = lastLineRepairing(path.join(dir, bridge[i]));
      truncatedTotal += truncated;
      if (line) { const r = JSON.parse(line); seq = r.seq || 0; prev = sha256(line); break; }
    }
    if (truncatedTotal) writeRecord({ event: 'audit_recovered', truncatedBytes: truncatedTotal });
    applyRetention();
  }

  function bridgeFile(ts) { return path.join(dir, `${chain}-${day(ts)}.jsonl`); }

  // One open handle for the current bridge file: an open+close per record costs
  // milliseconds on Windows (antivirus), the target is under 1 ms (6.7).
  function writeLine(file, line) {
    if (fd === null || fdFile !== file) {
      if (fd !== null) { try { fs.closeSync(fd); } catch (e) {} }
      fd = fs.openSync(file, 'a', 0o600);
      fdFile = file;
    }
    fs.writeSync(fd, line + '\n');
  }

  function writeRecord(event) {
    if (readOnly) throw new Error('audit log opened read-only');
    const ts = Date.now();
    if (lastRetentionDay !== day(ts)) applyRetention(ts);
    const record = { v: 1, src: 'bridge', ts: new Date(ts).toISOString(), seq: seq + 1, prev, host, osUser, ...event };
    // server-controlled fields always win over what the event says (14.8 M3)
    record.v = 1; record.src = 'bridge'; record.seq = seq + 1; record.prev = prev; record.host = host; record.osUser = osUser;
    const line = JSON.stringify(record);
    writeLine(bridgeFile(ts), line);
    seq = record.seq;
    prev = sha256(line);
    if (onRecord) { try { onRecord(record); } catch (e) {} }
    return { seq, hash: prev };
  }

  function applyRetention(now = Date.now()) {
    lastRetentionDay = day(now);
    if (readOnly) return;
    const cutoff = day(now - retentionDays * DAY_MS);
    const { bridge: allBridge, ext } = listFiles(dir);
    const bridge = allBridge.filter(mine);
    const oldBridge = bridge.filter((n) => bridgeDayOf(n) < cutoff);
    // Never delete the file we are writing to.
    const doomed = oldBridge.filter((n) => n !== path.basename(bridgeFile(now)));
    if (doomed.length) {
      const newest = doomed[doomed.length - 1];
      const lines = readLines(path.join(dir, newest));
      for (let j = lines.length - 1; j >= 0; j--) {
        let last; try { last = JSON.parse(lines[j]); } catch (e) { continue; }
        lastRetentionDay = day(now); // avoid recursion from writeRecord
        writeRecord({ event: 'audit_anchor', file: newest, lastSeq: last.seq, lastHash: sha256(lines[j]) });
        break;
      }
      for (const n of doomed) {
        if (fdFile === path.join(dir, n)) { try { fs.closeSync(fd); } catch (e) {} fd = null; fdFile = null; }
        try { fs.unlinkSync(path.join(dir, n)); } catch (e) {}
      }
    }
    for (const [id, files] of ext) {
      const old = files.filter((n) => EXT_RE.exec(n)[2] < cutoff);
      if (!old.length) continue;
      const newest = old[old.length - 1];
      const lines = readLines(path.join(dir, newest));
      for (let j = lines.length - 1; j >= 0; j--) {
        let last; try { last = JSON.parse(lines[j]); } catch (e) { continue; }
        writeRecord({ event: 'ext_anchor', installSessionId: id, file: newest, lastSeq: last.seq, lastHash: sha256(lines[j]) });
        break;
      }
      for (const n of old) { try { fs.unlinkSync(path.join(dir, n)); } catch (e) {} }
    }
  }

  function extStateOf(id) {
    const key = safeId(id);
    if (extState.has(key)) return extState.get(key);
    const files = listFiles(dir).ext.get(key) || [];
    let st = { lastSeq: 0, lastHash: null };
    for (let i = files.length - 1; i >= 0 && !st.lastHash; i--) {
      const { line } = readOnly ? { line: readLines(path.join(dir, files[i])).pop() || null } : lastLineRepairing(path.join(dir, files[i]));
      if (line) { try { st = { lastSeq: JSON.parse(line).seq || 0, lastHash: sha256(line) }; } catch (e) {} }
    }
    extState.set(key, st);
    return st;
  }

  return {
    dir,
    get lastSeq() { return seq; },
    get currentFile() { return bridgeFile(Date.now()); },
    setRetentionDays(n) { if (typeof n === 'number' && n > 0) retentionDays = n; },
    append(event) { return writeRecord(event); },

    lastAckedSeq(installSessionId) { return extStateOf(installSessionId).lastSeq; },

    /** Write an extension's lines unchanged. Returns {lastAckedSeq, gap}. */
    appendExtensionLines(installSessionId, lines) {
      if (readOnly) throw new Error('audit log opened read-only');
      const key = safeId(installSessionId);
      const st = extStateOf(key);
      let gap = null;
      for (const line of lines || []) {
        if (typeof line !== 'string' || line.length > 16384) continue;
        let rec;
        try { rec = JSON.parse(line); } catch (e) { continue; }
        if (typeof rec.seq !== 'number' || rec.seq <= st.lastSeq) continue; // duplicate or old
        const expected = st.lastHash || GENESIS;
        const contiguous = rec.seq === st.lastSeq + 1 && rec.prev === expected;
        if (!contiguous && !(st.lastSeq === 0 && st.lastHash === null && rec.prev === GENESIS)) {
          gap = { installSessionId: key, fromSeq: st.lastSeq + 1, toSeq: rec.seq - 1, expectedPrev: expected, gotPrev: rec.prev, atSeq: rec.seq };
          writeRecord({ event: 'audit_gap', ...gap });
        }
        const ts = Date.parse(rec.ts) || Date.now();
        fs.appendFileSync(path.join(dir, `extension-${key}-${day(ts)}.jsonl`), line + '\n', { mode: 0o600 });
        st.lastSeq = rec.seq;
        st.lastHash = sha256(line);
        if (onRecord) { try { onRecord(rec); } catch (e) {} }
      }
      return { lastAckedSeq: st.lastSeq, gap };
    },

    /** Verify every chain. Returns {ok, chains: [{chain, checked, brokenAt?, anchorMissing?}]} */
    verify({ from } = {}) {
      const { bridge, ext } = listFiles(dir);
      const chains = [];
      // Bridge chain, plus the records the extension checks need.
      const anchors = new Set();
      const extAnchors = new Map();
      const gaps = new Map();
      const bridgeLines = [];
      for (const n of bridge) {
        for (const line of readLines(path.join(dir, n))) {
          bridgeLines.push({ file: n, line });
          let r; try { r = JSON.parse(line); } catch (e) { continue; }
          if (r.event === 'audit_anchor') anchors.add(r.lastHash);
          if (r.event === 'ext_anchor') { if (!extAnchors.has(r.installSessionId)) extAnchors.set(r.installSessionId, new Set()); extAnchors.get(r.installSessionId).add(r.lastHash); }
          if (r.event === 'audit_gap') gaps.set(`${r.installSessionId}|${r.atSeq}|${r.expectedPrev}|${r.gotPrev}`, true);
        }
      }
      const checkChain = (name, entries, firstOk, gapOk) => {
        const res = { chain: name, checked: 0 };
        let expected = null;
        for (const { file, line } of entries) {
          let r;
          try { r = JSON.parse(line); } catch (e) { res.brokenAt = { file, reason: 'unparseable line' }; return res; }
          if (expected === null) {
            if (!firstOk(r.prev)) { res.anchorMissing = true; res.brokenAt = { file, seq: r.seq, reason: 'first record does not start the chain and no anchor matches' }; return res; }
          } else if (r.prev !== expected && !gapOk(r, expected)) {
            res.brokenAt = { file, seq: r.seq, reason: 'prev does not match the previous record' };
            return res;
          }
          expected = sha256(line);
          res.checked++;
        }
        return res;
      };
      const inRange = (n, re, idx) => !from || re.exec(n)[idx] >= from;
      const chainNames = [...new Set(bridge.map(bridgeChainOf))];
      for (const name of chainNames) {
        const entries = bridgeLines.filter((e) => bridgeChainOf(e.file) === name && inRange(e.file, BRIDGE_RE, 2));
        chains.push(checkChain(name, entries, (p) => p === GENESIS || anchors.has(p) || !!from, () => false));
      }
      for (const [id, files] of ext) {
        const entries = [];
        for (const n of files) if (inRange(n, EXT_RE, 2)) for (const line of readLines(path.join(dir, n))) entries.push({ file: n, line });
        const anc = extAnchors.get(id) || new Set();
        chains.push(checkChain(`extension:${id}`, entries,
          (p) => p === GENESIS || anc.has(p) || !!from || [...gaps.keys()].some((k) => k.startsWith(`${id}|`) && k.endsWith(`|${p}`)),
          (r, expected) => gaps.has(`${id}|${r.seq}|${expected}|${r.prev}`)));
      }
      return { ok: chains.every((c) => !c.brokenAt), chains };
    },

    /** The newest n records of the bridge chain (or one extension chain). */
    tail(n = 20, { extension } = {}) {
      const { bridge, ext } = listFiles(dir);
      const files = extension ? (ext.get(safeId(extension)) || []) : bridge.filter(mine);
      const out = [];
      for (let i = files.length - 1; i >= 0 && out.length < n; i--) {
        const lines = readLines(path.join(dir, files[i]));
        for (let j = lines.length - 1; j >= 0 && out.length < n; j--) { try { out.unshift(JSON.parse(lines[j])); } catch (e) {} }
      }
      return out;
    },

    sessions() { return [...listFiles(dir).ext.keys()]; },
    close() { if (fd !== null) { try { fs.closeSync(fd); } catch (e) {} fd = null; fdFile = null; } }
  };
}
