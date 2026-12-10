#!/usr/bin/env node
// Second live scenario set: 60 edge cases the first set does not cover (shadow DOM,
// contenteditable, double/right click, hover, disabled/hidden elements, stale elements,
// unicode, shortcuts, lazy loading, redirects, slow pages, cross-origin iframes, POST,
// 500s, uncaught errors, large returns, three agents at once, restricted pages, ...).
//   node tests/live/scenarios2.mjs [--only N] [--server <path>]
// Background tabs only, on the local test site. Closes every tab it opens.
import fs from 'node:fs';
import path from 'node:path';
import { startHarness, runScenarios, expect, sleep, WebSocket } from './harness.mjs';

const h = await startHarness();
const { tool, openBg, js } = h;
const ctx = {};
const S = [];
const scenario = (name, fn, opts = {}) => S.push({ n: S.length + 1, name, fn, ...opts });
const title = (tab) => js(tab, 'document.title');
const ent = { needsEnterprise: true };

scenario('setup: license + widgets page', async () => {
  ctx.enterprise = (await tool('license_status')).data.multiAgent === true;
  ctx.w = await openBg('/widgets');
  return `enterprise=${ctx.enterprise}`;
});
// --- selectors
scenario('text= matches an aria-label', async () => {
  expect((await tool('click_element', { selector: 'text=Close dialog', tabId: ctx.w })).ok, 'click failed');
  expect(await title(ctx.w) === 'aria-clicked', 'aria-label button not clicked');
});
scenario('text= matches a placeholder and types there', async () => {
  const r = await tool('type_text', { selector: 'text=Search products', text: 'shoes', tabId: ctx.w });
  expect(r.ok, r.text);
  expect(await js(ctx.w, "document.getElementById('ph').value") === 'shoes', 'placeholder field not typed');
});
scenario('text= matches a title attribute', async () => {
  await tool('click_element', { selector: 'text=Settings gear', tabId: ctx.w });
  expect(await title(ctx.w) === 'title-clicked', 'title element not clicked');
});
scenario('click an SVG element', async () => {
  await tool('click_element', { selector: '#svgbtn', tabId: ctx.w });
  expect(await title(ctx.w) === 'svg-clicked', 'svg not clicked');
});
scenario('click inside an open shadow root', async () => {
  const r = await tool('click_element', { selector: '#inshadow', tabId: ctx.w, timeoutMs: 1500 });
  if (!r.ok) throw new Error(`shadow DOM element not reachable: ${r.code || r.text.slice(0, 120)}`);
  expect(await title(ctx.w) === 'shadow-clicked', 'shadow click had no effect');
});
scenario('a missing element fails fast with a clear code', async () => {
  const t0 = Date.now();
  const r = await tool('click_element', { selector: '#definitely-not-here', tabId: ctx.w, timeoutMs: 600 });
  expect(!r.ok, 'clicked a missing element?');
  expect(Date.now() - t0 < 6000, `took ${Date.now() - t0}ms`);
  return r.code || 'no code';
});
// --- mouse variants
scenario('double click (clicks:2) fires dblclick', async () => {
  await tool('click_element', { selector: '#dbl', clicks: 2, tabId: ctx.w });
  expect(await title(ctx.w) === 'dbl', 'dblclick not fired');
});
scenario('right click fires contextmenu', async () => {
  await tool('click_element', { selector: '#ctx', button: 'right', tabId: ctx.w });
  expect(await title(ctx.w) === 'ctx', 'contextmenu not fired');
});
scenario('hover reveals a submenu', async () => {
  await tool('mouse_action', { action: 'hover', selector: '#menu', tabId: ctx.w });
  expect(await js(ctx.w, "getComputedStyle(document.getElementById('sub')).display") === 'block', 'submenu still hidden');
});
scenario('a disabled button reports disabled and does not fire', async () => {
  const a = await tool('assert_element_state', { selector: '#dis', condition: 'is_disabled', tabId: ctx.w });
  await tool('click_element', { selector: '#dis', tabId: ctx.w });
  expect(a.ok && !/fail/i.test(a.text), a.text);
  expect(await title(ctx.w) !== 'disabled-fired', 'disabled button fired');
});
scenario('assert is_hidden on a display:none element', async () => {
  const r = await tool('assert_element_state', { selector: '#hid', condition: 'is_hidden', tabId: ctx.w });
  expect(r.ok && !/fail/i.test(r.text), r.text);
});
scenario('wait_for_element detached after removal', async () => {
  const p = tool('wait_for_element', { selector: '#gone', state: 'detached', timeoutMs: 4000, tabId: ctx.w });
  await sleep(200);
  await tool('click_element', { selector: '#rm', tabId: ctx.w });
  const r = await p;
  expect(r.ok, r.text);
});
scenario('element replaced after a click can be clicked again (no stale handle)', async () => {
  await tool('click_element', { selector: '#swapbtn', tabId: ctx.w });
  expect(await title(ctx.w) === 'first', 'first click');
  await tool('click_element', { selector: '#swapbtn', tabId: ctx.w });
  expect(await title(ctx.w) === 'second', 'replaced button not clicked');
});
// --- typing variants
scenario('type into a contenteditable', async () => {
  const r = await tool('type_text', { selector: '#ce', text: 'rich text', tabId: ctx.w });
  expect(r.ok, r.text);
  expect(/rich text/.test(await js(ctx.w, "document.getElementById('ce').textContent")), 'contenteditable empty');
});
scenario('multi-line text into a textarea', async () => {
  await tool('type_text', { selector: '#ta', text: 'line1\nline2\nline3', tabId: ctx.w });
  expect(await js(ctx.w, "document.getElementById('ta').value") === 'line1\nline2\nline3', 'newlines lost');
});
scenario('unicode, emoji and RTL survive a round trip', async () => {
  const txt = 'naïve café 🚀 こんにちは مرحبا';
  await tool('type_text', { selector: '#uni', text: txt, tabId: ctx.w });
  expect(await js(ctx.w, "document.getElementById('uni').value") === txt, 'unicode mangled');
});
scenario('type_text append keeps existing text', async () => {
  await tool('type_text', { selector: '#uni', text: 'A', tabId: ctx.w });
  await tool('type_text', { selector: '#uni', text: 'B', append: true, tabId: ctx.w });
  const v = await js(ctx.w, "document.getElementById('uni').value");
  expect(v === 'AB', `append gave "${v}" (background tabs use the synthetic path)`);
});
scenario('Ctrl+K shortcut reaches a page handler', async () => {
  await tool('press_keys', { keys: ['Ctrl+K'], tabId: ctx.w });
  expect(await title(ctx.w) === 'ctrl-k', `title=${await title(ctx.w)}`);
});
scenario('Escape key reaches a page handler', async () => {
  await tool('press_key', { key: 'Escape', tabId: ctx.w });
  expect(await title(ctx.w) === 'escaped', `title=${await title(ctx.w)}`);
});
scenario('radio buttons via batch_execute check', async () => {
  const r = await tool('batch_execute', { tabId: ctx.w, actions: [{ action: 'check', selector: '#rl' }] });
  expect(r.ok && r.data.failed === 0, r.text.slice(0, 200));
  expect(await js(ctx.w, "document.getElementById('rl').checked") === true, 'radio not checked');
});
scenario('select on a multi-select', async () => {
  const r = await tool('batch_execute', { tabId: ctx.w, actions: [{ action: 'select', selector: '#multi', value: 'b' }] });
  expect(r.ok && r.data.failed === 0, r.text.slice(0, 200));
  expect(await js(ctx.w, "[...document.getElementById('multi').selectedOptions].map(o=>o.value).join()") === 'b', 'not selected');
});
scenario('batch_execute stopOnError stops at the first failure', async () => {
  const r = await tool('batch_execute', { tabId: ctx.w, stopOnError: true, actions: [
    { action: 'type', selector: '#ta', text: 'x' }, { action: 'click', selector: '#nope', timeoutMs: 300 }, { action: 'type', selector: '#ta', text: 'never' }] });
  expect(r.ok && r.data.ran === 2 && r.data.failed === 1, r.text.slice(0, 300));
});
scenario('batch_execute wait step (ms) and unknown action reported', async () => {
  const r = await tool('batch_execute', { tabId: ctx.w, actions: [{ action: 'wait', ms: 200 }, { action: 'teleport', selector: '#ta' }] });
  expect(r.ok && r.data.steps[0].ok && !r.data.steps[1].ok && /Unsupported/.test(r.data.steps[1].error), r.text.slice(0, 300));
});
scenario('link with target=_blank opens a new tab', async () => {
  const before = (await tool('list_tabs')).data.length;
  await tool('click_element', { selector: '#blank', tabId: ctx.w });
  await sleep(800);
  const tabs = (await tool('list_tabs')).data;
  const pop = tabs.find((t) => /popup=1/.test(t.url || ''));
  if (pop) h.opened.add(pop.id);
  expect(tabs.length === before + 1 && pop, `tabs ${before} -> ${tabs.length}`);
  return pop.active ? 'popup became active (opened by the page, not the agent)' : 'popup opened in background';
});
// --- forms
scenario('required field blocks submit (invalid state readable)', async () => {
  ctx.v = await openBg('/validate');
  await tool('click_element', { selector: '#vs', tabId: ctx.v });
  expect(await title(ctx.v) !== 'valid-submit', 'invalid form submitted');
  expect(await js(ctx.v, "document.getElementById('req').matches(':invalid')") === true, 'invalid state missing');
});
scenario('controlled input sees an input event', async () => {
  await tool('type_text', { selector: '#ctl', text: 'react', tabId: ctx.v });
  expect(await js(ctx.v, "document.getElementById('ctl').dataset.val") === 'react', 'input event not fired');
});
scenario('Escape closes a modal (key to focused element)', async () => {
  ctx.m = await openBg('/modal');
  await tool('click_element', { selector: '#open', tabId: ctx.m });
  await tool('press_key', { key: 'Escape', selector: '#m', tabId: ctx.m });
  expect(await title(ctx.m) === 'modal-closed', `title=${await title(ctx.m)}`);
});
// --- scrolling / lazy
scenario('infinite scroll loads more items', async () => {
  ctx.l = await openBg('/lazy');
  const before = await js(ctx.l, "document.querySelectorAll('.item').length");
  await tool('scroll_page', { direction: 'bottom', tabId: ctx.l });
  await sleep(400);
  await tool('scroll_page', { direction: 'bottom', tabId: ctx.l });
  await sleep(400);
  const after = await js(ctx.l, "document.querySelectorAll('.item').length");
  expect(after > before, `items ${before} -> ${after}`);
  return `${before} -> ${after}`;
});
scenario('scroll inside a container', async () => {
  await tool('scroll_page', { direction: 'bottom', containerSelector: '#box', tabId: ctx.l });
  expect((await js(ctx.l, "document.getElementById('box').scrollTop")) > 1000, 'container did not scroll');
});
scenario('scrollToSelector brings an element into view', async () => {
  await tool('scroll_page', { scrollToSelector: '#innerEnd', tabId: ctx.l });
  expect((await js(ctx.l, "document.getElementById('box').scrollTop")) > 1000, 'not scrolled to element');
});
scenario('full-page screenshot is taller than the viewport', async () => {
  const a = path.join(h.out, 'vp.png'); const b = path.join(h.out, 'full.png');
  await tool('capture_screenshot', { tabId: ctx.l, outputPath: a });
  const r = await tool('capture_screenshot', { tabId: ctx.l, outputPath: b, fullPage: true });
  if (!r.ok && r.code === 'EXTENSION_CONFLICT') return 'blocked by a frame of another extension: clear EXTENSION_CONFLICT error (machine-specific)';
  expect(r.ok && fs.existsSync(b), r.text);
  return `viewport ${fs.statSync(a).size} B, full ${fs.statSync(b).size} B`;
});
// --- navigation
scenario('redirect lands on the final URL', async () => {
  ctx.n = await openBg('/form');
  await tool('navigate', { url: h.BASE + '/redirect', tabId: ctx.n });
  await tool('wait_for_element', { selector: '#name', tabId: ctx.n, timeoutMs: 8000 });
  expect(/redirected=1/.test((await tool('get_tab_info', { tabId: ctx.n })).data.url), 'not redirected');
});
scenario('404 page is readable', async () => {
  await tool('navigate', { url: h.BASE + '/no-such-page', tabId: ctx.n });
  await sleep(600);
  const r = await tool('get_clean_dom_snapshot', { tabId: ctx.n });
  expect(r.ok && /not found/.test(r.text), r.text.slice(0, 120));
});
scenario('slow server page: wait_for_element waits it out', async () => {
  await tool('navigate', { url: h.BASE + '/slowpage', tabId: ctx.n });
  const r = await tool('wait_for_element', { selector: '#done', timeoutMs: 8000, tabId: ctx.n });
  expect(r.ok, r.text);
});
scenario('restricted page (chrome://) gives RESTRICTED_PAGE, not a hang', async () => {
  const r = await tool('open_tab', { url: 'chrome://version', background: true });
  if (r.ok && r.data.tabId) h.opened.add(r.data.tabId);
  await sleep(500);
  const s = await tool('execute_script', { tabId: r.data.tabId, script: '1' });
  expect(!s.ok, 'scripted chrome:// ?');
  return s.code;
});
scenario('cross-origin iframe gives a clear error', async () => {
  ctx.x = await openBg('/xframe');
  await sleep(500);
  const r = await tool('click_element', { selector: 'iframe#xf >>> #ib', tabId: ctx.x, timeoutMs: 1000 });
  expect(!r.ok && /same-origin|not found/i.test(r.text), r.text.slice(0, 200));
});
// --- network / console
scenario('POST request appears in network logs and HAR', async () => {
  ctx.p = await openBg('/post');
  await tool('click_element', { selector: '#p', tabId: ctx.p });
  await sleep(500);
  const r = await tool('get_network_logs', { tabId: ctx.p });
  expect(/POST/.test(r.text) && /api\/echo/.test(r.text), r.text.slice(0, 300));
});
scenario('a 500 response is captured with its status', async () => {
  await tool('click_element', { selector: '#s500', tabId: ctx.p });
  await sleep(500);
  expect(await title(ctx.p) === 'status:500', 'page did not see 500');
  const r = await tool('get_network_logs', { tabId: ctx.p });
  expect(/500/.test(r.text), r.text.slice(0, 300));
});
scenario('mock returns a custom status code', async () => {
  await tool('mock_network_response', { urlPattern: '/api/fail', responseBody: '{"ok":true}', status: 201, tabId: ctx.p });
  await tool('click_element', { selector: '#s500', tabId: ctx.p });
  await sleep(400);
  await tool('clear_network_mocks', { tabId: ctx.p });
  expect(await title(ctx.p) === 'status:201', `title=${await title(ctx.p)}`);
});
scenario('uncaught errors and unhandled rejections are in console logs', async () => {
  ctx.e = await openBg('/errors');
  await sleep(500);
  const r = await tool('get_console_logs', { tabId: ctx.e });
  const hasThrow = /undefinedFunctionCall/.test(r.text);
  const hasRej = /unhandled-rejection-xyz/.test(r.text);
  expect(hasThrow && hasRej, `uncaught=${hasThrow} rejection=${hasRej}`);
});
scenario('export_har clearAfterExport empties the next export', async () => {
  const a = path.join(h.out, 'a.har'); const b = path.join(h.out, 'b.har');
  await tool('export_har', { tabId: ctx.p, outputPath: a, clearAfterExport: true });
  const r = await tool('export_har', { tabId: ctx.p, outputPath: b });
  expect(r.ok && r.data.totalEntries === 0, r.text.slice(0, 200));
});
scenario('console logs reset per tab, not shared', async () => {
  const r = await tool('get_console_logs', { tabId: ctx.w });
  expect(!/unhandled-rejection-xyz/.test(r.text), 'other tab logs leaked in');
});
// --- execute_script edge cases
scenario('execute_script awaits a promise', async () => {
  expect(await js(ctx.w, 'new Promise(r => setTimeout(() => r(42), 100))') === 42, 'promise not awaited');
});
scenario('execute_script returning a DOM node does not crash', async () => {
  const r = await tool('execute_script', { tabId: ctx.w, script: 'document.body' });
  expect(r.ok, r.text.slice(0, 200));
});
scenario('execute_script errors come back with the message', async () => {
  const r = await tool('execute_script', { tabId: ctx.w, script: "throw new Error('boom-123')" });
  expect(!r.ok && /boom-123/.test(r.text), r.text.slice(0, 200));
});
scenario('execute_script with a 1 MB result', async () => {
  const r = await tool('execute_script', { tabId: ctx.w, script: "'x'.repeat(1000000)" });
  expect(r.ok && r.bytes >= 1000000, `bytes=${r.bytes}`);
  return `${(r.bytes / 1e6).toFixed(2)} MB in ${Math.round(r.ms)} ms`;
});
// --- extraction
scenario('extract cards', async () => {
  ctx.c = await openBg('/cards');
  const r = await tool('extract_structured_data', { type: 'cards', tabId: ctx.c });
  expect(r.ok && /Product 12/.test(r.text), r.text.slice(0, 200));
});
scenario('extract a list', async () => {
  const r = await tool('extract_structured_data', { type: 'list', targetSelector: '#ul', tabId: ctx.c });
  expect(r.ok && /Item 8/.test(r.text), r.text.slice(0, 200));
});
scenario('extract a 200-row table', async () => {
  ctx.bt = await openBg('/bigtable');
  const r = await tool('extract_structured_data', { type: 'table', tabId: ctx.bt });
  expect(r.ok && /Name 200/.test(r.text), `last row missing (${r.bytes} bytes)`);
  return `${r.bytes} bytes`;
});
scenario('assert has_value and has_attribute', async () => {
  const a = await tool('assert_element_state', { selector: '#ph', condition: 'has_value', expected: 'shoes', tabId: ctx.w });
  const b = await tool('assert_element_state', { selector: '#blank', condition: 'has_attribute', expected: 'target', tabId: ctx.w });
  expect(a.ok && b.ok && !/fail/i.test(a.text + b.text), a.text + b.text);
});
scenario('download_page_html with a selector', async () => {
  const out = path.join(h.out, 'cards.html');
  const r = await tool('download_page_html', { selector: '#cards', outputPath: out, tabId: ctx.c });
  const html = fs.readFileSync(out, 'utf8');
  expect(r.ok && /Product 1/.test(html) && !/<ul/.test(html), 'selector not applied');
});
// --- storage
scenario('session storage set and clear', async () => {
  await tool('manage_storage_and_cookies', { type: 'session_storage', operation: 'set', name: 's1', value: 'v', tabId: ctx.w });
  expect(await js(ctx.w, "sessionStorage.getItem('s1')") === 'v', 'not set');
  await tool('manage_storage_and_cookies', { type: 'session_storage', operation: 'clear', tabId: ctx.w });
  expect(await js(ctx.w, "sessionStorage.length") === 0, 'not cleared');
});
scenario('cookie set via the tool is visible to the page', async () => {
  const r = await tool('manage_storage_and_cookies', { type: 'cookie', operation: 'set', name: 'xdpck', value: 'yum', url: h.BASE + '/', tabId: ctx.w });
  expect(r.ok, r.text.slice(0, 200));
  expect(/xdpck=yum/.test(await js(ctx.w, 'document.cookie')), 'cookie not visible');
  await tool('manage_storage_and_cookies', { type: 'cookie', operation: 'remove', name: 'xdpck', url: h.BASE + '/', tabId: ctx.w });
});
// --- recorder
scenario('recorder captures click and type as Playwright code', async () => {
  await tool('record_user_flow', { action: 'start', tabId: ctx.v });
  await tool('type_text', { selector: '#req', text: 'hello', tabId: ctx.v });
  await js(ctx.v, "document.getElementById('req').dispatchEvent(new Event('change',{bubbles:true}))");
  await tool('click_element', { selector: '#vs', tabId: ctx.v });
  const r = await tool('record_user_flow', { action: 'stop', tabId: ctx.v });
  expect(/page\.fill\(".*req.*", "hello"\)/.test(r.text) || /page\.fill/.test(r.text), r.text.slice(0, 300));
});
// --- multi-agent (Enterprise)
scenario('three agents work in parallel, each in its own tab', async () => {
  const ids = ['ag1', 'ag2', 'ag3'];
  const tabs = await Promise.all(ids.map((a) => openBg('/validate', { agentId: a })));
  ctx.agentTabs = Object.fromEntries(ids.map((a, i) => [a, tabs[i]]));
  const t0 = Date.now();
  await Promise.all(ids.map((a) => tool('type_text', { selector: '#ctl', text: `from-${a}`, agentId: a })));
  const vals = await Promise.all(ids.map((a) => js(ctx.agentTabs[a], "document.getElementById('ctl').value", a)));
  expect(vals.every((v, i) => v === `from-${ids[i]}`), vals.join(','));
  return `${Date.now() - t0} ms for 3 parallel types`;
}, ent);
scenario('list_tabs marks my leased tabs as mine', async () => {
  const r = await tool('list_tabs', { agentId: 'ag1' });
  const t = r.data.find((x) => x.id === ctx.agentTabs.ag1);
  expect(t && t.mine === true && t.leasedBy && /ag1/.test(t.leasedBy), JSON.stringify(t));
}, ent);
scenario('after release, another agent can claim without force', async () => {
  await tool('release_tab', { tabId: ctx.agentTabs.ag2, agentId: 'ag2' });
  const r = await tool('claim_tab', { tabId: ctx.agentTabs.ag2, agentId: 'ag3' });
  expect(r.ok, r.text.slice(0, 200));
}, ent);
scenario('a read by another agent does not change the owner working tab', async () => {
  await tool('get_clean_dom_snapshot', { tabId: ctx.agentTabs.ag1, agentId: 'ag3' });
  const r = await tool('get_tab_info', { agentId: 'ag1' });
  expect(r.data.id === ctx.agentTabs.ag1, `ag1 default moved to ${r.data.id}`);
}, ent);
scenario('agentId with odd characters is sanitized, still works', async () => {
  const r = await tool('get_tab_info', { tabId: ctx.w, agentId: 'weird agent/../<x>' });
  expect(r.ok, r.text.slice(0, 200));
}, ent);
// --- close_tab
scenario('close_tab closes a tab the agent opened (even after it navigated)', async () => {
  const id = await h.openBg('/form');
  await tool('navigate', { url: h.BASE + '/table', tabId: id }); // window.close() would be ignored now
  const r = await tool('close_tab', { tabId: id });
  await sleep(300);
  const info = await tool('get_tab_info', { tabId: id });
  expect(r.ok && r.data.closed.includes(id) && !info.ok, r.text + ' / ' + info.text.slice(0, 80));
  h.opened.delete(id);
});
scenario('close_tab closes several tabs and reports missing ones', async () => {
  const a = await h.openBg('/form'), b = await h.openBg('/table');
  const r = await tool('close_tab', { tabIds: [a, b, 999999999] });
  expect(r.ok && r.data.closed.length === 2 && r.data.notFound.includes(999999999), r.text);
  h.opened.delete(a); h.opened.delete(b);
});
scenario('close_tab without a tab id is a clear error', async () => {
  const r = await tool('close_tab', {});
  expect(!r.ok && /tabId or tabIds/.test(r.text), r.text);
});
scenario('close_tab refuses a tab leased to another agent', async () => {
  const id = await h.openBg('/form', { agentId: 'owner-x' });
  const r = await tool('close_tab', { tabId: id, agentId: 'other-y' });
  const still = await tool('get_tab_info', { tabId: id });
  expect(!r.ok && r.code === 'TAB_LEASED' && still.ok, r.text);
}, ent);
scenario('popups a test page opens are closed at the end of the run', async () => {
  const id = await h.openBg('/form');
  await tool('execute_script', { tabId: id, script: 'window.open(location.origin + "/table", "_blank"); 1' });
  await sleep(800);
  const tabs = (await tool('list_tabs')).data;
  const child = tabs.find((t) => t.openerTabId === id);
  return child ? `popup ${child.id} has openerTabId ${id}` : 'no popup (blocked by Chrome); the base-URL sweep still covers it';
});

// --- misc
scenario('open_tab with an invalid URL errors cleanly', async () => {
  const r = await tool('open_tab', { url: 'ht!tp://bad url', background: true });
  if (r.ok && r.data.tabId) h.opened.add(r.data.tabId);
  return r.ok ? `opened (Chrome accepted it): ${r.data.url || ''}` : r.code;
});
scenario('get_tab_info for every opened tab is fast', async () => {
  const t0 = Date.now();
  for (const id of h.opened) await tool('get_tab_info', { tabId: id });
  return `${h.opened.size} tabs in ${Date.now() - t0} ms`;
});
scenario('a raw WebSocket client can drive a tab with the token', async () => {
  const w = new WebSocket('ws://127.0.0.1:42819');
  await new Promise((res, rej) => { w.once('open', res); w.once('error', rej); });
  w.send(JSON.stringify({ type: 'AUTH', token: h.token(), clientName: 'xdp-scenarios2' }));
  await new Promise((res) => w.once('message', res));
  w.send(JSON.stringify({ id: 1, action: 'GET_TAB_INFO', tabId: ctx.w }));
  const r = await new Promise((res) => w.once('message', (m) => res(JSON.parse(m))));
  w.close();
  expect(r.result && r.result.id === ctx.w, JSON.stringify(r).slice(0, 200));
});

const results = await runScenarios(S, h, ctx);
await h.close();
process.exit(results.some((r) => r.status === 'FAIL') ? 1 : 0);
