// End-to-end wire test for the local xtradevpilot MCP server (2.7.0).
// Spawns the real server on a spare bridge port, plays the Chrome extension over
// WebSocket, drives the server over MCP stdio, and asserts on what the extension
// actually receives. The real extension never dials this port, so it's isolated.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Run: npm run test:wire   (needs `npm install`; uses a spare port, no browser needed)
const ROOT = process.argv[2] || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 42899;
const require = createRequire(path.join(ROOT, 'package.json'));
const WebSocket = require('ws');

const results = [];
const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail }); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A throwaway pairing token, so the test never touches ~/.xtradevpilot.
const TOKEN = 'wire-test-token-' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
// A throwaway XTRADEVPILOT_HOME too (token file, protected-path checks).
const XDP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'xdp-wire-'));
// Multi-agent mode is an Enterprise feature: the main test bridge gets a throwaway
// license signed with a throwaway key (never the vendor key). A second, unlicensed
// bridge later checks the Community behaviour.
const { publicKey: LIC_PUB, privateKey: LIC_PRIV } = crypto.generateKeyPairSync('ed25519');
const canonical = (v) => Array.isArray(v) ? '[' + v.map(canonical).join(',') + ']'
  : (v && typeof v === 'object') ? '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}' : JSON.stringify(v);
const licBody = { licenseId: 'lic_wire', org: 'Wire Test', tier: 'enterprise', seats: 1, features: [], issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86400000).toISOString(), graceDays: 0 };
const TEST_LICENSE = JSON.stringify({ ...licBody, sig: crypto.sign(null, Buffer.from(canonical(licBody)), LIC_PRIV).toString('base64') });
const XDP_MACHINE = path.join(XDP_HOME, 'machine');
const BASE_ENV = { ...process.env, XTRADEVPILOT_PORT: String(PORT), XTRADEVPILOT_TOKEN: TOKEN, XTRADEVPILOT_HOME: XDP_HOME, XTRADEVPILOT_MACHINE_DIR: XDP_MACHINE };
delete BASE_ENV.XTRADEVPILOT_LICENSE;
const SERVER_ENV = { ...BASE_ENV, XDP_WIRE_SECRET: 'wire-s3cret-Value9', NODE_ENV: 'test', XTRADEVPILOT_LICENSE: TEST_LICENSE, XTRADEVPILOT_LICENSE_TEST_PUBKEY: LIC_PUB.export({ type: 'spki', format: 'pem' }) };
const srv = spawn(process.execPath, [path.join(ROOT, 'mcp-server', 'index.js')], {
  cwd: ROOT, env: SERVER_ENV, stdio: ['pipe', 'pipe', 'pipe']
});
let stderr = '';
srv.stderr.on('data', (d) => { stderr += d; });

// --- MCP stdio client ---
let buf = '';
const waiters = new Map();
srv.stdout.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    try { const m = JSON.parse(line); if (m.id != null && waiters.has(m.id)) { waiters.get(m.id)(m); waiters.delete(m.id); } } catch (e) {}
  }
});
let rpcId = 100;
function rpc(method, params, waitMs = 8000) {
  const id = rpcId++;
  srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  return new Promise((res, rej) => { waiters.set(id, res); setTimeout(() => rej(new Error('rpc timeout ' + method)), waitMs); });
}
const callTool = (name, args, waitMs) => rpc('tools/call', { name, arguments: args }, waitMs);

// --- fake extension ---
const received = [];
let replyError = null;            // set to make the fake extension fail the next command
let holdNext = null;              // set to a fn(msg) to answer the next command later
async function connectFakeExtension() {
  for (let attempt = 0; attempt < 75; attempt++) {
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
      await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
      ws.send(JSON.stringify({ role: 'extension', token: TOKEN, sessionId: 'wire-test', meta: { userAgent: 'harness' } }));
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw);
        if (!msg.id || !msg.action) return;
        received.push(msg);
        if (holdNext) { const h = holdNext; holdNext = null; h(msg, ws); return; }
        if (replyError) { const e = replyError; replyError = null; ws.send(JSON.stringify({ id: msg.id, error: e })); }
        else ws.send(JSON.stringify({ id: msg.id, result: { ok: true } }));
      });
      return ws;
    } catch (e) { await sleep(200); }
  }
  throw new Error('fake extension could not connect');
}

const lastOf = (action) => [...received].reverse().find((m) => m.action === action);
const textOf = (r) => (r && r.result && r.result.content && r.result.content[0] && r.result.content[0].text) || '';

try {
  const ws = await connectFakeExtension();
  await sleep(150);
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'wire-test', version: '1' } });
  check('initialize', init.result && init.result.serverInfo, init.result && init.result.serverInfo);
  check('initialize sends the shared rules once as server instructions', /working tab/.test(init.result?.instructions || '') && /text=Label/.test(init.result?.instructions || ''), init.result?.instructions);
  srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  // Schema
  const list = await rpc('tools/list', {});
  const tools = Object.fromEntries((list.result.tools || []).map((t) => [t.name, t]));
  const props = (n) => Object.keys((tools[n] && tools[n].inputSchema && tools[n].inputSchema.properties) || {});
  check('schema mouse_action has trusted/focusTab/stepDelayMs', ['trusted', 'focusTab', 'stepDelayMs'].every((k) => props('mouse_action').includes(k)), props('mouse_action'));
  check('schema click_element has trusted/focusTab', ['trusted', 'focusTab'].every((k) => props('click_element').includes(k)), props('click_element'));
  check('schema press_key has metaKey/trusted/focusTab', ['metaKey', 'trusted', 'focusTab'].every((k) => props('press_key').includes(k)), props('press_key'));
  check('schema type_text has trusted/append/focusTab', ['trusted', 'append', 'focusTab'].every((k) => props('type_text').includes(k)), props('type_text'));
  check('schema open_tab has background', props('open_tab').includes('background'), props('open_tab'));

  // THE transport bug: the sub-action must survive the trip
  await callTool('mouse_action', { action: 'click', x: 10, y: 20, trusted: true, focusTab: true });
  let m = lastOf('MOUSE_ACTION');
  check('mouse_action: command name kept', m && m.action === 'MOUSE_ACTION', m);
  check('mouse_action: sub-action delivered as subAction=click', m && m.subAction === 'click', m && m.subAction);
  check('mouse_action: x/trusted/focusTab passed', m && m.x === 10 && m.trusted === true && m.focusTab === true, m);

  await callTool('mouse_action', { action: 'dblclick', x: 1, y: 2 });
  check('mouse_action: dblclick delivered', lastOf('MOUSE_ACTION').subAction === 'dblclick', lastOf('MOUSE_ACTION').subAction);

  await callTool('trace_action_network', { selector: '#q', action: 'type', text: 'hi' });
  m = lastOf('TRACE_ACTION');
  check('trace_action_network: subAction=type delivered', m && m.subAction === 'type' && m.text === 'hi', m);

  await callTool('press_key', { key: 'r', metaKey: true, trusted: false, focusTab: true });
  m = lastOf('PRESS_KEY');
  check('press_key: key/metaKey/trusted/focusTab passed', m && m.key === 'r' && m.metaKey === true && m.trusted === false && m.focusTab === true, m);

  await callTool('type_text', { selector: '#x', text: 'hey', trusted: true, append: true, focusTab: true });
  m = lastOf('TYPE_TEXT');
  check('type_text: trusted/append/focusTab passed', m && m.trusted === true && m.append === true && m.focusTab === true, m);

  await callTool('click_element', { selector: '#b', trusted: false });
  m = lastOf('CLICK_ELEMENT');
  check('click_element: trusted=false passed', m && m.trusted === false, m);

  await callTool('open_tab', { url: 'https://example.com', background: true });
  m = lastOf('OPEN_TAB');
  check('open_tab: background passed', m && m.background === true, m);

  // A command with no `action` arg must not grow a subAction key
  await callTool('get_tab_info', {});
  m = lastOf('GET_TAB_INFO');
  check('no stray subAction on commands without one', m && !('subAction' in m), m);

  // --- power-up tools -------------------------------------------------------
  check('schema has click_text / press_keys / touch_action / drop_files', ['click_text', 'press_keys', 'touch_action', 'drop_files'].every((n) => tools[n]), Object.keys(tools).filter((n) => /text|keys|touch|drop/.test(n)));
  const maEnum = (tools.mouse_action.inputSchema.properties.action || {}).enum || [];
  check('mouse_action enum has tripleclick/hover/longpress/path', ['tripleclick', 'hover', 'longpress', 'path'].every((a) => maEnum.includes(a)), maEnum);
  check('mouse_action has points/holdMs/dwellMs/autoScroll/modifiers', ['points', 'holdMs', 'dwellMs', 'autoScroll', 'shiftKey', 'ctrlKey', 'altKey', 'metaKey'].every((k) => props('mouse_action').includes(k)), props('mouse_action'));
  check('type_text has keystrokes/delayMs', ['keystrokes', 'delayMs'].every((k) => props('type_text').includes(k)), props('type_text'));
  check('click_element has clicks/button/modifiers', ['clicks', 'button', 'shiftKey', 'ctrlKey'].every((k) => props('click_element').includes(k)), props('click_element'));

  await callTool('click_text', { text: 'Sign in' });
  check('click_text -> CLICK_ELEMENT selector text=Sign in', lastOf('CLICK_ELEMENT').selector === 'text=Sign in', lastOf('CLICK_ELEMENT').selector);
  await callTool('click_text', { text: 'Save', contains: true, nth: 1, within: 'iframe#ed', ctrlKey: true, clicks: 2 });
  m = lastOf('CLICK_ELEMENT');
  check('click_text contains/nth/within/modifiers/clicks', m.selector === 'iframe#ed >>> text*=Save >> nth=1' && m.ctrlKey === true && m.clicks === 2, m);

  await callTool('press_keys', { keys: ['Ctrl+A', 'Delete'], delayMs: 10 });
  m = lastOf('PRESS_KEYS');
  check('press_keys passes keys array + delayMs', Array.isArray(m.keys) && m.keys.join('|') === 'Ctrl+A|Delete' && m.delayMs === 10, m);

  await callTool('mouse_action', { action: 'path', points: [[1, 2], [3, 4], [5, 6]], smooth: false, shiftKey: true });
  m = lastOf('MOUSE_ACTION');
  check('mouse_action path: subAction/points/smooth/shiftKey', m.subAction === 'path' && m.points.length === 3 && m.smooth === false && m.shiftKey === true, m);
  await callTool('mouse_action', { action: 'longpress', x: 5, y: 5, holdMs: 900 });
  check('mouse_action longpress holdMs', lastOf('MOUSE_ACTION').subAction === 'longpress' && lastOf('MOUSE_ACTION').holdMs === 900, lastOf('MOUSE_ACTION'));

  await callTool('type_text', { selector: '#c', text: 'abc', keystrokes: true, delayMs: 5 });
  m = lastOf('TYPE_TEXT');
  check('type_text keystrokes/delayMs passed', m.keystrokes === true && m.delayMs === 5, m);

  await callTool('touch_action', { action: 'pinch', x: 100, y: 120, scale: 0.5 });
  m = lastOf('TOUCH_ACTION');
  check('touch_action pinch: subAction/scale', m.subAction === 'pinch' && m.scale === 0.5 && m.x === 100, m);

  const tmp = path.join(os.tmpdir(), `xdp-drop-${Date.now()}.txt`);
  fs.writeFileSync(tmp, 'hello drop');
  await callTool('drop_files', { filePaths: [tmp], selector: '#zone' });
  m = lastOf('DROP_FILES');
  const f0 = m && m.files && m.files[0];
  check('drop_files reads file -> name/mime/base64', f0 && f0.name === path.basename(tmp) && f0.mimeType === 'text/plain' && Buffer.from(f0.base64, 'base64').toString() === 'hello drop' && m.selector === '#zone', f0 && { name: f0.name, mimeType: f0.mimeType });
  fs.unlinkSync(tmp);
  const before = received.length;
  const missing = await callTool('drop_files', { filePaths: ['C:/definitely/not/here.png'] });
  check('drop_files missing file errors before reaching the extension', received.length === before && /File not found/.test(textOf(missing)), textOf(missing).slice(0, 120));

  // Structured error mapping for the new hidden-tab failure
  replyError = 'Tab is hidden: Chrome only delivers real drag input to a visible tab. Bring the tab to front or pass focusTab:true.';
  const errRes = await callTool('mouse_action', { action: 'drag', x: 1, y: 1, endX: 5, endY: 5 });
  const t = textOf(errRes);
  check('hidden-tab error maps to TAB_HIDDEN', /"code":\s*"TAB_HIDDEN"/.test(t), t.slice(0, 160));

  // --- bridge security ------------------------------------------------------
  check('bridge listens on loopback only', /listening on 127\.0\.0\.1:/.test(stderr), stderr.split('\n').find((l) => /listening/.test(l)));

  // 1. A web page (any http/https Origin) is refused at the handshake.
  const webRefused = await new Promise((res) => {
    const w = new WebSocket(`ws://127.0.0.1:${PORT}`, { headers: { Origin: 'https://evil.example' } });
    w.once('open', () => { w.close(); res(false); });
    w.once('unexpected-response', (_req, r) => res(r.statusCode));
    w.once('error', () => res(true));
  });
  check('web-page Origin is refused at handshake', webRefused === 401 || webRefused === true, webRefused);

  // A chrome-extension:// Origin is accepted without a token.
  const extOk = await new Promise((res) => {
    const w = new WebSocket(`ws://127.0.0.1:${PORT}`, { headers: { Origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' } });
    w.once('open', () => { w.close(); res(true); });
    w.once('error', () => res(false));
  });
  check('chrome-extension Origin is accepted', extOk, extOk);

  const openClient = async (url = `ws://127.0.0.1:${PORT}`) => {
    const w = new WebSocket(url);
    await new Promise((res, rej) => { w.once('open', res); w.once('error', rej); });
    return w;
  };
  const nextMsg = (w, ms = 3000) => new Promise((res) => {
    const t = setTimeout(() => res(null), ms);
    w.once('message', (raw) => { clearTimeout(t); res(JSON.parse(raw)); });
  });

  // 2. A local client without the token cannot relay commands.
  let before2 = received.length;
  const anon = await openClient();
  anon.send(JSON.stringify({ id: 9001, action: 'EXECUTE_SCRIPT', script: 'document.cookie' }));
  const anonReply = await nextMsg(anon);
  check('tokenless command is refused', anonReply && /UNAUTHORIZED/.test(anonReply.error || ''), anonReply);
  await sleep(100);
  check('tokenless command never reaches the browser', received.length === before2, received.length - before2);

  // 3. A tokenless client cannot register as a browser.
  const closeCode = await new Promise((res) => {
    anon.once('close', (code) => res(code));
    anon.send(JSON.stringify({ role: 'extension', sessionId: 'evil' }));
    setTimeout(() => res('still-open'), 2000);
  });
  check('tokenless browser registration is closed (4401)', closeCode === 4401, closeCode);

  // 4. With the token (URL query) a client can relay commands.
  before2 = received.length;
  const authed = await openClient(`ws://127.0.0.1:${PORT}/?token=${encodeURIComponent(TOKEN)}`);
  authed.send(JSON.stringify({ id: 9002, action: 'GET_TAB_INFO' }));
  const authedReply = await nextMsg(authed);
  check('token-holding client can relay commands', authedReply && authedReply.id === 9002 && authedReply.result && authedReply.result.ok === true, authedReply);

  // A wrong token is rejected by the AUTH handshake.
  const badAuth = await openClient();
  badAuth.send(JSON.stringify({ type: 'AUTH', token: 'nope' }));
  const badAuthReply = await nextMsg(badAuth);
  check('wrong token fails AUTH', badAuthReply && badAuthReply.type === 'AUTH_RESULT' && badAuthReply.ok === false, badAuthReply);

  // 5. Only the browser a request went to may answer it; a forged reply is ignored.
  const forged = await new Promise((resolve) => {
    holdNext = (msg, extWs) => {
      authed.send(JSON.stringify({ id: msg.id, result: { forged: true } }));
      setTimeout(() => extWs.send(JSON.stringify({ id: msg.id, result: { genuine: true } })), 300);
    };
    callTool('get_tab_info', {}).then((r) => resolve(textOf(r)));
  });
  check('forged reply from another socket is ignored', /genuine/.test(forged) && !/forged/.test(forged), forged.slice(0, 120));

  // 6. The browser socket itself cannot issue commands.
  ws.send(JSON.stringify({ id: 9003, action: 'GET_TAB_INFO' }));
  await sleep(150);
  check('browser socket cannot relay commands', !received.some((x) => x.id === 9003), received.filter((x) => x.id === 9003));

  // 7. A chrome-extension:// Origin may register as a browser, but never relay commands
  //    (another installed extension must not be able to drive the browser).
  before2 = received.length;
  const extClient = new WebSocket(`ws://127.0.0.1:${PORT}`, { headers: { Origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' } });
  await new Promise((res, rej) => { extClient.once('open', res); extClient.once('error', rej); });
  extClient.send(JSON.stringify({ id: 9004, action: 'EXECUTE_SCRIPT', script: 'document.cookie' }));
  const extReply = await nextMsg(extClient);
  check('extension Origin without token cannot relay commands', extReply && /UNAUTHORIZED/.test(extReply.error || '') && extReply.errorCode === 'UNAUTHORIZED', extReply);
  await sleep(100);
  check('...and the command never reaches the browser', received.length === before2, received.length - before2);
  extClient.close();

  // 8. AUTH_RESULT reports protocol + version; relays strip the token and keep subAction.
  const auth2 = await openClient();
  auth2.send(JSON.stringify({ type: 'AUTH', token: TOKEN, clientName: 'wire' }));
  const auth2Reply = await nextMsg(auth2);
  check('AUTH_RESULT has protocol 2 and serverVersion', auth2Reply && auth2Reply.ok === true && auth2Reply.protocol === 2 && typeof auth2Reply.serverVersion === 'string', auth2Reply);
  auth2.send(JSON.stringify({ id: 9005, action: 'MOUSE_ACTION', subAction: 'dblclick', x: 1, token: TOKEN }));
  await nextMsg(auth2);
  const relayed = lastOf('MOUSE_ACTION');
  check('relay keeps the client subAction', relayed && relayed.subAction === 'dblclick', relayed);
  check('relay never forwards the pairing token', relayed && !('token' in relayed), relayed && Object.keys(relayed));
  replyError = 'Tab with id 5 not found';
  auth2.send(JSON.stringify({ id: 9006, action: 'GET_TAB_INFO', tabId: 5 }));
  const codedErr = await nextMsg(auth2);
  check('relay errors carry [CODE] and errorCode', codedErr && /^\[TAB_NOT_FOUND\]/.test(codedErr.error || '') && codedErr.errorCode === 'TAB_NOT_FOUND', codedErr);
  auth2.close();

  // 9. browserId applies to one call only, and a missing browser is an error (no silent fallback).
  const missingBrowser = textOf(await callTool('get_tab_info', { browserId: 99 }));
  check('unknown browserId fails instead of using another browser', /Browser #99 is not connected/.test(missingBrowser), missingBrowser.slice(0, 160));
  const after = textOf(await callTool('get_tab_info', {}));
  check('default browser unaffected after a per-call browserId', /"ok":s*true/.test(after), after.slice(0, 120));

  // 10. Tab-scoped tools pass tabId through.
  const TAB_TOOLS = { get_network_logs: 'GET_NETWORK_LOGS', get_console_logs: 'GET_CONSOLE_LOGS', get_storage: 'GET_STORAGE', get_web_vitals: 'GET_WEB_VITALS', run_security_audit: 'RUN_SECURITY_AUDIT', run_accessibility_audit: 'RUN_ACCESSIBILITY_AUDIT', inject_css: 'INJECT_CSS', clear_network_mocks: 'CLEAR_NETWORK_MOCKS', toggle_layout_debug_mode: 'TOGGLE_LAYOUT_DEBUG', mock_network_response: 'MOCK_NETWORK_RESPONSE', set_viewport_size: 'SET_VIEWPORT_SIZE' };
  const dropped = [];
  for (const [tool, action] of Object.entries(TAB_TOOLS)) {
    await callTool(tool, { tabId: 7, cssString: 'a{}', urlPattern: '/x', responseBody: '{}', width: 800, height: 600 });
    const m = lastOf(action);
    if (!m || m.tabId !== 7) dropped.push(tool);
  }
  check('tab-scoped tools pass tabId through', dropped.length === 0, dropped);

  // 11. resume_automation reaches the extension.
  await callTool('resume_automation', {});
  check('resume_automation -> RESUME_AUTOMATION', !!lastOf('RESUME_AUTOMATION'), received.length);

  // 12. Agent file paths: the bridge's own secrets are off limits.
  const secret = path.join(XDP_HOME, 'bridge-token');
  fs.writeFileSync(secret, 'not-a-real-token');
  before2 = received.length;
  const denied = textOf(await callTool('drop_files', { filePaths: [secret], selector: '#zone' }));
  check('drop_files cannot read the bridge token folder', /POLICY_DENIED/.test(denied) && received.length === before2, denied.slice(0, 160));
  const deniedW = textOf(await callTool('export_har', { outputPath: path.join(XDP_HOME, 'policy.json') }));
  check('export_har cannot write into the bridge folder', /POLICY_DENIED/.test(deniedW), deniedW.slice(0, 160));

  // 13. Client mode: a second server on the same port relays through the live bridge
  //     instead of killing it.
  const srv2 = spawn(process.execPath, [path.join(ROOT, 'mcp-server', 'index.js')], { cwd: ROOT, env: SERVER_ENV, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf2 = ''; let err2 = '';
  const waiters2 = new Map();
  srv2.stderr.on('data', (d) => { err2 += d; });
  srv2.stdout.on('data', (d) => {
    buf2 += d; let i;
    while ((i = buf2.indexOf('\n')) >= 0) {
      const line = buf2.slice(0, i).trim(); buf2 = buf2.slice(i + 1);
      try { const m = JSON.parse(line); if (m.id != null && waiters2.has(m.id)) { waiters2.get(m.id)(m); waiters2.delete(m.id); } } catch (e) {}
    }
  });
  const rpc2 = (method, params, id) => new Promise((res, rej) => { waiters2.set(id, res); srv2.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); setTimeout(() => rej(new Error('rpc2 timeout ' + method)), 8000); });
  for (let t = 0; t < 40 && !/client mode/.test(err2); t++) await sleep(100);
  check('second server enters client mode', /client mode/.test(err2), err2.slice(-300));
  await rpc2('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'wire2', version: '1' } }, 1);
  before2 = received.length;
  const viaClient = await rpc2('tools/call', { name: 'click_element', arguments: { selector: '#via-client' } }, 2);
  const cm = lastOf('CLICK_ELEMENT');
  check('client-mode calls keep their own mcp-<pid> agent key', /^mcp-\d+$/.test((lastOf('CLICK_ELEMENT') || {})._agent || '') && (lastOf('CLICK_ELEMENT') || {})._agent !== `mcp-${srv.pid}`, (lastOf('CLICK_ELEMENT') || {})._agent);
  check('client-mode tool call reaches the browser through the live bridge', received.length > before2 && cm && cm.selector === '#via-client' && /"ok":s*true/.test(textOf(viaClient)), textOf(viaClient).slice(0, 120));
  await rpc2('tools/call', { name: 'extract_structured_data', arguments: { type: 'jsonld' } }, 3);
  const rel = lastOf('EXTRACT_STRUCTURED_DATA');
  check('client mode: extract_structured_data type survives the relay (as dataType)', rel && rel.dataType === 'jsonld', rel);
  const stillUp = textOf(await callTool('get_tab_info', {}));
  check('original bridge still serves after a second server started', /"ok":s*true/.test(stillUp), stillUp.slice(0, 120));
  srv2.kill();

  // 13b. A client with a different policy file than the primary is refused (fail closed):
  //      the browser enforces the primary's policy, so its own rules would not apply.
  const otherPolicy = path.join(XDP_HOME, '..', 'other-policy.json');
  fs.writeFileSync(otherPolicy, JSON.stringify({ schemaVersion: 1, tools: { deny: ['execute_script'] } }));
  const srvP = spawn(process.execPath, [path.join(ROOT, 'mcp-server', 'index.js')], { cwd: ROOT, env: { ...SERVER_ENV, XTRADEVPILOT_POLICY_FILE: otherPolicy }, stdio: ['pipe', 'pipe', 'pipe'] });
  let bufP = ''; let errP = ''; const waitersP = new Map();
  srvP.stderr.on('data', (d) => { errP += d; });
  srvP.stdout.on('data', (d) => { bufP += d; let i; while ((i = bufP.indexOf('\n')) >= 0) { const line = bufP.slice(0, i).trim(); bufP = bufP.slice(i + 1); try { const m = JSON.parse(line); if (m.id != null && waitersP.has(m.id)) { waitersP.get(m.id)(m); waitersP.delete(m.id); } } catch (e) {} } });
  const rpcP = (method, params, id) => new Promise((res, rej) => { waitersP.set(id, res); srvP.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); setTimeout(() => rej(new Error('rpcP timeout ' + method)), 8000); });
  for (let t = 0; t < 40 && !/client mode/.test(errP); t++) await sleep(100);
  await rpcP('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'wire3', version: '1' } }, 1);
  await sleep(300);
  const mism = await rpcP('tools/call', { name: 'click_element', arguments: { selector: '#x' } }, 2);
  check('client with a different policy file -> POLICY_UNAVAILABLE (fail closed)', /POLICY_UNAVAILABLE/.test(textOf(mism)), textOf(mism).slice(0, 200));
  const diag = await rpcP('tools/call', { name: 'get_bridge_status', arguments: {} }, 3);
  check('policy mismatch still allows diagnostics (get_bridge_status)', !/POLICY_UNAVAILABLE/.test(textOf(diag)), textOf(diag).slice(0, 120));
  srvP.kill();

  // 14. An older bridge bound to 0.0.0.0 (2.7.1 did that) on the same port must be noticed.
  //     Windows lets a new 127.0.0.1 socket bind beside it, which silently split clients
  //     between two bridges. Here a plain server stands in for the old bridge: it never
  //     answers AUTH and is not an xtradevpilot process, so it must be left alone.
  const PORT3 = PORT + 2;
  const blocker = new WebSocket.Server({ port: PORT3, host: '0.0.0.0' });
  await new Promise((r) => blocker.once('listening', r));
  const srv3 = spawn(process.execPath, [path.join(ROOT, 'mcp-server', 'index.js')], { cwd: ROOT, env: { ...SERVER_ENV, XTRADEVPILOT_PORT: String(PORT3) }, stdio: ['pipe', 'pipe', 'pipe'] });
  let err3 = '';
  srv3.stderr.on('data', (d) => { err3 += d; });
  for (let t = 0; t < 60 && !/does not answer as a current bridge/.test(err3); t++) await sleep(100);
  check('bridge detects an older bridge on 0.0.0.0 before binding', /does not answer as a current bridge/.test(err3), err3.slice(-400));
  check('...and does not bind beside it', !/listening on 127\.0\.0\.1:/.test(err3), err3.slice(-400));
  check('...and leaves a non-xtradevpilot program running', !!blocker.address(), err3.slice(-200));
  srv3.kill();
  await new Promise((r) => blocker.close(r));

  // 15. Multi-agent mode: every command carries an agent key.
  const toolsNow = (await rpc('tools/list', {})).result.tools;
  check('every tool accepts agentId', toolsNow.every((t) => t.inputSchema && t.inputSchema.properties && t.inputSchema.properties.agentId), toolsNow.filter((t) => !t.inputSchema?.properties?.agentId).map((t) => t.name));
  check('claim_tab / release_tab / list_tab_leases exist', ['claim_tab', 'release_tab', 'list_tab_leases'].every((n) => toolsNow.some((t) => t.name === n)), '');
  check('close_tab exists with tabId/tabIds/force', ['tabId', 'tabIds', 'force'].every((k) => (toolsNow.find((t) => t.name === 'close_tab')?.inputSchema.properties || {})[k]), '');
  check('open_tab has newWindow', !!toolsNow.find((t) => t.name === 'open_tab').inputSchema.properties.newWindow, '');
  await callTool('click_element', { selector: '#plain' });
  const plain = lastOf('CLICK_ELEMENT');
  check('MCP call without agentId gets the server agent key', /^mcp-\d+$/.test(plain._agent || ''), plain._agent);
  await callTool('click_element', { selector: '#sub', agentId: 'research 1' });
  const sub = lastOf('CLICK_ELEMENT');
  check('agentId refines the key (sanitized)', sub._agent === `${plain._agent}:research_1`, sub._agent);
  check('agentId itself is not forwarded as a tool argument', !('agentId' in sub), Object.keys(sub));
  await callTool('open_tab', { url: 'https://example.com', newWindow: true, agentId: 'w' });
  check('open_tab passes newWindow', lastOf('OPEN_TAB').newWindow === true, lastOf('OPEN_TAB'));

  // QA sweep: arguments are checked against the schema before anything runs.
  const noUrl = textOf(await callTool('open_tab', {}));
  check('open_tab without url -> INVALID_ARGS', /INVALID_ARGS/.test(noUrl) && /needs .{0,4}url/.test(noUrl), noUrl.slice(0, 160));
  const badTab = textOf(await callTool('get_tab_info', { tabId: 'abc' }));
  check('tabId "abc" -> INVALID_ARGS', /INVALID_ARGS/.test(badTab), badTab.slice(0, 160));
  await callTool('get_tab_info', { tabId: '42' });
  check('numeric string tabId is converted', lastOf('GET_TAB_INFO').tabId === 42, lastOf('GET_TAB_INFO'));
  const badEnum = textOf(await callTool('scroll_page', { direction: 'sideways' }));
  check('enum value outside the list -> INVALID_ARGS', /INVALID_ARGS/.test(badEnum), badEnum.slice(0, 160));
  await callTool('open_tab', { url: '127.0.0.1:47140/app', background: true });
  check('a URL without a scheme gets http:// for local hosts', lastOf('OPEN_TAB').url === 'http://127.0.0.1:47140/app', lastOf('OPEN_TAB').url);
  for (const bad of ['not a url', 'ftp://x', 'javascript:alert(1)']) {
    const r = textOf(await callTool('navigate', { url: bad }));
    check(`navigate ${JSON.stringify(bad)} -> INVALID_URL`, /INVALID_URL/.test(r), r.slice(0, 160));
  }
  const emptyMock = textOf(await callTool('mock_network_response', { urlPattern: '', responseBody: '{}' }));
  check('mock_network_response with an empty pattern -> INVALID_ARGS', /INVALID_ARGS/.test(emptyMock), emptyMock.slice(0, 160));
  holdNext = (msg, sock) => sock.send(JSON.stringify({ id: msg.id, result: 'x'.repeat(300000) }));
  const bigScript = textOf(await callTool('execute_script', { script: '1' }));
  check('execute_script result over 200k chars is cut, with a note', bigScript.length < 210000 && /"truncated":\s*true/.test(bigScript) && /300000/.test(bigScript), bigScript.slice(-200));
  check('execute_script result is cut to the ~80k output cap', bigScript.length < 82000, bigScript.length);
  holdNext = (msg, sock) => sock.send(JSON.stringify({ id: msg.id, result: Array.from({ length: 3000 }, (_, i) => ({ type: 'log', text: 'entry-' + i + '-' + 'y'.repeat(60) })) }));
  const bigLogs = JSON.parse(textOf(await callTool('get_console_logs', {})));
  check('a long log list keeps the newest whole entries and says so', bigLogs.truncated && bigLogs.truncated.total === 3000 && bigLogs.items.at(-1).text.startsWith('entry-2999-') && bigLogs.items.length === bigLogs.truncated.shown && JSON.stringify(bigLogs).length < 82000, bigLogs.truncated);
  holdNext = (msg, sock) => sock.send(JSON.stringify({ id: msg.id, result: { url: 'https://x.test/', title: 'T', html: '<p>' + 'z'.repeat(200000) + '</p>' } }));
  const bigDom = JSON.parse(textOf(await callTool('get_clean_dom_snapshot', {})));
  check('a huge DOM keeps its other fields, cuts the html and hints rootSelector', bigDom.url === 'https://x.test/' && bigDom.truncated === true && bigDom.html.length < 80000 && /rootSelector/.test(bigDom.note), { keys: Object.keys(bigDom), note: bigDom.note });
  holdNext = (msg, sock) => sock.send(JSON.stringify({ id: msg.id, result: [{ url: 'https://x.test/a', body: 'q'.repeat(150000) }, { url: 'https://x.test/b', body: 'q'.repeat(150000) }] }));
  const oneHuge = textOf(await callTool('get_network_logs', {}));
  check('entries each over the cap are cut as text, not dropped to nothing', oneHuge.length < 82000 && /x\.test\/b/.test(oneHuge) && /truncated/.test(oneHuge), oneHuge.slice(0, 200));
  holdNext = (msg, sock) => sock.send(JSON.stringify({ id: msg.id, result: { ok: true, small: 'a'.repeat(100) } }));
  const small = JSON.parse(textOf(await callTool('get_clean_dom_snapshot', {})));
  check('a small result is returned unchanged', small.ok === true && !('truncated' in small), small);

  // "type" is dropped when a primary relays a client-mode command; dataType carries it.
  await callTool('extract_structured_data', { type: 'jsonld' });
  check('extract_structured_data sends dataType (survives client-mode relays)', lastOf('EXTRACT_STRUCTURED_DATA').dataType === 'jsonld', lastOf('EXTRACT_STRUCTURED_DATA'));

  // The extension opened the tab but answered too late: return that tab, not an error
  // (an agent that sees the error opens a duplicate).
  holdNext = (msg, sock) => {
    holdNext = (m2, s2) => s2.send(JSON.stringify({ id: m2.id, result: [
      { id: 7, url: 'https://slow.example/', working: false, mine: true },
      { id: 8, url: 'https://slow.example/', status: 'loading', working: true, mine: true, leasedBy: 'k' }
    ] }));
  };
  const slow = await callTool('open_tab', { url: 'https://slow.example', timeoutMs: 1 }, 15000);
  const slowText = textOf(slow);
  check('open_tab timeout: returns the tab that was opened instead of an error', /"tabId":\s*8/.test(slowText) && /do not open it again/.test(slowText) && !slow.result.isError, slowText);
  holdNext = (msg) => { holdNext = (m2, s2) => s2.send(JSON.stringify({ id: m2.id, result: [{ id: 9, url: 'https://other.example/', working: true, mine: true }] })); };
  const slow2 = await callTool('open_tab', { url: 'https://slow2.example', timeoutMs: 1 }, 15000);
  check('open_tab timeout: no matching tab -> the timeout error stays', /TIMEOUT|Timeout/.test(textOf(slow2)), textOf(slow2));
  await callTool('claim_tab', { tabId: 5, force: true, agentId: 'w' });
  check('claim_tab -> CLAIM_TAB with tabId/force/agent', lastOf('CLAIM_TAB').tabId === 5 && lastOf('CLAIM_TAB').force === true && /:w$/.test(lastOf('CLAIM_TAB')._agent), lastOf('CLAIM_TAB'));
  await callTool('release_tab', {});
  check('release_tab -> RELEASE_TAB', !!lastOf('RELEASE_TAB'), '');
  await callTool('list_tab_leases', {});
  check('list_tab_leases -> LIST_TAB_LEASES', !!lastOf('LIST_TAB_LEASES'), '');
  replyError = '[TAB_LEASED] Tab 5 is being driven by another agent (x).';
  const leased = textOf(await callTool('click_element', { selector: '#x' }));
  check('TAB_LEASED keeps its code and gets a hint', /"code":s*"TAB_LEASED"/.test(leased) && /open_tab/.test(leased), leased.slice(0, 200));

  // Raw WebSocket clients are keyed by clientName and cannot pose as another agent.
  const wsA = await openClient();
  wsA.send(JSON.stringify({ type: 'AUTH', token: TOKEN, clientName: 'xtraos' }));
  await nextMsg(wsA);
  wsA.send(JSON.stringify({ id: 9101, action: 'CLICK_ELEMENT', selector: '#ws', _agent: 'helper 2' }));
  await nextMsg(wsA);
  const wsMsg = lastOf('CLICK_ELEMENT');
  check('raw WS client agent key is namespaced by clientName', wsMsg._agent === 'ws:xtraos/helper_2', wsMsg._agent);
  wsA.send(JSON.stringify({ id: 9103, action: 'CLICK_ELEMENT', selector: '#ws3', clientName: 'someone-else' }));
  await nextMsg(wsA);
  check('a client cannot rename itself after AUTH', lastOf('CLICK_ELEMENT')._agent === 'ws:xtraos', lastOf('CLICK_ELEMENT')._agent);
  wsA.send(JSON.stringify({ id: 9102, action: 'CLICK_ELEMENT', selector: '#ws2' }));
  await nextMsg(wsA);
  check('raw WS client without its own agent gets ws:<clientName>', lastOf('CLICK_ELEMENT')._agent === 'ws:xtraos', lastOf('CLICK_ELEMENT')._agent);
  wsA.close();

  // 16. Editions. The licensed bridge reports enterprise; an unlicensed bridge runs
  //     the Community edition: no agent keys, Enterprise tools refuse with LICENSE_REQUIRED,
  //     plain multi-tab control still works.
  const lic = JSON.parse(textOf(await callTool('license_status', {})));
  check('licensed bridge reports enterprise + multiAgent', lic.edition === 'enterprise' && lic.multiAgent === true && lic.org === 'Wire Test', lic);

  const PORT4 = PORT + 3;
  const srv4 = spawn(process.execPath, [path.join(ROOT, 'mcp-server', 'index.js')], { cwd: ROOT, env: { ...BASE_ENV, XTRADEVPILOT_PORT: String(PORT4) }, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf4 = ''; let err4 = '';
  const waiters4 = new Map();
  srv4.stderr.on('data', (d) => { err4 += d; });
  srv4.stdout.on('data', (d) => {
    buf4 += d; let i;
    while ((i = buf4.indexOf('\n')) >= 0) {
      const line = buf4.slice(0, i).trim(); buf4 = buf4.slice(i + 1);
      try { const m = JSON.parse(line); if (m.id != null && waiters4.has(m.id)) { waiters4.get(m.id)(m); waiters4.delete(m.id); } } catch (e) {}
    }
  });
  const rpc4 = (method, params, id) => new Promise((res, rej) => { waiters4.set(id, res); srv4.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); setTimeout(() => rej(new Error('rpc4 timeout ' + method)), 8000); });
  for (let t = 0; t < 60 && !/listening on 127\.0\.0\.1:/.test(err4); t++) await sleep(100);
  const received4 = [];
  const ext4 = new WebSocket(`ws://127.0.0.1:${PORT4}`);
  await new Promise((res, rej) => { ext4.once('open', res); ext4.once('error', rej); });
  ext4.send(JSON.stringify({ role: 'extension', token: TOKEN, sessionId: 'wire-ce', extVersion: '1.0.0', meta: {} }));
  ext4.on('message', (raw) => { const m = JSON.parse(raw); if (m.id && m.action) { received4.push(m);
    if (m.action === 'GET_WEB_VITALS') return ext4.send(JSON.stringify({ id: m.id, error: 'Unknown action: GET_WEB_VITALS' }));
    if (m.action === 'GET_CONSOLE_LOGS') return ext4.send(JSON.stringify({ id: m.id, error: '[UNKNOWN_ACTION] refused by policy' }));
    ext4.send(JSON.stringify({ id: m.id, result: { ok: true } })); } });
  await sleep(150);
  await rpc4('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'wire-ce', version: '1' } }, 1);
  const ce = JSON.parse(textOf(await rpc4('tools/call', { name: 'license_status', arguments: {} }, 2)));
  check('unlicensed bridge is the community edition', ce.edition === 'community' && ce.multiAgent === false, ce);
  check('an older extension is named once on the next result', /extension 1\.0\.0, older than this bridge/.test(ce.versionWarning || ''), ce.versionWarning);
  const ce2 = JSON.parse(textOf(await rpc4('tools/call', { name: 'license_status', arguments: {} }, 21)));
  check('the version warning is not repeated', !ce2.versionWarning, ce2.versionWarning);
  const unk = JSON.parse(textOf(await rpc4('tools/call', { name: 'get_web_vitals', arguments: { tabId: 3 } }, 23)));
  check('an unknown command from an outdated extension says which side to update', unk.error?.code === 'OUTDATED_EXTENSION' && /1\.0\.0/.test(unk.error?.hint || ''), unk.error);
  const pol = JSON.parse(textOf(await rpc4('tools/call', { name: 'get_console_logs', arguments: { tabId: 3 } }, 24)));
  check('a policy [UNKNOWN_ACTION] refusal keeps its code despite the version mismatch', pol.error?.code === 'UNKNOWN_ACTION', pol.error);
  const st4 = JSON.parse(textOf(await rpc4('tools/call', { name: 'get_bridge_status', arguments: {} }, 22)));
  check('get_bridge_status lists the version warning', (st4.warnings || []).some((w) => /1\.0\.0/.test(w)) && st4.browsers.some((b) => b.versionWarning), st4.warnings);
  const ceTools = (await rpc4('tools/list', {}, 20)).result.tools;
  check('community: tools do not list agentId (it would be ignored)', ceTools.length > 50 && ceTools.every((t) => !t.inputSchema?.properties?.agentId), ceTools.filter((t) => t.inputSchema?.properties?.agentId).map((t) => t.name));
  await rpc4('tools/call', { name: 'click_element', arguments: { selector: '#ce', agentId: 'sub-1', tabId: 3 } }, 3);
  const ceMsg = received4.find((m) => m.action === 'CLICK_ELEMENT');
  check('community: no agent key is sent (one shared working tab, like 2.8)', ceMsg && !('_agent' in ceMsg) && ceMsg.tabId === 3, ceMsg);
  check('community: agentId use is logged once', /agentId ignored: multi-agent mode needs a Team or Enterprise license/.test(err4), err4.slice(-300));
  const ceClaim = textOf(await rpc4('tools/call', { name: 'claim_tab', arguments: { tabId: 3 } }, 4));
  check('community: claim_tab -> LICENSE_REQUIRED, never reaches the browser', /"code":s*"LICENSE_REQUIRED"/.test(ceClaim) && !received4.some((m) => m.action === 'CLAIM_TAB'), ceClaim.slice(0, 200));
  const ceLeases = textOf(await rpc4('tools/call', { name: 'list_tab_leases', arguments: {} }, 5));
  check('community: list_tab_leases -> LICENSE_REQUIRED', /LICENSE_REQUIRED/.test(ceLeases), ceLeases.slice(0, 160));
  await rpc4('tools/call', { name: 'open_tab', arguments: { url: 'https://example.com', newWindow: true } }, 6);
  check('community: multi-tab control still works (open_tab newWindow)', received4.some((m) => m.action === 'OPEN_TAB' && m.newWindow === true && !('_agent' in m)), received4.map((m) => m.action));
  ext4.close();
  srv4.kill();

  // ---- Phase 1 policy (design 14): a user policy file in XTRADEVPILOT_HOME is read live.
  const polFile = path.join(XDP_HOME, 'policy.json');
  const polRead = JSON.parse(textOf(await callTool('get_policy', {})));
  check('get_policy with no policy: only the built-in defaults', Array.isArray(polRead.layers) && polRead.layers.length === 0 && polRead.effective && polRead.effective.node.redaction.passwords === 'drop', polRead);
  fs.writeFileSync(polFile, JSON.stringify({ schemaVersion: 1, tools: { allowCategories: ['read', 'navigate'] }, files: { writeRoots: [path.join(os.tmpdir(), 'xdp-wire-out-only')] } }));
  let beforeP = received.length;
  const roClick = textOf(await callTool('click_element', { selector: '#x' }));
  check('read-only policy: click_element -> POLICY_DENIED, never reaches the browser', /"code":"POLICY_DENIED"/.test(roClick) && /tools\.allowCategories:input/.test(roClick) && !received.slice(beforeP).some((m) => m.action === 'CLICK_ELEMENT'), roClick.slice(0, 220));
  await callTool('get_dom_snapshot', {});
  check('read-only policy: get_dom_snapshot still reaches the browser', received.slice(beforeP).some((m) => m.action === 'GET_DOM'), received.slice(beforeP).map((m) => m.action));
  const shot = textOf(await callTool('capture_screenshot', { outputPath: path.join(os.tmpdir(), 'xdp-wire-not-allowed.png') }));
  check('write roots: a screenshot outside files.writeRoots -> POLICY_DENIED', /POLICY_DENIED/.test(shot) && /outside the allowed folders/.test(shot), shot.slice(0, 220));
  authed.send(JSON.stringify({ id: 9101, action: 'TYPE_TEXT', selector: '#q', text: 'x' }));
  const relayDenied = await nextMsg(authed);
  check('read-only policy: a relayed TYPE_TEXT -> POLICY_DENIED', relayDenied && relayDenied.errorCode === 'POLICY_DENIED', relayDenied);
  authed.send(JSON.stringify({ id: 9102, action: 'PAGE_STATE' }));
  const internal = await nextMsg(authed);
  check('with a policy, internal actions from clients -> UNKNOWN_ACTION', internal && internal.errorCode === 'UNKNOWN_ACTION', internal);
  authed.send(JSON.stringify({ id: 9103, action: 'GET_POLICY' }));
  const relayPol = await nextMsg(authed);
  check('GET_POLICY over WS is answered by the bridge with the user layer', relayPol && relayPol.result && relayPol.result.layers.some((l) => l.source === 'user'), relayPol);
  const status = JSON.parse(textOf(await callTool('get_bridge_status', {})));
  check('get_bridge_status reports version, browsers and the policy hash', status.serverVersion && Array.isArray(status.browsers) && /^[0-9a-f]{16}$/.test(status.policyHash), status);
  fs.writeFileSync(polFile, '{not json');
  const invalid = textOf(await callTool('get_tab_info', {}));
  const polWhileInvalid = JSON.parse(textOf(await callTool('get_policy', {})));
  check('an invalid policy file fails closed (POLICY_INVALID), meta tools still work', /"code":"POLICY_INVALID"/.test(invalid) && !/\[POLICY_INVALID\] \[POLICY_INVALID\]/.test(invalid) && !polWhileInvalid.error && polWhileInvalid.errors.length === 1, invalid.slice(0, 200));
  fs.rmSync(polFile);
  beforeP = received.length;
  await callTool('click_element', { selector: '#back' });
  check('removing the policy file restores normal behaviour at once', received.slice(beforeP).some((m) => m.action === 'CLICK_ELEMENT'), received.slice(beforeP).map((m) => m.action));
  authed.send(JSON.stringify({ id: 9104, action: 'PAGE_STATE' }));
  const internalNoPol = await nextMsg(authed);
  check('without a policy, internal actions relay as in 2.9 (XtraOS compatibility)', internalNoPol && internalNoPol.errorCode !== 'UNKNOWN_ACTION', internalNoPol);

  // ---- Phase 1 audit (design 6.3, 14.4): on by default, local, hash-chained.
  const { createAuditLog } = await import(pathToFileURL(path.join(ROOT, 'src', 'audit', 'index.js')).href);
  const auditDirPath = path.join(XDP_HOME, 'audit');
  await callTool('type_text', { selector: '#secret', text: 'hunter2-password' });
  await sleep(100);
  const reader = createAuditLog({ dir: auditDirPath, readOnly: true, chain: `bridge-p${PORT}` });
  const recent = reader.tail(400);
  const typed = recent.filter((r) => r.tool === 'type_text').pop();
  check('audit: an MCP tool call is recorded with the MCP client name', typed && typed.client && typed.client.via === 'mcp' && /wire/.test(typed.client.name), typed);
  check('audit: typed text is never stored, only its length and hash', typed && typed.args && typed.args.text && typed.args.text.len === 16 && !JSON.stringify(recent).includes('hunter2'), typed && typed.args);
  const deniedRec = recent.find((r) => r.tool === 'click_element' && r.decision === 'deny' && r.rule !== 'policy-mismatch');
  check('audit: a policy refusal is recorded as decision deny with its rule', deniedRec && /allowCategories/.test(deniedRec.rule || ''), deniedRec);
  const relayedRec = recent.find((r) => r.client && r.client.via === 'ws' && r.action === 'TYPE_TEXT');
  check('audit: relayed WS commands are recorded too', !!relayedRec, recent.slice(-5));
  // The extension's own chain arrives through AUDIT_SYNC and is stored byte for byte.
  const extLine = JSON.stringify({ v: 1, src: 'extension', installSessionId: 'wire-test', ts: new Date().toISOString(), seq: 1, prev: '0'.repeat(64), tool: 'get_dom_snapshot', outcome: 'ok' });
  const ackP = new Promise((res) => { const h = (raw) => { const m = JSON.parse(raw); if (m.type === 'AUDIT_ACK') { ws.off('message', h); res(m); } }; ws.on('message', h); setTimeout(() => res(null), 3000); });
  ws.send(JSON.stringify({ type: 'AUDIT_SYNC', lines: [extLine] }));
  const ack = await ackP;
  check('audit: AUDIT_SYNC is acknowledged with lastAckedSeq', ack && ack.lastAckedSeq === 1, ack);
  const extFiles = fs.readdirSync(auditDirPath).filter((n) => n.startsWith('extension-wire-test-'));
  check('audit: the extension line is written unchanged to its own file', extFiles.length === 1 && fs.readFileSync(path.join(auditDirPath, extFiles[0]), 'utf8').trim() === extLine, extFiles);
  // A client-mode server reports its Node-only work as AUDIT; server fields are overwritten.
  const cmSock = await openClient(`ws://127.0.0.1:${PORT}`);
  cmSock.send(JSON.stringify({ type: 'AUTH', token: TOKEN, clientName: 'xtradevpilot-mcp(client-mode)' }));
  await nextMsg(cmSock);
  cmSock.send(JSON.stringify({ type: 'AUDIT', event: { tool: 'reconstruct_source_tree', outcome: 'ok', seq: 1, host: 'spoofed' } }));
  await sleep(200);
  const fromCm = createAuditLog({ dir: auditDirPath, readOnly: true, chain: `bridge-p${PORT}` }).tail(5).find((r) => r.tool === 'reconstruct_source_tree');
  check('audit: AUDIT from a client-mode server is appended with relayedBy, server fields not spoofable', fromCm && fromCm.relayedBy === 'xtradevpilot-mcp(client-mode)' && fromCm.host !== 'spoofed' && fromCm.seq > 1, fromCm);
  cmSock.close();
  const cmSock2 = await openClient(`ws://127.0.0.1:${PORT}`);
  cmSock2.send(JSON.stringify({ type: 'AUTH', token: TOKEN, clientName: 'xtradevpilot-mcp(client-mode)' }));
  await nextMsg(cmSock2);
  cmSock2.send(JSON.stringify({ type: 'AUDIT', event: { event: 'audit_anchor', file: 'x', lastHash: 'f'.repeat(64) } }));
  const plainCli = await openClient(`ws://127.0.0.1:${PORT}`);
  plainCli.send(JSON.stringify({ type: 'AUTH', token: TOKEN, clientName: 'some-tool' }));
  await nextMsg(plainCli);
  plainCli.send(JSON.stringify({ type: 'AUDIT', event: { tool: 'forged_by_plain_client', outcome: 'ok' } }));
  await sleep(200);
  const afterForge = createAuditLog({ dir: auditDirPath, readOnly: true, chain: `bridge-p${PORT}` }).tail(20);
  check('audit: clients cannot write chain records or AUDIT events unless they are a client-mode server', !afterForge.some((r) => r.file === 'x' || r.tool === 'forged_by_plain_client'), afterForge.slice(-3));
  cmSock2.close(); plainCli.close();
  const verifiedTokenFree = !fs.readdirSync(auditDirPath).some((n) => fs.readFileSync(path.join(auditDirPath, n), 'utf8').includes(TOKEN));
  check('audit: the pairing token never appears in any audit file', verifiedTokenFree, '');
  const verified = createAuditLog({ dir: auditDirPath, readOnly: true, chain: `bridge-p${PORT}` }).verify();
  check('audit: every chain verifies', verified.ok, verified);
  const st = JSON.parse(textOf(await callTool('get_bridge_status', {})));
  check('get_bridge_status reports the audit file and last seq', st.audit && st.audit.enabled === true && st.audit.lastSeq > 0 && /bridge-(p\d+-)?\d{4}-\d{2}-\d{2}\.jsonl$/.test(st.audit.file || ''), st.audit);

  // ---- Phase 1 confirmations (6.2, 14.8 B4, 14.10 R2)
  fs.writeFileSync(polFile, JSON.stringify({ schemaVersion: 1, confirm: { categories: ['file_write'] } }));
  let beforeC = received.length;
  const noAnswer = textOf(await callTool('reconstruct_source_tree', { inputDir: os.tmpdir(), outputDir: path.join(os.tmpdir(), 'xdp-wire-recon') }));
  const askMsg = received.slice(beforeC).find((m) => m.action === 'CONFIRM_REQUEST');
  check('confirm: a Node-side writer asks the browser first (CONFIRM_REQUEST with the items)', askMsg && askMsg.items && askMsg.items[0].tool === 'reconstruct_source_tree' && askMsg.items[0].category === 'file_write', askMsg);
  check('confirm: no allow from the browser -> CONFIRMATION_DENIED', /"code":"CONFIRMATION_DENIED"/.test(noAnswer), noAnswer.slice(0, 200));
  holdNext = (msg, sock) => sock.send(JSON.stringify({ id: msg.id, result: { choice: 'once' } }));
  const allowed = textOf(await callTool('reconstruct_source_tree', { inputDir: path.join(os.tmpdir(), 'xdp-wire-no-such-dir'), outputDir: path.join(os.tmpdir(), 'xdp-wire-recon') }));
  check('confirm: after Allow the tool runs (here it then fails on the missing folder, not on policy)', !/CONFIRMATION_DENIED|POLICY_DENIED/.test(allowed), allowed.slice(0, 200));
  authed.send(JSON.stringify({ id: 9201, action: 'CONFIRM_REQUEST', items: [{ tool: 'x', category: 'script' }] }));
  const forgedAsk = await nextMsg(authed);
  check('confirm: a client cannot send CONFIRM_REQUEST', forgedAsk && forgedAsk.errorCode === 'UNKNOWN_ACTION', forgedAsk);
  beforeC = received.length;
  authed.send(JSON.stringify({ id: 9202, action: 'GET_TAB_INFO', _confirmedCategories: ['script', 'file_write'] }));
  await nextMsg(authed);
  const relayedTabInfo = received.slice(beforeC).find((m) => m.action === 'GET_TAB_INFO');
  check('confirm: a client cannot forge _confirmedCategories (stripped on relay)', relayedTabInfo && !('_confirmedCategories' in relayedTabInfo), relayedTabInfo);
  fs.rmSync(polFile);

  // ---- trust pack (design 2026-12-10-enterprise-trust-pack): PII filter and vault fill through the real bridge.
  const PAGE = 'mail a.person@example.org card 4111 1111 1111 1111 ok';
  const replyWith = (result) => { holdNext = (msg, sock) => sock.send(JSON.stringify({ id: msg.id, result })); };
  fs.writeFileSync(polFile, JSON.stringify({ schemaVersion: 1, pii: { mode: 'mask' } }));
  replyWith(PAGE);
  const masked = textOf(await callTool('get_dom_snapshot', {}));
  check('pii mask: emails and cards are masked in a result', /\[PII:email\]/.test(masked) && /\[PII:card\]/.test(masked) && !/a\.person@example\.org|4111 1111/.test(masked) && /ok/.test(masked), masked.slice(0, 200));
  replyError = 'lookup failed for a.person@example.org';
  const maskedErr = textOf(await callTool('get_dom_snapshot', {}));
  check('pii mask: error messages are masked too', /\[PII:email\]/.test(maskedErr) && !/a\.person@example\.org/.test(maskedErr), maskedErr.slice(0, 200));
  fs.writeFileSync(polFile, JSON.stringify({ schemaVersion: 1, pii: { mode: 'block' } }));
  replyWith(PAGE);
  const blocked = textOf(await callTool('get_dom_snapshot', {}));
  check('pii block: a result with personal data -> PII_BLOCKED, no data returned', /PII_BLOCKED/.test(blocked) && !/a\.person@example\.org/.test(blocked), blocked.slice(0, 200));
  fs.rmSync(polFile);
  replyWith(PAGE);
  check('no pii policy: results are unchanged', textOf(await callTool('get_dom_snapshot', {})).includes('a.person@example.org'));

  let beforeF = received.length;
  replyWith({ id: 7, url: 'https://app.example.com/login' });
  const noRule = textOf(await callTool('fill_credential', { selector: '#pw', ref: 'env://XDP_WIRE_SECRET' }));
  check('fill_credential with no credentials rule -> CREDENTIAL_DENIED, no FILL_SECRET sent', /CREDENTIAL_DENIED/.test(noRule) && !received.slice(beforeF).some((m) => m.action === 'FILL_SECRET'), noRule.slice(0, 200));
  fs.writeFileSync(polFile, JSON.stringify({ schemaVersion: 1, credentials: { allow: [{ ref: 'env://XDP_WIRE_SECRET', origins: ['https://app.example.com'] }] } }));
  beforeF = received.length;
  replyWith({ id: 7, url: 'https://evil.example.net/login' });
  const wrongSite = textOf(await callTool('fill_credential', { selector: '#pw', ref: 'env://XDP_WIRE_SECRET' }));
  check('fill_credential on a site the rule does not name -> CREDENTIAL_DENIED', /CREDENTIAL_DENIED/.test(wrongSite) && !received.slice(beforeF).some((m) => m.action === 'FILL_SECRET'), wrongSite.slice(0, 200));
  replyWith({ id: 7, url: 'https://app.example.com/login' });
  const filled = textOf(await callTool('fill_credential', { selector: '#pw', ref: 'env://XDP_WIRE_SECRET' }));
  const fillMsg = received.slice(beforeF).find((m) => m.action === 'FILL_SECRET');
  check('fill_credential on the allowed origin: FILL_SECRET carries the vault value to the browser, not to the agent', fillMsg && fillMsg.value === 'wire-s3cret-Value9' && fillMsg.tabId === 7 && !filled.includes('wire-s3cret-Value9'), { fillMsg: fillMsg && { ...fillMsg, value: fillMsg.value && fillMsg.value.length }, filled: filled.slice(0, 120) });
  replyWith('<input value="wire-s3cret-Value9"> url ?p=wire-s3cret-Value9');
  const echoed = textOf(await callTool('get_dom_snapshot', {}));
  check('after a fill, the secret is scrubbed from later results', !echoed.includes('wire-s3cret-Value9') && /\[SECRET\]/.test(echoed), echoed.slice(0, 160));
  fs.rmSync(polFile);
  await sleep(300);
  const auditText = fs.readdirSync(path.join(XDP_HOME, 'audit')).filter((f) => f.endsWith('.jsonl')).map((f) => fs.readFileSync(path.join(XDP_HOME, 'audit', f), 'utf8')).join('\n');
  check('the audit log never contains the secret, and records the fill', !auditText.includes('wire-s3cret-Value9') && /"tool":"fill_credential"/.test(auditText), auditText.length);

  authed.close(); badAuth.close();
  ws.close();
} catch (e) {
  check('harness ran without exceptions', false, String(e && e.stack || e));
} finally {
  srv.kill();
  try { fs.rmSync(XDP_HOME, { recursive: true, force: true }); } catch (e) {}
}

const pass = results.filter((r) => r.ok).length;
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : '  -> ' + JSON.stringify(r.detail)}`);
console.log(`\n${pass}/${results.length} passed`);
if (pass !== results.length) { console.log('--- server stderr ---\n' + stderr.slice(-1500)); process.exit(1); }
