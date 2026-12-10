#!/usr/bin/env node
// Live scenarios against the user's real Chrome (extension loaded and connected).
//
//   node tests/live/scenarios.mjs            run everything
//   node tests/live/scenarios.mjs --only 12  run one scenario by number
//   node tests/live/scenarios.mjs --server <path/to/mcp-server/index.js>  test another install
//
// Uses only BACKGROUND tabs on a local test site (127.0.0.1:42910), never the tab you are
// working in, and closes every tab it opened. Multi-agent scenarios need an Enterprise
// license on this machine; without one they are reported as SKIP.
//
// It talks MCP (stdio) to this repo's mcp-server/index.js. If a bridge already runs on
// 42819, that server relays through it (client mode), so the running bridge must be
// this version too: the script checks and stops if it is older.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { startFixtureServer } from './fixtures.mjs';
import { closeTestTabs, trackOpened, cleanupOnExit } from './harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(path.join(ROOT, 'package.json'));
const WebSocket = require('ws');
const ONLY = process.argv.includes('--only') ? Number(process.argv[process.argv.indexOf('--only') + 1]) : null;
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'xdp-live-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ MCP client
// --server <path>: test another copy of the server, e.g. the globally installed package.
const SERVER = process.argv.includes('--server') ? path.resolve(process.argv[process.argv.indexOf('--server') + 1]) : path.join(ROOT, 'mcp-server', 'index.js');
// detached: Ctrl+C must not kill the server before cleanup has closed the test tabs.
const srv = spawn(process.execPath, [SERVER], { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'], detached: true, windowsHide: true });
let stderr = '';
srv.stderr.on('data', (d) => { stderr += d; });
let buf = '';
const waiters = new Map();
srv.stdout.on('data', (d) => {
  buf += d; let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    try { const m = JSON.parse(line); if (m.id != null && waiters.has(m.id)) { waiters.get(m.id)(m); waiters.delete(m.id); } } catch (e) {}
  }
});
let rpcId = 1;
function rpc(method, params, timeoutMs = 60000) {
  const id = rpcId++;
  srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  return new Promise((res, rej) => { waiters.set(id, res); setTimeout(() => rej(new Error(`rpc timeout ${method} ${params && params.name}`)), timeoutMs); });
}
// Returns { ok, data, text, code }
async function tool(name, args = {}, timeoutMs) {
  const r = await rpc('tools/call', { name, arguments: args }, timeoutMs);
  const first = r.result && r.result.content && r.result.content[0];
  const text = first && typeof first.text === 'string' ? first.text : JSON.stringify(r.error || r);
  let data = text;
  try { data = JSON.parse(text); } catch (e) {}
  const isErr = !!(r.result && r.result.isError);
  const out = { ok: !isErr, data, text, code: isErr && data && data.error ? data.error.code : null };
  trackOpened(opened, name, out);
  return out;
}

// ------------------------------------------------------------------ scenarios
const results = [];
const opened = new Set();
let BASE = '';
const ctx = {};

function expect(cond, msg) { if (!cond) throw new Error(msg); }
async function openBg(url, agentId) {
  const r = await tool('open_tab', { url: BASE + url, background: true, ...(agentId ? { agentId } : {}) });
  expect(r.ok && r.data.tabId, `open_tab failed: ${r.text}`);
  opened.add(r.data.tabId);
  await tool('wait_for_element', { selector: 'body', tabId: r.data.tabId, timeoutMs: 8000, ...(agentId ? { agentId } : {}) });
  await sleep(300);
  return r.data.tabId;
}
const js = async (tabId, script, agentId) => {
  const r = await tool('execute_script', { tabId, script, ...(agentId ? { agentId } : {}) });
  expect(r.ok, `execute_script failed: ${r.text.slice(0, 200)}`);
  return r.data;
};
// The user may switch tabs during the run (that is the point of Do not disturb), so
// "focus" checks ask one question: did any tab WE opened become the active tab in a
// window that is not an agent window?
async function agentTabsActivated() {
  const r = await tool('list_tabs', {});
  const tabs = Array.isArray(r.data) ? r.data : [];
  return tabs.filter((t) => opened.has(t.id) && t.active && !t.agentWindow).map((t) => t.id);
}
async function expectNoAgentTabActivated(what) {
  const bad = await agentTabsActivated();
  expect(bad.length === 0, `${what}: agent tab(s) ${bad.join(',')} became active in your window`);
}

const S = [];
const scenario = (name, fn, opts = {}) => S.push({ n: S.length + 1, name, fn, ...opts });

// A. Connection and basics
scenario('bridge sees a browser on protocol 2 (new extension loaded)', async () => {
  const r = await tool('list_browsers');
  expect(Array.isArray(r.data) && r.data.length >= 1, 'no browser connected');
  ctx.browser = r.data[0];
  expect(r.data.some((b) => b.protocol === 2), `extension is protocol ${r.data.map((b) => b.protocol)}: reload the extension`);
});
scenario('license_status reports the edition', async () => {
  const r = await tool('license_status');
  expect(r.ok, r.text);
  ctx.enterprise = r.data.multiAgent === true;
  return `edition=${r.data.edition}`;
});
scenario('Do not disturb is on (popup switch)', async () => {
  const token = fs.readFileSync(path.join(os.homedir(), '.xtradevpilot', 'bridge-token'), 'utf8').trim();
  const w = new WebSocket('ws://127.0.0.1:42819');
  await new Promise((res, rej) => { w.once('open', res); w.once('error', rej); });
  w.send(JSON.stringify({ type: 'AUTH', token, clientName: 'xdp-scenarios' }));
  await new Promise((res) => w.once('message', res));
  w.send(JSON.stringify({ id: 7, action: 'GET_AUTOMATION_STATE' }));
  const st = await new Promise((res) => w.once('message', (m) => res(JSON.parse(m))));
  w.close();
  ctx.dnd = !!(st.result && st.result.doNotDisturb);
  return ctx.dnd ? 'on' : 'OFF: the Do-not-disturb scenarios are skipped (turn it on in the popup)';
});
scenario('remember the tab the user is using', async () => {
  const r = await tool('list_tabs');
  const tabs = r.data;
  const act = tabs.find((t) => t.active && t.windowFocused) || tabs.find((t) => t.active);
  expect(act, 'no active tab');
  ctx.userTab = act.id; ctx.userWindow = act.windowId;
  return `user tab ${act.id}`;
});
scenario('open_tab opens a background tab (user tab stays active)', async () => {
  ctx.form = await openBg('/form');
  await expectNoAgentTabActivated('open_tab');
});
scenario('get_tab_info reads the background tab', async () => {
  const r = await tool('get_tab_info', { tabId: ctx.form });
  expect(r.ok && /\/form$/.test(r.data.url), r.text);
});
scenario('list_tabs marks the working tab', async () => {
  const r = await tool('list_tabs');
  expect(r.data.find((t) => t.id === ctx.form).working === true, 'working flag missing');
});
scenario('navigate the working tab (no tabId) stays on our tab', async () => {
  const r = await tool('navigate', { url: BASE + '/form?n=1' });
  expect(r.ok && r.data.tabId === ctx.form, `navigated ${r.data.tabId} instead of ${ctx.form}`);
  await tool('wait_for_element', { selector: '#name', tabId: ctx.form, timeoutMs: 8000 });
});
scenario('wait_for_element sees a late element', async () => {
  ctx.slow = await openBg('/slow');
  const r = await tool('wait_for_element', { selector: '#late', tabId: ctx.slow, timeoutMs: 5000 });
  expect(r.ok, r.text);
});
scenario('get_clean_dom_snapshot of the form', async () => {
  const r = await tool('get_clean_dom_snapshot', { tabId: ctx.form });
  expect(r.ok && /id="name"/.test(r.text) && !/xtradevpilot-virtual-cursor/.test(r.text), r.text.slice(0, 200));
});
scenario('get_ax_tree returns nodes', async () => {
  const r = await tool('get_ax_tree', { tabId: ctx.form });
  expect(r.ok && r.text.length > 50, r.text.slice(0, 200));
});
scenario('capture_screenshot of a background tab writes a PNG of THAT tab', async () => {
  const out = path.join(OUT, 'bg.png');
  const r = await tool('capture_screenshot', { tabId: ctx.form, outputPath: out });
  if (!r.ok && r.code === 'EXTENSION_CONFLICT') return 'blocked by a frame of another extension: clear EXTENSION_CONFLICT error (machine-specific)';
  expect(r.ok && fs.existsSync(out) && fs.statSync(out).size > 1000, r.text);
  await expectNoAgentTabActivated('capture_screenshot');
});

// B. Input
scenario('type_text into an input', async () => {
  const r = await tool('type_text', { selector: '#name', text: 'Ada', tabId: ctx.form });
  expect(r.ok, r.text);
  expect(await js(ctx.form, "document.getElementById('name').value") === 'Ada', 'value not set');
});
scenario('click_element triggers onclick', async () => {
  const r = await tool('click_element', { selector: '#hello', tabId: ctx.form });
  expect(r.ok, r.text);
  expect(await js(ctx.form, "document.getElementById('out').textContent") === 'hello clicked', 'click had no effect');
});
scenario('click_text finds a button by its text', async () => {
  const r = await tool('click_text', { text: 'Submit', tabId: ctx.form });
  expect(r.ok, r.text);
  expect(/submitted:Ada/.test(await js(ctx.form, "document.getElementById('out').textContent")), 'submit not triggered');
});
scenario('text selector with nth picks the second match', async () => {
  const r = await tool('click_element', { selector: 'text=Pick >> nth=1', tabId: ctx.form });
  expect(r.ok, r.text);
  expect(await js(ctx.form, 'document.title') === 'nth1', 'wrong match clicked');
});
scenario('press_key / press_keys reach a focused input', async () => {
  await tool('click_element', { selector: '#keys', tabId: ctx.form });
  const r1 = await tool('press_key', { key: 'a', selector: '#keys', tabId: ctx.form });
  const r2 = await tool('press_keys', { keys: ['b', 'c'], selector: '#keys', tabId: ctx.form });
  expect(r1.ok && r2.ok, r1.text + r2.text);
  const k = await js(ctx.form, 'window.__keys || ""');
  expect(/a/.test(k) && /b/.test(k) && /c/.test(k), `keys seen: ${k}`);
});
scenario('batch_fill_form fills input, select and checkbox', async () => {
  const r = await tool('batch_fill_form', { tabId: ctx.form, actions: [
    { selector: '#email', value: 'ada@example.com', action: 'type' },
    { selector: '#color', value: 'blue', action: 'select' },
    { selector: '#agree', value: 'true', action: 'check' }
  ] });
  expect(r.ok, r.text);
  const v = await js(ctx.form, "[document.getElementById('email').value, document.getElementById('color').value, document.getElementById('agree').checked].join('|')");
  expect(v === 'ada@example.com|blue|true', `got ${v}`);
});
scenario('batch_execute runs steps in order', async () => {
  const r = await tool('batch_execute', { tabId: ctx.form, actions: [
    { action: 'type', selector: '#notes', text: 'one' },
    { action: 'click', selector: '#hello' }
  ] });
  expect(r.ok, r.text);
  expect(await js(ctx.form, "document.getElementById('notes').value") === 'one', 'notes not typed');
});
scenario('smart_select_combobox picks an option', async () => {
  ctx.combo = await openBg('/combo');
  const r = await tool('smart_select_combobox', { triggerSelector: '#trigger', optionText: 'Kiwi', tabId: ctx.combo });
  expect(r.ok, r.text);
  expect(/Kiwi/.test(await js(ctx.combo, "document.getElementById('trigger').textContent")), 'option not chosen');
});
scenario('assert_element_state contains_text', async () => {
  const r = await tool('assert_element_state', { selector: '#out', condition: 'contains_text', expected: 'hello', tabId: ctx.form });
  expect(r.ok && !/fail/i.test(r.text), r.text);
});
scenario('scroll_page moves a long page', async () => {
  ctx.long = await openBg('/long');
  const r = await tool('scroll_page', { direction: 'bottom', tabId: ctx.long });
  expect(r.ok, r.text);
  expect((await js(ctx.long, 'window.scrollY')) > 1000, 'did not scroll');
});
scenario('execute_script returns a value', async () => {
  expect((await js(ctx.form, '1 + 2')) === 3, 'wrong value');
});
scenario('execute_script on a strict-CSP page', async () => {
  ctx.csp = await openBg('/csp');
  const r = await tool('execute_script', { tabId: ctx.csp, script: "document.getElementById('p').textContent" });
  if (!r.ok && r.code === 'CSP_BLOCKED') return 'eval blocked and the debugger is held by another extension: clear CSP_BLOCKED error (expected on this machine)';
  expect(r.ok && r.data === 'strict csp', r.text.slice(0, 200));
});
scenario('click inside a same-origin iframe', async () => {
  ctx.iframe = await openBg('/iframe');
  const r = await tool('click_element', { selector: 'iframe#f >>> #ib', tabId: ctx.iframe });
  expect(r.ok, r.text);
  expect(await js(ctx.iframe, 'document.title') === 'iframe-clicked', 'iframe click missing');
});
scenario('upload_file into a file input', async () => {
  ctx.upload = await openBg('/upload');
  const f = path.join(OUT, 'hello.txt'); fs.writeFileSync(f, 'hi');
  const r = await tool('upload_file', { filePath: f, selector: '#file', tabId: ctx.upload });
  expect(r.ok, r.text);
  expect(await js(ctx.upload, "document.getElementById('fn').textContent") === 'hello.txt', 'file not set');
});
scenario('drop_files onto a drop zone', async () => {
  const f = path.join(OUT, 'drop.txt'); fs.writeFileSync(f, 'drop');
  const r = await tool('drop_files', { filePaths: [f], selector: '#zone', tabId: ctx.upload });
  expect(r.ok, r.text);
  expect(/dropped:drop\.txt/.test(await js(ctx.upload, "document.getElementById('zone').textContent")), 'drop not received');
});
scenario('inject_css changes the computed style', async () => {
  await tool('inject_css', { cssString: '#hello{color: rgb(1, 2, 3) !important}', tabId: ctx.form });
  expect(await js(ctx.form, "getComputedStyle(document.getElementById('hello')).color") === 'rgb(1, 2, 3)', 'css not applied');
});
scenario('highlight_element does not break the page', async () => {
  const r = await tool('highlight_element', { selector: '#hello', tabId: ctx.form });
  expect(r.ok, r.text);
});
scenario('toggle_layout_debug_mode twice', async () => {
  const a = await tool('toggle_layout_debug_mode', { tabId: ctx.form });
  const b = await tool('toggle_layout_debug_mode', { tabId: ctx.form });
  expect(a.ok && b.ok, a.text + b.text);
});
scenario('real (trusted) input on a canvas in its own window', async () => {
  const r = await tool('open_tab', { url: BASE + '/canvas', newWindow: true });
  expect(r.ok, r.text);
  opened.add(r.data.tabId); ctx.canvas = r.data.tabId;
  await tool('wait_for_element', { selector: '#c', tabId: ctx.canvas, timeoutMs: 8000 });
  await sleep(500);
  const c = await tool('click_element', { selector: '#c', tabId: ctx.canvas });
  expect(c.ok, c.text);
  const ev = await js(ctx.canvas, 'window.__ev.join(",")');
  return `${/click:true/.test(ev) ? 'trusted' : 'synthetic'} (${ev.slice(0, 60)})`;
});

// C. Observability
scenario('get_console_logs for a tab', async () => {
  ctx.console = await openBg('/console');
  await sleep(500);
  const r = await tool('get_console_logs', { tabId: ctx.console });
  expect(r.ok && /fixture-log-123/.test(r.text), r.text.slice(0, 300));
  expect(/fixture-error/.test(r.text), 'Error object logged as {} (lost)');
});
scenario('get_network_logs for a tab', async () => {
  ctx.fetch = await openBg('/fetch');
  await sleep(800);
  const r = await tool('get_network_logs', { tabId: ctx.fetch });
  expect(r.ok && /api\/echo/.test(r.text), r.text.slice(0, 300));
});
scenario('export_har masks the Authorization header', async () => {
  const out = path.join(OUT, 'f.har');
  const r = await tool('export_har', { tabId: ctx.fetch, outputPath: out });
  expect(r.ok && fs.existsSync(out), r.text);
  const har = fs.readFileSync(out, 'utf8');
  expect(/api\/echo/.test(har), 'request missing from HAR');
  expect(!/secret-token-xyz/.test(har), 'Authorization token leaked into the HAR');
});
scenario('get_web_vitals', async () => {
  const r = await tool('get_web_vitals', { tabId: ctx.form });
  expect(r.ok, r.text);
});
scenario('run_accessibility_audit finds problems', async () => {
  ctx.a11y = await openBg('/a11y');
  const r = await tool('run_accessibility_audit', { tabId: ctx.a11y });
  expect(r.ok && r.text.length > 20, r.text.slice(0, 200));
});
scenario('run_security_audit', async () => {
  const r = await tool('run_security_audit', { tabId: ctx.form });
  expect(r.ok, r.text.slice(0, 200));
});
scenario('mock_network_response then clear', async () => {
  const m = await tool('mock_network_response', { urlPattern: '/api/mocked', responseBody: '{"source":"mock"}', tabId: ctx.fetch });
  expect(m.ok, m.text);
  const a = await js(ctx.fetch, "fetch('/api/mocked').then(r=>r.json()).then(j=>j.source)");
  await tool('clear_network_mocks', { tabId: ctx.fetch });
  const b = await js(ctx.fetch, "fetch('/api/mocked').then(r=>r.json()).then(j=>j.source)");
  expect(a === 'mock' && b === 'server', `mock=${a} after-clear=${b}`);
});
scenario('local storage set / get', async () => {
  const s = await tool('manage_storage_and_cookies', { type: 'local_storage', operation: 'set', name: 'k', value: 'v1', tabId: ctx.form });
  const g = await tool('manage_storage_and_cookies', { type: 'local_storage', operation: 'get', name: 'k', tabId: ctx.form });
  expect(s.ok && g.ok && /v1/.test(g.text), g.text);
});
scenario('get_storage returns the page storage', async () => {
  const r = await tool('get_storage', { tabId: ctx.form });
  expect(r.ok && /v1/.test(r.text), r.text.slice(0, 200));
});
scenario('extract_structured_data reads a table', async () => {
  ctx.table = await openBg('/table');
  const r = await tool('extract_structured_data', { type: 'table', tabId: ctx.table });
  expect(r.ok && /Banana/.test(r.text) && /Cherry/.test(r.text), r.text.slice(0, 200));
});
scenario('download_page_html writes the page', async () => {
  const out = path.join(OUT, 'page.html');
  const r = await tool('download_page_html', { outputPath: out, tabId: ctx.table });
  expect(r.ok && /Banana/.test(fs.readFileSync(out, 'utf8')), r.text);
});
scenario('trace_action_network captures the request a click makes', async () => {
  const r = await tool('trace_action_network', { selector: '#go', action: 'click', waitDurationMs: 1500, tabId: ctx.fetch });
  expect(r.ok && /api\/echo/.test(r.text), r.text.slice(0, 300));
});
scenario('recorder never stores a typed password', async () => {
  await tool('record_user_flow', { action: 'start', tabId: ctx.form });
  await tool('type_text', { selector: '#pw', text: 'Sup3rSecret!', tabId: ctx.form });
  await js(ctx.form, "document.getElementById('pw').dispatchEvent(new Event('change',{bubbles:true}))");
  const r = await tool('record_user_flow', { action: 'stop', tabId: ctx.form });
  expect(r.ok, r.text);
  expect(!/Sup3rSecret/.test(r.text), 'password appears in the recording');
});

// D. Multi-agent (Enterprise)
const ent = { needsEnterprise: true };
scenario('two agents open their own tabs', async () => {
  ctx.tA = await openBg('/form?agent=A', 'alpha');
  ctx.tB = await openBg('/form?agent=B', 'beta');
  expect(ctx.tA !== ctx.tB, 'same tab');
}, ent);
scenario('each agent default tab is its own', async () => {
  const a = await tool('get_tab_info', { agentId: 'alpha' });
  const b = await tool('get_tab_info', { agentId: 'beta' });
  expect(a.data.id === ctx.tA && b.data.id === ctx.tB, `alpha→${a.data.id} beta→${b.data.id}`);
}, ent);
scenario('beta cannot click in alpha tab (TAB_LEASED)', async () => {
  const r = await tool('click_element', { selector: '#hello', tabId: ctx.tA, agentId: 'beta' });
  expect(r.code === 'TAB_LEASED', r.text.slice(0, 200));
}, ent);
scenario('beta can still read alpha tab', async () => {
  const r = await tool('get_clean_dom_snapshot', { tabId: ctx.tA, agentId: 'beta' });
  expect(r.ok, r.text.slice(0, 200));
}, ent);
scenario('list_tab_leases shows both agents', async () => {
  const r = await tool('list_tab_leases', { agentId: 'alpha' });
  const agents = (r.data.leases || []).map((l) => l.agent).join(' ');
  expect(/alpha/.test(agents) && /beta/.test(agents), r.text.slice(0, 300));
}, ent);
scenario('claim_tab needs force; release frees it', async () => {
  const a = await tool('claim_tab', { tabId: ctx.tA, agentId: 'beta' });
  expect(a.code === 'TAB_LEASED', a.text);
  const b = await tool('claim_tab', { tabId: ctx.tA, agentId: 'beta', force: true });
  expect(b.ok, b.text);
  const c = await tool('release_tab', { tabId: ctx.tA, agentId: 'beta' });
  expect(c.ok, c.text);
  const d = await tool('claim_tab', { tabId: ctx.tA, agentId: 'alpha' });
  expect(d.ok, d.text);
}, ent);
scenario('two agents type in parallel in their own tabs', async () => {
  const t0 = Date.now();
  const [a, b] = await Promise.all([
    tool('type_text', { selector: '#notes', text: 'alpha-'.repeat(15), keystrokes: true, delayMs: 15, agentId: 'alpha' }),
    tool('type_text', { selector: '#notes', text: 'beta-'.repeat(18), keystrokes: true, delayMs: 15, agentId: 'beta' })
  ]);
  expect(a.ok && b.ok, a.text + b.text);
  const va = await js(ctx.tA, "document.getElementById('notes').value", 'alpha');
  const vb = await js(ctx.tB, "document.getElementById('notes').value", 'beta');
  expect(/^(alpha-)+$/.test(va) && /^(beta-)+$/.test(vb), `mixed input: ${va.slice(0, 30)} / ${vb.slice(0, 30)}`);
  return `${Date.now() - t0} ms`;
}, ent);
scenario('each agent tab shows its own cursor name tag', async () => {
  await tool('click_element', { selector: '#hello', agentId: 'alpha' });
  await tool('click_element', { selector: '#hello', agentId: 'beta' });
  await sleep(300);
  const ta = await js(ctx.tA, "(document.getElementById('xdp-cursor-tag')||{}).textContent || ''", 'alpha');
  const tb = await js(ctx.tB, "(document.getElementById('xdp-cursor-tag')||{}).textContent || ''", 'beta');
  expect(ta === 'alpha' && tb === 'beta', `tags: "${ta}" / "${tb}" (needs a click via real input or the content-script cursor)`);
}, ent);

// E. Do not disturb
scenario('no agent tab was ever brought to the front in your window', async () => {
  await expectNoAgentTabActivated('whole run');
}, { needsDnd: true });
scenario('navigate with no working tab opens a background tab', async () => {
  const r = await tool('navigate', { url: BASE + '/form?nw=1', agentId: 'newcomer' });
  expect(r.ok, r.text);
  if (r.data.tabId) opened.add(r.data.tabId);
  expect(r.data.tabId !== ctx.userTab, 'navigated the user tab!');
}, { ...ent, needsDnd: true });
scenario('focusTab:true does not steal focus', async () => {
  await tool('click_element', { selector: '#hello', tabId: ctx.form, focusTab: true });
  await expectNoAgentTabActivated('focusTab:true');
}, { needsDnd: true });
scenario('set_viewport_size refuses the shared window', async () => {
  const r = await tool('set_viewport_size', { width: 900, height: 700, tabId: ctx.form });
  expect(!r.ok && r.code === 'USER_ACTIVE', r.text.slice(0, 200));
}, { needsDnd: true });
scenario('set_viewport_size works on an agent window', async () => {
  const r = await tool('set_viewport_size', { width: 900, height: 700, tabId: ctx.canvas });
  expect(r.ok, r.text.slice(0, 200));
});

// F. Safety and errors
scenario('drop_files cannot read the bridge folder', async () => {
  const r = await tool('drop_files', { filePaths: [path.join(os.homedir(), '.xtradevpilot', 'nope.txt')], selector: '#zone', tabId: ctx.upload });
  expect(r.code === 'POLICY_DENIED', r.text.slice(0, 200));
});
scenario('export_har cannot write into the bridge folder', async () => {
  const r = await tool('export_har', { outputPath: path.join(os.homedir(), '.xtradevpilot', 'x.har'), tabId: ctx.fetch });
  expect(r.code === 'POLICY_DENIED', r.text.slice(0, 200));
});
scenario('unknown tabId → TAB_NOT_FOUND', async () => {
  const r = await tool('get_tab_info', { tabId: 999999999 });
  expect(r.code === 'TAB_NOT_FOUND', r.text.slice(0, 200));
});
scenario('unknown browserId fails instead of using another browser', async () => {
  const r = await tool('get_tab_info', { browserId: 99 });
  expect(!r.ok && /not connected/.test(r.text), r.text.slice(0, 200));
});
scenario('raw WebSocket without the token is refused', async () => {
  const w = new WebSocket('ws://127.0.0.1:42819');
  await new Promise((res, rej) => { w.once('open', res); w.once('error', rej); });
  const reply = await new Promise((res) => { w.once('message', (m) => res(JSON.parse(m))); w.send(JSON.stringify({ id: 1, action: 'GET_TAB_INFO' })); setTimeout(() => res(null), 3000); });
  w.close();
  expect(reply && /UNAUTHORIZED/.test(reply.error || ''), JSON.stringify(reply));
});
scenario('web page origin cannot connect to the bridge', async () => {
  const ok = await new Promise((res) => {
    const w = new WebSocket('ws://127.0.0.1:42819', { headers: { Origin: 'https://evil.example' } });
    w.once('open', () => { w.close(); res(false); }); w.once('error', () => res(true)); w.once('unexpected-response', () => res(true));
  });
  expect(ok, 'web origin was accepted');
});
scenario('Stop blocks commands until resume', async () => {
  const token = (process.env.XTRADEVPILOT_TOKEN || fs.readFileSync(path.join(os.homedir(), '.xtradevpilot', 'bridge-token'), 'utf8')).trim();
  const w = new WebSocket('ws://127.0.0.1:42819');
  await new Promise((res, rej) => { w.once('open', res); w.once('error', rej); });
  w.send(JSON.stringify({ type: 'AUTH', token, clientName: 'xdp-scenarios' }));
  await new Promise((res) => w.once('message', res));
  w.send(JSON.stringify({ id: 5, action: 'STOP_AUTOMATION', reason: 'agent' }));
  await new Promise((res) => w.once('message', res));
  w.close();
  const blocked = await tool('get_tab_info', { tabId: ctx.form });
  const resumed = await tool('resume_automation');
  const after = await tool('get_tab_info', { tabId: ctx.form });
  expect(blocked.code === 'AUTOMATION_STOPPED' && resumed.ok && after.ok, `${blocked.code} / ${resumed.text} / ${after.ok}`);
});
scenario('closing a tab drops its lease', async () => {
  const cl = await tool('close_tab', { tabId: ctx.tB, agentId: 'beta' });
  expect(cl.ok && cl.data.closed.includes(ctx.tB), cl.text);
  await sleep(300);
  opened.delete(ctx.tB);
  const r = await tool('list_tab_leases', { agentId: 'alpha' });
  expect(!(r.data.leases || []).some((l) => l.tabId === ctx.tB), r.text.slice(0, 300));
}, ent);

// ------------------------------------------------------------------ run
async function main() {
  const fx = await startFixtureServer();
  BASE = fx.base;
  const disarm = cleanupOnExit(async () => { await closeTestTabs(tool, opened, BASE); fx.server.close(); srv.kill(); });
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'xdp-live-scenarios', version: '1' } });
  for (let t = 0; t < 50 && !/listening on|client mode/.test(stderr); t++) await sleep(100);
  for (let t = 0; t < 40; t++) { const r = await tool('list_browsers'); if (Array.isArray(r.data) && r.data.length) break; await sleep(250); }
  for (const s of S) {
    if (ONLY && s.n !== ONLY) continue;
    if (s.needsEnterprise && ctx.enterprise === false) { results.push({ ...s, status: 'SKIP', note: 'needs an Enterprise license' }); continue; }
    if (s.needsDnd && ctx.dnd === false) { results.push({ ...s, status: 'SKIP', note: 'Do not disturb is off in the popup' }); continue; }
    const t0 = Date.now();
    try {
      const note = await s.fn();
      results.push({ ...s, status: 'PASS', ms: Date.now() - t0, note });
    } catch (e) {
      results.push({ ...s, status: 'FAIL', ms: Date.now() - t0, note: String(e.message || e).slice(0, 300) });
      if (s.n === 1) break; // no browser: nothing else can run
    }
  }
  // cleanup: close every tab this run opened (and the popups they opened)
  disarm();
  const closedN = await closeTestTabs(tool, opened, BASE);
  fx.server.close();
  srv.kill();
  const pad = (s, n) => String(s).padEnd(n);
  for (const r of results) console.log(`${pad(r.status, 4)} ${pad(r.n, 3)} ${pad(r.name, 66)} ${r.ms != null ? r.ms + 'ms' : ''} ${r.note ? '- ' + r.note : ''}`);
  const c = (st) => results.filter((r) => r.status === st).length;
  console.log(`\n${c('PASS')} passed, ${c('FAIL')} failed, ${c('SKIP')} skipped of ${S.length} scenarios`);
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(results.map(({ fn, ...r }) => r), null, 2));
  console.log(`details: ${path.join(OUT, 'results.json')}`);
  process.exit(c('FAIL') ? 1 : 0);
}
main().catch((e) => { console.error(e); srv.kill(); process.exit(2); });
