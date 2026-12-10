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

export async function startHarness({ fixturePort = 42910 } = {}) {
  const serverPath = argValue('--server') ? path.resolve(argValue('--server')) : path.join(ROOT, 'mcp-server', 'index.js');
  const srv = spawn(process.execPath, [serverPath], { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'] });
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
  const rpc = (method, params, timeoutMs = 60000) => {
    const id = rpcId++;
    srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return new Promise((res, rej) => { waiters.set(id, res); setTimeout(() => rej(new Error(`rpc timeout ${method} ${params && params.name}`)), timeoutMs); });
  };
  // Returns { ok, data, text, code, ms, bytes }
  const tool = async (name, args = {}, timeoutMs) => {
    const t0 = performance.now();
    const r = await rpc('tools/call', { name, arguments: args }, timeoutMs);
    const ms = performance.now() - t0;
    const first = r.result && r.result.content && r.result.content[0];
    const text = first && typeof first.text === 'string' ? first.text : JSON.stringify(r.error || r);
    let data = text;
    try { data = JSON.parse(text); } catch (e) {}
    const isErr = !!(r.result && r.result.isError);
    return { ok: !isErr, data, text, code: isErr && data && data.error ? data.error.code : null, ms, bytes: Buffer.byteLength(text) };
  };

  const fx = await startFixtureServer(fixturePort);
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'xdp-live', version: '1' } });
  for (let t = 0; t < 50 && !/listening on|client mode/.test(stderr); t++) await sleep(100);
  for (let t = 0; t < 40; t++) { const r = await tool('list_browsers'); if (Array.isArray(r.data) && r.data.length) break; await sleep(250); }

  const opened = new Set();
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
      return (process.env.XTRADEVPILOT_TOKEN || fs.readFileSync(path.join(os.homedir(), '.xtradevpilot', 'bridge-token'), 'utf8')).trim();
    },
    async close() {
      for (const id of opened) { try { await tool('execute_script', { tabId: id, script: 'window.close()' }, 5000); } catch (e) {} }
      fx.server.close();
      srv.kill();
    }
  };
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
