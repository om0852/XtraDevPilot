// Loads the real extension/background.js into a VM with a fake `chrome` API and checks
// multi-agent mode: per-agent working tabs, tab leases, per-tab debugger sessions and
// per-tab input queues. No browser needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SRC = fs.readFileSync(path.join(ROOT, 'extension', 'background.js'), 'utf8');

function makeChrome() {
  const ev = () => { const ls = []; return { addListener: (f) => ls.push(f), _fire: (...a) => ls.forEach((f) => f(...a)), _ls: ls }; };
  const tabs = new Map();
  let nextTab = 100;
  let activeId = null;
  const store = { local: {}, session: {} };
  const area = (name) => ({
    get: (keys, cb) => { const out = {}; for (const k of [].concat(keys)) if (k in store[name]) out[k] = store[name][k]; cb(out); },
    set: (obj, cb) => { Object.assign(store[name], obj); cb && cb(); }
  });
  const attached = new Set();
  const log = { attach: [], detach: [] };
  const chrome = {
    runtime: { id: 'abcdefghijklmnopabcdefghijklmnop', lastError: undefined, getManifest: () => ({ version: 'test' }), onMessage: ev(), onStartup: ev(), onInstalled: ev(), getPlatformInfo: () => {} },
    storage: { local: area('local'), session: area('session') },
    tabs: {
      onRemoved: ev(), onActivated: ev(), onUpdated: ev(),
      get: (id, cb) => { const t = tabs.get(id); chrome.runtime.lastError = t ? undefined : { message: 'No tab' }; cb(t); chrome.runtime.lastError = undefined; },
      query: (q, cb) => cb(q && q.active ? [tabs.get(activeId)].filter(Boolean) : [...tabs.values()]),
      create: (o, cb) => { const t = { id: nextTab++, url: o.url, status: 'loading', windowId: 1 }; tabs.set(t.id, t); if (o.active !== false) activeId = t.id; cb(t); },
      update: (id, o, cb) => { const t = tabs.get(id); Object.assign(t, o); cb(t); },
      sendMessage: (id, m, cb) => cb && cb()
    },
    windows: { create: (o, cb) => { const t = { id: nextTab++, url: o.url, status: 'loading', windowId: 2 }; tabs.set(t.id, t); cb({ id: 2, tabs: [t] }); } },
    debugger: {
      onDetach: ev(), onEvent: ev(),
      attach: (target, v, cb) => { attached.add(target.tabId); log.attach.push(target.tabId); cb(); },
      detach: (target, cb) => { attached.delete(target.tabId); log.detach.push(target.tabId); cb && cb(); },
      sendCommand: (target, method, params, cb) => cb({})
    },
    action: { setBadgeText: () => {}, setBadgeBackgroundColor: () => {} },
    scripting: { executeScript: () => Promise.resolve([]) }
  };
  return { chrome, tabs, store, attached, log, setActive: (id) => { activeId = id; } };
}

async function load(seed) {
  const env = makeChrome();
  if (seed) { Object.assign(env.store.session, seed.session || {}); for (const t of seed.tabs || []) env.tabs.set(t.id, t); }
  class FakeWS { constructor() { this.readyState = 0; } send() {} close() {} }
  FakeWS.OPEN = 1; FakeWS.CONNECTING = 0;
  const timers = [];
  const ctx = vm.createContext({
    chrome: env.chrome, console: { log() {}, error() {}, warn() {} }, WebSocket: FakeWS,
    navigator: { userAgent: 'test', platform: 'test' },
    setTimeout: (f, ms) => { const t = setTimeout(f, Math.min(ms, 5)); t.unref?.(); timers.push(t); return t; },
    clearTimeout, setInterval: () => 0, clearInterval: () => {}, Promise, Date, Map, Set, JSON, Math, Error, URL, btoa, atob,
    self: { navigator: { platform: 'test' } }
  });
  vm.runInContext(SRC, ctx, { filename: 'background.js' });
  await new Promise((r) => setTimeout(r, 30));
  return { ctx, env };
}

test('each agent gets its own working tab', async () => {
  const { ctx } = await load();
  const a = await ctx.handleAction('OPEN_TAB', { url: 'https://a.example', _agent: 'A' });
  const b = await ctx.handleAction('OPEN_TAB', { url: 'https://b.example', _agent: 'B' });
  assert.notEqual(a.tabId, b.tabId);
  assert.equal((await ctx.resolveTargetTab({ _agent: 'A' })).id, a.tabId);
  assert.equal((await ctx.resolveTargetTab({ _agent: 'B' })).id, b.tabId);
  assert.equal(a.leasedTo, 'A');
});

test('a leased tab blocks other agents from changing it, but not from reading it', async () => {
  const { ctx } = await load();
  const a = await ctx.handleAction('OPEN_TAB', { url: 'https://a.example', _agent: 'A' });
  await assert.rejects(ctx.checkLease('CLICK_ELEMENT', { _agent: 'B', tabId: a.tabId }), /TAB_LEASED/);
  await assert.rejects(ctx.checkLease('NAVIGATE', { _agent: 'B', tabId: a.tabId }), /TAB_LEASED/);
  await assert.rejects(ctx.checkLease('EXECUTE_SCRIPT', { _agent: 'B', tabId: a.tabId }), /TAB_LEASED/);
  await ctx.checkLease('GET_CLEAN_DOM', { _agent: 'B', tabId: a.tabId });
  await ctx.checkLease('CAPTURE_SCREENSHOT', { _agent: 'B', tabId: a.tabId });
  await ctx.checkLease('CLICK_ELEMENT', { _agent: 'A', tabId: a.tabId });
  await ctx.checkLease('CLICK_ELEMENT', { tabId: a.tabId }); // legacy caller (no agent key): not enforced
});

test('an agent without its own tab does not fall into a tab another agent leased', async () => {
  const { ctx, env } = await load();
  const a = await ctx.handleAction('OPEN_TAB', { url: 'https://a.example', _agent: 'A' });
  env.setActive(a.tabId); // the user is looking at A's tab
  await assert.rejects(ctx.checkLease('TYPE_TEXT', { _agent: 'C' }), /TAB_LEASED/);
});

test('claim_tab needs force to take another agent\'s tab; release_tab frees it', async () => {
  const { ctx } = await load();
  const a = await ctx.handleAction('OPEN_TAB', { url: 'https://a.example', _agent: 'A' });
  await assert.rejects(ctx.handleAction('CLAIM_TAB', { _agent: 'B', tabId: a.tabId }), /TAB_LEASED/);
  const forced = await ctx.handleAction('CLAIM_TAB', { _agent: 'B', tabId: a.tabId, force: true });
  assert.equal(forced.previousOwner, 'A');
  await assert.rejects(ctx.checkLease('CLICK_ELEMENT', { _agent: 'A', tabId: a.tabId }), /TAB_LEASED/);
  await assert.rejects(ctx.handleAction('RELEASE_TAB', { _agent: 'A', tabId: a.tabId }), /TAB_LEASED/);
  const rel = await ctx.handleAction('RELEASE_TAB', { _agent: 'B', tabId: a.tabId });
  assert.equal(rel.released, true);
  await ctx.checkLease('CLICK_ELEMENT', { _agent: 'A', tabId: a.tabId });
});

test('list_tab_leases and list_tabs show owners; closing a tab drops its lease', async () => {
  const { ctx, env } = await load();
  const a = await ctx.handleAction('OPEN_TAB', { url: 'https://a.example', _agent: 'A' });
  const leases = await ctx.handleAction('LIST_TAB_LEASES', { _agent: 'B' });
  assert.equal(leases.you, 'B');
  assert.equal(JSON.stringify(leases.leases.map((l) => [l.tabId, l.agent, l.mine])), JSON.stringify([[a.tabId, 'A', false]]));
  const tabs = await ctx.handleAction('LIST_TABS', { _agent: 'A' });
  const t = tabs.find((x) => x.id === a.tabId);
  assert.equal(t.leasedBy, 'A'); assert.equal(t.mine, true); assert.equal(t.working, true);
  env.tabs.delete(a.tabId);
  env.chrome.tabs.onRemoved._fire(a.tabId);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal((await ctx.handleAction('LIST_TAB_LEASES', {})).leases.length, 0);
});

test('open_tab newWindow opens a leased tab in its own window', async () => {
  const { ctx } = await load();
  const r = await ctx.handleAction('OPEN_TAB', { url: 'https://w.example', newWindow: true, _agent: 'W' });
  assert.equal(r.windowId, 2);
  assert.equal(r.leasedTo, 'W');
});

test('leases and working tabs survive a service-worker restart', async () => {
  const { ctx, env } = await load();
  const a = await ctx.handleAction('OPEN_TAB', { url: 'https://a.example', _agent: 'A' });
  await new Promise((r) => setTimeout(r, 30)); // debounced save
  // A fresh worker over the same session storage and tabs:
  const { ctx: ctx2 } = await load({ session: env.store.session, tabs: [...env.tabs.values()] });
  assert.equal((await ctx2.resolveTargetTab({ _agent: 'A' }, { updateSticky: false })).id, a.tabId);
  await assert.rejects(ctx2.checkLease('CLICK_ELEMENT', { _agent: 'B', tabId: a.tabId }), /TAB_LEASED/);
});

test('debugger sessions are per tab: attaching tab 2 does not detach tab 1', async () => {
  const { ctx, env } = await load();
  await ctx.dbgEnsure(1);
  await ctx.dbgEnsure(2);
  assert.deepEqual([...env.attached].sort(), [1, 2]);
  assert.equal(env.log.detach.length, 0);
  await ctx.dbgEnsure(1); // reused, no second attach
  assert.equal(env.log.attach.filter((x) => x === 1).length, 1);
});

test('debugger sessions are capped; the least recently used is detached', async () => {
  const { ctx, env } = await load();
  for (let i = 1; i <= 7; i++) await ctx.dbgEnsure(i);
  assert.equal(env.attached.size, 6);
  assert.ok(!env.attached.has(1));
});

test('input is serialized per tab, and different tabs run in parallel', async () => {
  const { ctx } = await load();
  const order = [];
  const job = (name, ms) => () => new Promise((r) => { order.push(`${name}:start`); setTimeout(() => { order.push(`${name}:end`); r(name); }, ms); });
  await Promise.all([
    ctx.serializeInput(1, job('t1a', 40)),
    ctx.serializeInput(1, job('t1b', 5)),
    ctx.serializeInput(2, job('t2a', 5))
  ]);
  // Same tab: t1b only starts after t1a ends. Other tab: t2a starts before t1a ends.
  assert.ok(order.indexOf('t1b:start') > order.indexOf('t1a:end'), order.join(' '));
  assert.ok(order.indexOf('t2a:start') < order.indexOf('t1a:end'), order.join(' '));
});

test('concurrent attaches never exceed the session cap, and same-tab callers share one attach', async () => {
  const { ctx, env } = await load();
  await Promise.all([1, 2, 3, 4, 5, 6, 7, 8, 1, 2].map((id) => ctx.dbgEnsure(id)));
  assert.ok(env.attached.size <= 6, `attached ${env.attached.size}`);
  assert.equal(env.log.attach.filter((x) => x === 1).length <= 2, true);
});

test('export_har with clearAfterExport respects leases; plain export does not', async () => {
  const { ctx } = await load();
  const a = await ctx.handleAction('OPEN_TAB', { url: 'https://a.example', _agent: 'A' });
  await ctx.checkLease('EXPORT_HAR', { _agent: 'B', tabId: a.tabId });
  await assert.rejects(ctx.checkLease('EXPORT_HAR', { _agent: 'B', tabId: a.tabId, clearAfterExport: true }), /TAB_LEASED/);
});

test('checkLease returns the tab it checked, so the command is pinned to it', async () => {
  const { ctx } = await load();
  const a = await ctx.handleAction('OPEN_TAB', { url: 'https://a.example', _agent: 'A' });
  assert.equal(await ctx.checkLease('CLICK_ELEMENT', { _agent: 'A' }), a.tabId);
  assert.equal(await ctx.checkLease('GET_DOM', { _agent: 'A' }), null);
});

test('reading another agent\'s tab does not make it your working tab', async () => {
  const { ctx } = await load();
  const a = await ctx.handleAction('OPEN_TAB', { url: 'https://a.example', _agent: 'A' });
  const b = await ctx.handleAction('OPEN_TAB', { url: 'https://b.example', _agent: 'B' });
  await ctx.resolveTargetTab({ _agent: 'B', tabId: a.tabId }); // e.g. B screenshots A's tab
  assert.equal((await ctx.resolveTargetTab({ _agent: 'B' }, { updateSticky: false })).id, b.tabId);
});

test('closing a tab while the worker is still loading saved state does not resurrect its lease', async () => {
  const seedTab = { id: 900, url: 'https://x.example', windowId: 1 };
  const session = { 'xdp.agents': { sticky: { A: 900 }, leases: { 900: { agent: 'A', at: Date.now() } } } };
  const { ctx, env } = await load({ session, tabs: [seedTab] });
  env.tabs.delete(900);
  env.chrome.tabs.onRemoved._fire(900);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await ctx.handleAction('LIST_TAB_LEASES', {})).leases.length, 0);
});
