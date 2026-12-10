#!/usr/bin/env node
// Checks a tests/live/bench.mjs JSON report against tests/live/bench-budgets.json.
//   node scripts/bench-check.mjs <report.json> [budgets.json]
// Exits 1 when a budget is exceeded, so CI catches speed and token-size regressions.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function checkReport(report, budgets) {
  const problems = [];
  const checked = [];
  const over = (what, value, limit) => {
    checked.push(what);
    if (value == null) problems.push(`${what}: missing from the report`);
    else if (value > limit) problems.push(`${what}: ${value} > budget ${limit}`);
  };

  if (budgets.toolListBytes != null) over('tools/list bytes', report.toolList && report.toolList.bytes, budgets.toolListBytes);
  // A section the budgets cover must be in the report: an empty run must not pass.
  for (const [key, field] of [['latency', 'latency'], ['bigPage', 'bigPage'], ['throughput', 'throughput']]) {
    if (budgets[key] && !(Array.isArray(report[field]) && report[field].length)) problems.push(`${field}: missing or empty in the report`);
  }
  for (const name of Object.keys((budgets.bigPage && budgets.bigPage.bytes) || {})) {
    if (!(report.bigPage || []).some((r) => r.name === name)) problems.push(`big page: ${name} missing from the report`);
  }

  const lat = budgets.latency || {};
  for (const row of report.latency || []) {
    const limit = (lat.p50MsOverrides && lat.p50MsOverrides[row.name]) ?? lat.p50Ms;
    if (limit != null) over(`${row.name} p50 ms`, row.p50, limit);
    if (lat.maxFails != null) over(`${row.name} fails`, row.fails, lat.maxFails);
  }

  const big = budgets.bigPage || {};
  for (const row of report.bigPage || []) {
    if (row.ok === false) problems.push(`big page: ${row.name} failed`);
    if (big.p50Ms != null) over(`big page: ${row.name} p50 ms`, row.p50, big.p50Ms);
    if (big.bytes && big.bytes[row.name] != null) over(`big page: ${row.name} bytes`, row.resultBytes, big.bytes[row.name]);
  }

  for (const [page, limits] of Object.entries(budgets.tokens || {})) {
    const row = (report.tokens || []).find((r) => r.page === page);
    if (!row) { problems.push(`tokens: page "${page}" missing from the report`); continue; }
    for (const [field, limit] of Object.entries(limits)) over(`tokens: ${page} ${field}`, row[field], limit);
  }

  const thr = budgets.throughput || {};
  for (const row of report.throughput || []) {
    if (thr.maxFails != null) over(`throughput ${row.agents} agent(s) fails`, row.fails, thr.maxFails);
  }
  return { problems, checked: checked.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const reportPath = process.argv[2];
  if (!reportPath) { console.error('usage: node scripts/bench-check.mjs <report.json> [budgets.json]'); process.exit(2); }
  const budgetsPath = process.argv[3] || path.join(ROOT, 'tests', 'live', 'bench-budgets.json');
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  const budgets = JSON.parse(fs.readFileSync(budgetsPath, 'utf8'));
  const { problems, checked } = checkReport(report, budgets);
  if (problems.length) {
    console.error(`Benchmark budgets exceeded (${problems.length} of ${checked} checks):`);
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }
  console.log(`All ${checked} benchmark budgets met.`);
}
