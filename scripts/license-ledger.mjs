#!/usr/bin/env node
// Vendor-only license ledger (Phase 2 design 6.4, 6.8 B4, 6.9 item 2). Lives in the signing
// folder, outside the repo: $XTRADEVPILOT_LICENSE_SIGNING_DIR or ~/.xtradevpilot-license-signing.
//
//   node scripts/license-ledger.mjs --due 14      licenses whose paid period ends within 14 days
//   node scripts/license-ledger.mjs --list        newest row per license
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

export const LEDGER_COLUMNS = ['issuedAt', 'action', 'licenseId', 'org', 'tier', 'seats', 'expiresAt', 'lemonSubscriptionId', 'lemonOrderId', 'buyerEmail'];

export function signingDir() {
  return process.env.XTRADEVPILOT_LICENSE_SIGNING_DIR ? path.resolve(process.env.XTRADEVPILOT_LICENSE_SIGNING_DIR) : path.join(os.homedir(), '.xtradevpilot-license-signing');
}
export const ledgerPath = () => path.join(signingDir(), 'ledger.csv');

// RFC 4180 quoting with the same formula guard as the audit CSV export.
export function csvCell(v) {
  let s = v === undefined || v === null ? '' : String(v);
  if (/^[\s]*[=+\-@]|^[\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function parseCsvLine(line) {
  const out = []; let cur = ''; let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; }
    else if (c === '"') q = true; else if (c === ',') { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur);
  return out.map((v) => (v.startsWith("'") && /^'[\s]*[=+\-@\t\r]/.test(v) ? v.slice(1) : v));
}

export function appendLedger(row) {
  fs.mkdirSync(signingDir(), { recursive: true, mode: 0o700 });
  const file = ledgerPath();
  if (!fs.existsSync(file)) fs.writeFileSync(file, LEDGER_COLUMNS.join(',') + '\r\n', { mode: 0o600 });
  fs.appendFileSync(file, LEDGER_COLUMNS.map((c) => csvCell(row[c])).join(',') + '\r\n');
}

export function readLedger() {
  if (!fs.existsSync(ledgerPath())) return [];
  const lines = fs.readFileSync(ledgerPath(), 'utf8').split(/\r?\n/).filter(Boolean);
  return lines.slice(1).map((l) => Object.fromEntries(parseCsvLine(l).map((v, i) => [LEDGER_COLUMNS[i], v])));
}

/** Newest row per licenseId. */
export function latestPerLicense() {
  const m = new Map();
  for (const r of readLedger()) {
    const prev = m.get(r.licenseId);
    if (!prev || r.issuedAt >= prev.issuedAt) m.set(r.licenseId, r);
  }
  return [...m.values()];
}

export function dueWithin(days, now = Date.now()) {
  const limit = now + days * 86400000;
  return latestPerLicense().filter((r) => Date.parse(r.expiresAt) <= limit).sort((a, b) => a.expiresAt.localeCompare(b.expiresAt));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('--due');
  const rows = i >= 0 ? dueWithin(parseInt(process.argv[i + 1] || '14', 10)) : latestPerLicense();
  if (!rows.length) { console.log(i >= 0 ? 'Nothing due.' : `No licenses in ${ledgerPath()}.`); process.exit(0); }
  for (const r of rows) console.log(`${r.expiresAt.slice(0, 10)}  ${r.licenseId}  ${r.tier}  ${r.seats} seat(s)  ${r.org}  sub ${r.lemonSubscriptionId || '-'}  ${r.buyerEmail || ''}`);
}
