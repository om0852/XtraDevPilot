#!/usr/bin/env node
// Live policy and audit scenarios (design 14.6 item 6, 14.10 R17), in the real Chrome.
// Starts its own bridge with a throwaway XTRADEVPILOT_HOME and a user policy file, so it
// must be the primary bridge: when another bridge already holds the port, it prints SKIP.
//   node tests/live/policy.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { pathToFileURL } from 'node:url';
import { startHarness, runScenarios, expect, sleep, ROOT } from './harness.mjs';

const portBusy = (port) => new Promise((resolve) => {
  const s = net.connect({ host: '127.0.0.1', port }, () => { s.destroy(); resolve(true); });
  s.on('error', () => resolve(false));
  setTimeout(() => { s.destroy(); resolve(false); }, 800);
});
if (await portBusy(Number(process.env.XTRADEVPILOT_PORT) || 42819)) {
  console.log('SKIP  another bridge holds the port, so this run could not own the policy (stop it, or run in CI).');
  process.exit(0);
}

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'xdp-live-policy-'));
const POLICY = path.join(HOME, 'policy.json');
const writePolicy = (doc) => fs.writeFileSync(POLICY, JSON.stringify({ schemaVersion: 1, ...doc }));
const h = await startHarness({ fixturePort: 42934, env: { XTRADEVPILOT_HOME: HOME, XTRADEVPILOT_MACHINE_DIR: path.join(HOME, 'machine') } });
const { tool, openBg } = h;
const { createAuditLog } = await import(pathToFileURL(path.join(ROOT, 'src', 'audit', 'index.js')).href);
const S = [];
const ctx = {};
const scenario = (name, fn) => S.push({ n: S.length + 1, name, fn });
// The extension hears about policy changes within ~2 s (POLICY_NODE_LAYERS).
const settle = () => sleep(2600);

scenario('setup: no policy, a page opens normally', async () => {
  ctx.form = await openBg('/form');
  const r = await tool('get_bridge_status');
  expect(r.ok && r.data.browsers.length >= 1, r.text);
  return `browsers=${r.data.browsers.length}`;
});
scenario('read-only mode: click refused, read allowed', async () => {
  writePolicy({ tools: { allowCategories: ['read', 'navigate'] } });
  await settle();
  const c = await tool('click_element', { selector: '#hello', tabId: ctx.form });
  const d = await tool('get_clean_dom_snapshot', { tabId: ctx.form });
  expect(!c.ok && c.code === 'POLICY_DENIED' && d.ok, `${c.text.slice(0, 120)} / ${d.ok}`);
});
scenario('a blocked site: open_tab refused in the extension, list_tabs masks a blocked tab', async () => {
  writePolicy({ domains: { block: ['127.0.0.1'] } });
  await settle();
  const o = await tool('open_tab', { url: h.BASE + '/cards', background: true });
  const tabs = await tool('list_tabs');
  const mine = (tabs.data || []).find((t) => t.id === ctx.form);
  expect(!o.ok && o.code === 'POLICY_DENIED' && mine && mine.url === '[blocked by policy]', `${o.text.slice(0, 120)} / ${mine && mine.url}`);
});
scenario('get_policy shows the user layer and the browser reports it', async () => {
  const p = await tool('get_policy');
  expect(p.ok && p.data.layers.some((l) => l.source === 'user'), p.text.slice(0, 200));
  const st = await tool('get_bridge_status');
  return `policyHash=${st.data.policyHash}`;
});
scenario('removing the policy restores normal behaviour', async () => {
  fs.rmSync(POLICY);
  await settle();
  const c = await tool('click_element', { selector: '#hello', tabId: ctx.form });
  expect(c.ok, c.text.slice(0, 200));
});
scenario('the audit log has hash-chained records for all of this, including refusals', async () => {
  await sleep(1500); // extension sync
  const log = createAuditLog({ dir: path.join(HOME, 'audit'), readOnly: true });
  const recs = log.tail(500);
  const denied = recs.filter((r) => r.decision === 'deny').length;
  const v = log.verify();
  const extChains = v.chains.filter((c) => c.chain.startsWith('extension:'));
  expect(v.ok && denied >= 2 && extChains.length >= 1 && extChains[0].checked > 0, JSON.stringify(v).slice(0, 300));
  return `${recs.length} bridge records, ${denied} refusals, extension chain ${extChains[0].checked} records, all verified`;
});

const results = await runScenarios(S, h, ctx);
await h.close();
try { fs.rmSync(HOME, { recursive: true, force: true }); } catch (e) {}
process.exit(results.some((r) => r.status === 'FAIL') ? 1 : 0);
