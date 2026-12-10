// Shared live-test harness: starts an MCP server (this repo's, or --server <path>),
// talks MCP over stdio, opens background tabs on the local test site and cleans up.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { startFixtureServer } from './fixtures.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(path.join(ROOT, 'package.json'));
export const WebSocket = require('ws');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const argValue = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null);

// Close every tab a test run opened: the ids the tools reported, tabs those pages opened
// themselves (popups, target=_blank) and anything still on the local test site. Uses the
// close_tab tool; window.close() is ignored by Chrome once a tab has navigated.
export async function closeTestTabs(tool, tracked, base, keep = new Set()) {
  const list = await tool('list_tabs', {}, 10000).catch(() => null);
  const tabs = list && Array.isArray(list.data) ? list.data : [];
  const ids = new Set(tracked); // close_tab reports tabs that are already gone as notFound
  const origin = (u) => { try { return new URL(u).origin; } catch (e) { return null; } };
  const baseOrigin = base ? origin(base) : null;
  for (const t of tabs) if (baseOrigin && typeof t.url === 'string' && origin(t.url) === baseOrigin) ids.add(t.id);
  for (let grew = true; grew;) { // children of tabs we close, and their children
    grew = false;
    for (const t of tabs) if (t.openerTabId != null && ids.has(t.openerTabId) && !ids.has(t.id)) { ids.add(t.id); grew = true; }
  }
  for (const id of keep) ids.delete(id);
  if (!ids.size) return 0;
  const r = await tool('close_tab', { tabIds: [...ids], force: true }, 15000).catch(() => null);
  const gone = [];
  if (r && r.ok && r.data && Array.isArray(r.data.closed)) {
    gone.push(...r.data.closed, ...(r.data.notFound || []));
    if (r.data.refused && r.data.refused.length) console.error('could not close test tabs:', JSON.stringify(r.data.refused));
  } else { // older server without close_tab
    for (const id of ids) { try { const c = await tool('execute_script', { tabId: id, script: 'window.close()' }, 5000); if (c.ok) gone.push(id); } catch (e) {} }
  }
  for (const id of gone) tracked.delete(id);
  return r && r.ok && r.data && Array.isArray(r.data.closed) ? r.data.closed.length : gone.length;
}

// Remember tabs a tool call opened (open_tab, navigate that opened a background tab).
export function trackOpened(tracked, name, r) {
  if (r && r.ok && r.data && r.data.tabId != null && (name === 'open_tab' || r.data.openedNewTab)) tracked.add(r.data.tabId);
}

// Clean up on Ctrl+C / kill / crash too, not only at the normal end of a run.
export function cleanupOnExit(cleanup) {
  let done = false;
  const run = async (code) => { if (done) return; done = true; try { await Promise.race([cleanup(), sleep(20000)]); } catch (e) {} process.exit(code); };
  const handlers = {
    SIGINT: () => run(130),
    SIGTERM: () => run(143),
    uncaughtException: (e) => { console.error(e); run(2); },
    unhandledRejection: (e) => { console.error(e); run(2); }
  };
  for (const [ev, fn] of Object.entries(handlers)) process.once(ev, fn);
  // disarm: the normal end of a run cleans up itself; Node gets its default handling back.
  return () => { done = true; for (const [ev, fn] of Object.entries(handlers)) process.removeListener(ev, fn); };
}

export async function startHarness({ fixturePort = 42910, env = null } = {}) {
  const serverPath = argValue('--server') ? path.resolve(argValue('--server')) : path.join(ROOT, 'mcp-server', 'index.js');
  // detached: Ctrl+C must not kill the server before cleanup has closed the test tabs.
  // It still exits with us: its stdin closes.
  const srv = spawn(process.execPath, [serverPath], { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'], detached: true, windowsHide: true, ...(env ? { env: { ...process.env, ...env } } : {}) });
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
  const failers = new Map();
  srv.on('exit', () => { for (const fail of failers.values()) fail(new Error('MCP server exited')); failers.clear(); waiters.clear(); });
  const rpc = (method, params, timeoutMs = 60000) => {
    if (srv.exitCode != null || srv.signalCode != null) return Promise.reject(new Error('MCP server exited'));
    const id = rpcId++;
    srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return new Promise((res, rej) => {
      const timer = setTimeout(() => { failers.delete(id); waiters.delete(id); rej(new Error(`rpc timeout ${method} ${params && params.name}`)); }, timeoutMs);
      waiters.set(id, (m) => { clearTimeout(timer); failers.delete(id); res(m); });
      failers.set(id, (e) => { clearTimeout(timer); rej(e); });
    });
  };
  // Returns { ok, data, text, code, ms, bytes }
  const opened = new Set();
  const tool = async (name, args = {}, timeoutMs) => {
    const t0 = performance.now();
    const r = await rpc('tools/call', { name, arguments: args }, timeoutMs);
    const ms = performance.now() - t0;
    const first = r.result && r.result.content && r.result.content[0];
    const text = first && typeof first.text === 'string' ? first.text : JSON.stringify(r.error || r);
    let data = text;
    try { data = JSON.parse(text); } catch (e) {}
    const isErr = !!(r.result && r.result.isError);
    const out = { ok: !isErr, data, text, code: isErr && data && data.error ? data.error.code : null, ms, bytes: Buffer.byteLength(text) };
    trackOpened(opened, name, out);
    return out;
  };

  const fx = await startFixtureServer(fixturePort);
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'xdp-live', version: '1' } });
  for (let t = 0; t < 50 && !/listening on|client mode/.test(stderr); t++) await sleep(100);
  // Wait for a browser to connect (CI starts Chrome just before: XDP_WAIT_BROWSER_MS=60000).
  const waitUntil = Date.now() + (Number(process.env.XDP_WAIT_BROWSER_MS) || 10000);
  while (Date.now() < waitUntil) { const r = await tool('list_browsers'); if (Array.isArray(r.data) && r.data.length) break; await sleep(250); }

  const h = {
    BASE: fx.base, srv, rpc, tool, opened, init,
    stderr: () => stderr,
    out: fs.mkdtempSync(path.join(os.tmpdir(), 'xdp-live-')),
    async openBg(url, extra = {}) {
      const r = await tool('open_tab', { url: /^https?:/.test(url) ? url : fx.base + url, background: true, ...extra });
      if (!r.ok || !r.data.tabId) throw new Error(`open_tab failed: ${r.text.slice(0, 200)}`);
      opened.add(r.data.tabId);
      await tool('wait_for_element', { selector: 'body', tabId: r.data.tabId, timeoutMs: 15000, ...(extra.agentId ? { agentId: extra.agentId } : {}) });
      await sleep(250);
      return r.data.tabId;
    },
    async js(tabId, script, agentId) {
      const r = await tool('execute_script', { tabId, script, ...(agentId ? { agentId } : {}) });
      if (!r.ok) throw new Error(`execute_script failed: ${r.text.slice(0, 200)}`);
      return r.data;
    },
    token() {
      const home = (env && env.XTRADEVPILOT_HOME) || process.env.XTRADEVPILOT_HOME || path.join(os.homedir(), '.xtradevpilot');
      return ((env && env.XTRADEVPILOT_TOKEN) || process.env.XTRADEVPILOT_TOKEN || fs.readFileSync(path.join(home, 'bridge-token'), 'utf8')).trim();
    },
    async closeTabs() { return closeTestTabs(tool, opened, fx.base); },
    async close() {
      disarm();
      const n = await closeTestTabs(tool, opened, fx.base);
      if (n) console.log(`closed ${n} test tab(s)`);
      fx.server.close();
      srv.kill();
    }
  };
  const disarm = cleanupOnExit(async () => { await closeTestTabs(tool, opened, fx.base); fx.server.close(); srv.kill(); });
  return h;
}

export function expect(cond, msg) { if (!cond) throw new Error(msg); }

export async function runScenarios(S, h, ctx) {
  const results = [];
  const only = argValue('--only') ? Number(argValue('--only')) : null;
  for (const s of S) {
    if (only && s.n !== only && !/^setup/.test(s.name)) continue; // setup steps always run
    if (s.needsEnterprise && ctx.enterprise === false) { results.push({ ...s, status: 'SKIP', note: 'needs an Enterprise license' }); continue; }
    const t0 = Date.now();
    try {
      const note = await s.fn();
      results.push({ ...s, status: 'PASS', ms: Date.now() - t0, note });
    } catch (e) {
      results.push({ ...s, status: 'FAIL', ms: Date.now() - t0, note: String(e.message || e).replace(/\s+/g, ' ').slice(0, 300) });
    }
  }
  const pad = (v, n) => String(v).padEnd(n);
  for (const r of results) console.log(`${pad(r.status, 4)} ${pad(r.n, 3)} ${pad(r.name, 70)} ${r.ms != null ? r.ms + 'ms' : ''} ${r.note ? '- ' + r.note : ''}`);
  const c = (st) => results.filter((r) => r.status === st).length;
  console.log(`\n${c('PASS')} passed, ${c('FAIL')} failed, ${c('SKIP')} skipped of ${S.length} scenarios`);
  fs.writeFileSync(path.join(h.out, 'results.json'), JSON.stringify(results.map(({ fn, ...r }) => r), null, 2));
  console.log(`details: ${path.join(h.out, 'results.json')}`);
  return results;
}
