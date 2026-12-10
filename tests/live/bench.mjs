#!/usr/bin/env node
// Live benchmarks: tool latency, parallel-agent throughput and token usage of the
// page-reading tools, against the user's real Chrome (background tabs only).
//   node tests/live/bench.mjs [--iterations 20] [--server <path>] [--no-public] [--out <dir>]
// Writes a Markdown + JSON report to docs/benchmarks/. Only sizes and timings are
// recorded, never page content.
import fs from 'node:fs';
import path from 'node:path';
import { startHarness, ROOT, argValue, sleep } from './harness.mjs';

const N = Number(argValue('--iterations') || 20);
const PUBLIC = !process.argv.includes('--no-public');
const h = await startHarness();
const { tool, openBg } = h;
const report = { date: new Date().toISOString(), iterations: N, latency: [], bigPage: [], throughput: [], tokens: [], toolList: null, env: {} };

const tokensOf = (bytes) => Math.round(bytes / 4); // ~4 bytes per token for HTML/JSON-ish text (rough)
const stats = (arr) => {
  const s = [...arr].sort((a, b) => a - b);
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))];
  return { n: s.length, p50: +q(0.5).toFixed(1), p95: +q(0.95).toFixed(1), max: +s[s.length - 1].toFixed(1), mean: +(s.reduce((a, b) => a + b, 0) / s.length).toFixed(1) };
};

async function bench(name, fn, n = N) {
  const times = []; let fails = 0; let bytes = 0;
  for (let i = 0; i < n; i++) {
    const r = await fn(i);
    if (!r.ok) fails++;
    times.push(r.ms); bytes = r.bytes;
  }
  const row = { name, ...stats(times), fails, resultBytes: bytes };
  report.latency.push(row);
  console.log(`${name.padEnd(42)} p50 ${String(row.p50).padStart(7)} ms  p95 ${String(row.p95).padStart(7)} ms  fails ${fails}`);
  return row;
}

// ---------------------------------------------------------------- environment
const lic = await tool('license_status');
report.env.edition = lic.data.edition;
const br = await tool('list_browsers');
report.env.extension = br.data[0] && br.data[0].extVersion;
report.env.server = (h.init.result && h.init.result.serverInfo && h.init.result.serverInfo.version) || '?';
const tl = await h.rpc('tools/list', {});
const tlBytes = Buffer.byteLength(JSON.stringify(tl.result.tools));
report.toolList = { tools: tl.result.tools.length, bytes: tlBytes, estTokens: tokensOf(tlBytes) };
console.log(`tools/list: ${tl.result.tools.length} tools, ${tlBytes} bytes (~${tokensOf(tlBytes)} tokens per session)`);

// ---------------------------------------------------------------- latency
const form = await openBg('/form');
const table = await openBg('/bigtable');
console.log(`\nLatency (${N} runs each, background tab):`);
await bench('get_tab_info', () => tool('get_tab_info', { tabId: form }));
await bench('list_tabs', () => tool('list_tabs'));
await bench('execute_script (1+1)', () => tool('execute_script', { tabId: form, script: '1+1' }));
await bench('wait_for_element (present)', () => tool('wait_for_element', { selector: '#name', tabId: form }));
await bench('click_element', () => tool('click_element', { selector: '#hello', tabId: form }));
await bench('click_text', () => tool('click_text', { text: 'Say hello', tabId: form }));
await bench('type_text (12 chars)', (i) => tool('type_text', { selector: '#name', text: `benchmark-${String(i).padStart(2, '0')}`, tabId: form }));
await bench('press_key', () => tool('press_key', { key: 'a', selector: '#keys', tabId: form }));
await bench('batch_fill_form (3 fields)', () => tool('batch_fill_form', { tabId: form, actions: [
  { selector: '#name', value: 'Ada', action: 'type' }, { selector: '#email', value: 'a@b.c', action: 'type' }, { selector: '#color', value: 'red', action: 'select' }] }));
await bench('batch_execute (4 steps)', () => tool('batch_execute', { tabId: form, actions: [
  { action: 'type', selector: '#name', text: 'x' }, { action: 'click', selector: '#hello' }, { action: 'check', selector: '#agree' }, { action: 'uncheck', selector: '#agree' }] }));
await bench('get_clean_dom_snapshot (form)', () => tool('get_clean_dom_snapshot', { tabId: form }));
await bench('get_dom_snapshot (form)', () => tool('get_dom_snapshot', { tabId: form }));
await bench('get_ax_tree (form)', () => tool('get_ax_tree', { tabId: form }));
await bench('capture_screenshot (to file)', (i) => tool('capture_screenshot', { tabId: form, outputPath: path.join(h.out, `s${i}.png`) }), Math.min(N, 10));
await bench('extract_structured_data (200 rows)', () => tool('extract_structured_data', { type: 'table', tabId: table }), Math.min(N, 10));
await bench('get_console_logs', () => tool('get_console_logs', { tabId: form }));
await bench('get_network_logs', () => tool('get_network_logs', { tabId: form }));

// ---------------------------------------------------------------- big page
console.log('\nBig page (~10 000 elements):');
const big = await openBg('/big');
const nodes = (await tool('execute_script', { tabId: big, script: 'document.querySelectorAll("*").length' })).data;
report.env.bigPageElements = nodes;
for (const [name, fn] of [
  ['click_text deep in page', () => tool('click_text', { text: 'Go 150.5', tabId: big })],
  ['click_element by id', () => tool('click_element', { selector: '#f150-5', tabId: big })],
  ['type_text by label text', () => tool('type_text', { selector: 'text=Field 199.11', text: 'x', tabId: big })],
  ['get_clean_dom_snapshot', () => tool('get_clean_dom_snapshot', { tabId: big })],
  ['get_ax_tree', () => tool('get_ax_tree', { tabId: big })]
]) {
  const times = []; let ok = true; let bytes = 0;
  for (let i = 0; i < Math.min(N, 10); i++) { const r = await fn(); times.push(r.ms); ok = ok && r.ok; bytes = r.bytes; }
  const row = { name, ...stats(times), ok, resultBytes: bytes };
  report.bigPage.push(row);
  console.log(`${name.padEnd(42)} p50 ${String(row.p50).padStart(7)} ms  p95 ${String(row.p95).padStart(7)} ms  ok ${ok}`);
}

// ---------------------------------------------------------------- throughput
console.log('\nParallel agents (each: 10 x [type_text + click_element] in its own tab):');
for (const agents of [1, 2, 4]) {
  const ids = Array.from({ length: agents }, (_, i) => `bench${agents}-${i}`);
  const tabs = await Promise.all(ids.map((a) => openBg('/validate', { agentId: a })));
  const t0 = performance.now();
  let fails = 0;
  await Promise.all(ids.map(async (a, k) => {
    for (let i = 0; i < 10; i++) {
      const r1 = await tool('type_text', { selector: '#ctl', text: `${a}-${i}`, tabId: tabs[k], agentId: a });
      const r2 = await tool('click_element', { selector: '#vs', tabId: tabs[k], agentId: a });
      if (!r1.ok || !r2.ok) fails++;
    }
  }));
  const wall = performance.now() - t0;
  const ops = agents * 20;
  const row = { agents, ops, wallMs: Math.round(wall), opsPerSec: +(ops / (wall / 1000)).toFixed(1), fails };
  report.throughput.push(row);
  console.log(`${String(agents).padStart(2)} agent(s): ${ops} ops in ${row.wallMs} ms = ${row.opsPerSec} ops/s, fails ${fails}`);
  for (const [k, a] of ids.entries()) await tool('release_tab', { tabId: tabs[k], agentId: a });
}

// ---------------------------------------------------------------- tokens
console.log('\nToken usage of page-reading tools (bytes / ~tokens):');
const pages = [
  ['local: form', '/form'], ['local: cards', '/cards'], ['local: 200-row table', '/bigtable'], ['local: big page', '/big']
];
if (PUBLIC) pages.push(
  ['example.com', 'https://example.com/'],
  ['Wikipedia article', 'https://en.wikipedia.org/wiki/Web_browser'],
  ['Hacker News', 'https://news.ycombinator.com/'],
  ['MDN docs page', 'https://developer.mozilla.org/en-US/docs/Web/HTML']
);
for (const [label, url] of pages) {
  let tab;
  try { tab = await openBg(url); } catch (e) { console.log(`${label}: could not open (${e.message.slice(0, 80)})`); continue; }
  await sleep(/^https/.test(url) ? 2500 : 300);
  const raw = await tool('get_dom_snapshot', { tabId: tab });
  const clean = await tool('get_clean_dom_snapshot', { tabId: tab });
  const ax = await tool('get_ax_tree', { tabId: tab });
  const data = await tool('extract_structured_data', { type: 'auto', tabId: tab });
  const row = {
    page: label,
    rawDom: raw.ok ? raw.bytes : null, cleanDom: clean.ok ? clean.bytes : null, axTree: ax.ok ? ax.bytes : null, structured: data.ok ? data.bytes : null,
    rawMs: Math.round(raw.ms), cleanMs: Math.round(clean.ms), axMs: Math.round(ax.ms)
  };
  row.cleanSavingPct = row.rawDom && row.cleanDom ? Math.round((1 - row.cleanDom / row.rawDom) * 100) : null;
  row.axSavingPct = row.rawDom && row.axTree ? Math.round((1 - row.axTree / row.rawDom) * 100) : null;
  report.tokens.push(row);
  const fmt = (b) => (b == null ? 'n/a' : `${b} / ~${tokensOf(b)}`);
  console.log(`${label.padEnd(22)} raw ${fmt(row.rawDom).padEnd(22)} clean ${fmt(row.cleanDom).padEnd(20)} ax ${fmt(row.axTree).padEnd(20)} (clean -${row.cleanSavingPct}%, ax -${row.axSavingPct}%)`);
}

// ---------------------------------------------------------------- report
await h.close();
// --out <dir>: CI writes its report to a scratch folder instead of docs/.
const dir = argValue('--out') ? path.resolve(argValue('--out')) : path.join(ROOT, 'docs', 'benchmarks');
fs.mkdirSync(dir, { recursive: true });
const day = report.date.slice(0, 10);
fs.writeFileSync(path.join(dir, `${day}-live.json`), JSON.stringify(report, null, 2) + '\n');
const t = (rows, cols) => ['| ' + cols.map((c) => c[0]).join(' | ') + ' |', '|' + cols.map(() => '---').join('|') + '|', ...rows.map((r) => '| ' + cols.map((c) => c[1](r)).join(' | ') + ' |')].join('\n');
const md = `# Live benchmark, ${day}

- Server ${report.env.server}, extension ${report.env.extension}, edition ${report.env.edition}.
- ${N} runs per tool, measured end to end from the MCP client: MCP stdio, then the bridge, then the extension, then the page.
- All tabs ran in the background.
- Token counts are estimates (bytes / 4).

## Tool list cost per session
${report.toolList.tools} tools, ${report.toolList.bytes} bytes, about ${report.toolList.estTokens} tokens. An MCP client loads this once per session.

## Latency (ms)
${t(report.latency, [['Tool', (r) => r.name], ['p50', (r) => r.p50], ['p95', (r) => r.p95], ['max', (r) => r.max], ['fails', (r) => r.fails], ['result bytes', (r) => r.resultBytes]])}

## Big page (${report.env.bigPageElements} elements)
${t(report.bigPage, [['Operation', (r) => r.name], ['p50', (r) => r.p50], ['p95', (r) => r.p95], ['ok', (r) => r.ok], ['result bytes', (r) => r.resultBytes]])}

## Parallel agents
Each agent runs 10 × (type_text + click_element) in its own tab, all agents at the same time.

${t(report.throughput, [['Agents', (r) => r.agents], ['Ops', (r) => r.ops], ['Wall ms', (r) => r.wallMs], ['Ops/s', (r) => r.opsPerSec], ['Fails', (r) => r.fails]])}

## Token usage of page-reading tools
Sizes are bytes, with estimated tokens in brackets.

${t(report.tokens, [['Page', (r) => r.page], ['get_dom_snapshot', (r) => r.rawDom == null ? 'n/a' : `${r.rawDom} (~${tokensOf(r.rawDom)})`], ['get_clean_dom_snapshot', (r) => r.cleanDom == null ? 'n/a' : `${r.cleanDom} (~${tokensOf(r.cleanDom)})`], ['get_ax_tree', (r) => r.axTree == null ? 'n/a' : `${r.axTree} (~${tokensOf(r.axTree)})`], ['extract_structured_data', (r) => r.structured == null ? 'n/a' : r.structured], ['clean vs raw', (r) => r.cleanSavingPct == null ? '' : `-${r.cleanSavingPct}%`], ['ax vs raw', (r) => r.axSavingPct == null ? '' : `-${r.axSavingPct}%`]])}
`;
fs.writeFileSync(path.join(dir, `${day}-live.md`), md);
console.log(`\nReport: ${path.join(dir, `${day}-live.md`)}`);
process.exit(0);
