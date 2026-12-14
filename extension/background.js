let socket = null;
let heartbeatInterval = null;
let networkLogsByTab = {};
let consoleLogsByTab = {};
let harDataByTab = {};
let harPendingRequests = {};

// The "sticky" tab xtradevpilot is actively working on. Commands that arrive
// without an explicit tabId target this tab instead of whatever tab the user
// happens to have in front, so switching tabs or windows by hand never hijacks
// or interrupts automation (and navigate() never loads a URL into the user's tab).
//
// Multi-agent mode: every command carries an agent key (`_agent`, set by the bridge:
// one per MCP server process, optionally per agentId, one per raw WebSocket client
// name). Each agent has its OWN sticky tab, and a tab an agent opened is LEASED to it:
// another agent that tries to click/type/navigate/script in it gets TAB_LEASED instead
// of silently taking it over. Reads (DOM, screenshots, logs) are never blocked.
// Commands without `_agent` (older bridges) share the legacy global sticky tab.
const stickyByAgent = new Map();   // agentKey ('' = legacy) -> tabId
const tabLeases = new Map();       // tabId -> { agent, at }
const agentOpenedTabs = new Set();   // tabs agents opened (open_tab, or a popup from one); saved with the agent state
const dialogPolicyByTab = new Map(); // tabId -> { accept, promptText } set by handle_dialogs; saved with the agent state
const agentWindows = new Set();   // windows opened by agents (open_tab newWindow); saved with the agent state
// Agent tabs opened with emulateVisible:true. Some sites only render when visible
// (e.g. Google Translate's output), so these tabs are told they are visible and get
// animation frames while hidden. Opt-in: it changes how a page behaves (it broke
// sending in Gemini), so it is off by default. The user's own tabs are never touched.
const visibleEmulationTabs = new Set();
const LEASE_IDLE_MS = 10 * 60 * 1000; // an untouched lease lapses after 10 minutes
const AGENT_STATE_KEY = 'xdp.agents';
const agentKey = (payload) => (payload && typeof payload._agent === 'string' ? payload._agent : '');

function getSticky(agent) { return stickyByAgent.has(agent) ? stickyByAgent.get(agent) : null; }

let agentStateTimer = null;
function writeAgentState() {
  try {
    chrome.storage.session.set({ [AGENT_STATE_KEY]: {
      sticky: Object.fromEntries(stickyByAgent),
      leases: Object.fromEntries([...tabLeases].map(([k, v]) => [String(k), v])),
      windows: [...agentWindows],
      agentTabs: [...agentOpenedTabs],
      dialogPolicies: Object.fromEntries([...dialogPolicyByTab].map(([k, v]) => [String(k), v]))
    } });
  } catch (e) {}
}
// Lease changes are written at once (the worker can be suspended any moment);
// working-tab changes are debounced.
function saveAgentState(now = false) {
  clearTimeout(agentStateTimer);
  if (now) { agentStateTimer = null; writeAgentState(); return; }
  agentStateTimer = setTimeout(writeAgentState, 200);
}

const agentStateReady = new Promise((resolve) => {
  try {
    chrome.storage.session.get([AGENT_STATE_KEY], (r) => {
      const st = r && r[AGENT_STATE_KEY];
      if (st) {
        for (const [k, v] of Object.entries(st.sticky || {})) if (!stickyByAgent.has(k)) stickyByAgent.set(k, v);
        for (const [k, v] of Object.entries(st.leases || {})) if (!tabLeases.has(Number(k))) tabLeases.set(Number(k), v);
        for (const w of st.windows || []) agentWindows.add(Number(w));
        for (const t of st.agentTabs || []) agentOpenedTabs.add(Number(t));
        for (const [k, v] of Object.entries(st.dialogPolicies || {})) if (!dialogPolicyByTab.has(Number(k))) dialogPolicyByTab.set(Number(k), v);
      }
      resolve();
    });
  } catch (e) { resolve(); }
});

function activeLease(tabId) {
  const l = tabLeases.get(tabId);
  if (!l) return null;
  if (Date.now() - l.at > LEASE_IDLE_MS) { tabLeases.delete(tabId); saveAgentState(); return null; }
  return l;
}

function leaseTab(tabId, agent) {
  if (!agent || tabId == null) return;
  tabLeases.set(tabId, { agent, at: Date.now() });
  saveAgentState(true);
}

// Never blocked by a lease: they only look.
// Commands that set the working tab themselves even though they count as read-only for leases.
const TAB_STICKY_ACTIONS = new Set(['OPEN_TAB', 'CLAIM_TAB', 'RELEASE_TAB', 'CLOSE_TAB']);
// Takes the bridge's masked value only where it replaced a secret ("[SECRET]").
function maskMergeArgs(own, masked) {
  if (!masked || typeof masked !== 'object' || !own || typeof own !== 'object') return own;
  const out = Array.isArray(own) ? [] : {};
  for (const [k, v] of Object.entries(own)) {
    if (k === '_auditArgs') continue;
    const m = masked[k];
    out[k] = typeof m === 'string' && m.includes('[SECRET]') ? m : (v && typeof v === 'object' ? maskMergeArgs(v, m) : v);
  }
  return out;
}

// Runs on every bridge command before it is handled.
function prepareCommand(action, payload, t0) {
  // Reading a tab by id (a snapshot, a screenshot, tab info) must not make it the
  // agent's working tab: only commands that act on a tab move it.
  if (payload.tabId != null && LEASE_READ_ONLY.has(action) && !TAB_STICKY_ACTIONS.has(action)) payload._noSticky = true;
  payload._t0 = t0;
  return payload;
}
const LEASE_READ_ONLY = new Set([
  'GET_TAB_INFO', 'LIST_TABS', 'GET_DOM', 'GET_CLEAN_DOM', 'GET_AX_TREE', 'CAPTURE_SCREENSHOT',
  'GET_CANVAS_SNAPSHOT', 'GET_NETWORK_LOGS', 'GET_CONSOLE_LOGS', 'GET_WEB_VITALS', 'EXPORT_HAR',
  'EXTRACT_STRUCTURED_DATA', 'EXTRACT_JOB_DETAILS', 'ASSERT_ELEMENT_STATE', 'WAIT_FOR_ELEMENT',
  'RUN_SECURITY_AUDIT', 'RUN_ACCESSIBILITY_AUDIT', 'DOWNLOAD_PAGE_HTML', 'PAGE_STATE', 'GET_AX_TREE',
  'LIST_TAB_LEASES', 'GET_AUTOMATION_STATE', 'STOP_AUTOMATION', 'RESUME_AUTOMATION', 'OPEN_TAB',
  'CLAIM_TAB', 'RELEASE_TAB',
  'CLOSE_TAB', // checks each tab's lease itself
  'CONFIRM_REQUEST',
  // Not tab-scoped: cookies belong to the browser profile, the extension to Chrome.
  'MANAGE_COOKIES', 'RELOAD_EXTENSION'
]);

// Actions that must not have a default tab pinned (they treat tabId differently).
const TAB_PIN_EXEMPT = new Set(['SET_VIEWPORT_SIZE', 'CLOSE_TAB', 'CONFIRM_REQUEST']);

// ---- Dialogs and popups
// alert/confirm/prompt, blocked popups and popups that opened a tab are kept per tab and
// handed to the agent with its next result on that tab, so a click that "succeeded" but
// raised a dialog or was blocked no longer looks like nothing happened.
// The connected bridge's version (from HELLO_ACK), shown by the popup next to ours.
let bridgeVersion = null;
const pageEventsByTab = new Map();   // tabId -> [event]
const PAGE_EVENTS_MAX = 20;
const PAGE_EVENT_TTL_MS = 15000;     // older events are stale by the time an agent acts
const PAGE_EVENT_RATE = 5;           // page-reported events per tab per second, more are dropped
const pageEventRate = new Map();     // tabId -> { at, n }
function isAgentTab(tab) {
  return !!tab && (agentOpenedTabs.has(tab.id) || !!activeLease(tab.id) || agentWindows.has(tab.windowId));
}
// Agent tabs dismiss dialogs unless told otherwise; the user's own tabs show them.
function dialogPolicyFor(tab) {
  if (!tab) return null;
  if (dialogPolicyByTab.has(tab.id)) return dialogPolicyByTab.get(tab.id);
  return isAgentTab(tab) ? { accept: false } : null;
}
// The page reports dialogs and blocked popups (it can forge them, so every field is
// checked and the text is marked as the page's); popups that opened a tab come only from
// chrome.tabs.onCreated (source 'browser') and are the only events with a tabId.
function pushPageEvent(tabId, ev, source = 'page') {
  if (tabId == null || !ev || typeof ev !== 'object') return;
  const clip = (v) => (v == null ? v : String(v).slice(0, 300));
  const kind = source === 'browser' ? (ev.kind === 'popup' ? 'popup' : null) : (['dialog', 'popup_blocked'].includes(ev.kind) ? ev.kind : null);
  if (!kind) return;
  if (source === 'page') {
    const now = Date.now(), r = pageEventRate.get(tabId);
    if (r && now - r.at < 1000) { if (++r.n > PAGE_EVENT_RATE) return; } else pageEventRate.set(tabId, { at: now, n: 1 });
  }
  const HANDLED = ['auto', 'suppressed', 'answered by the user'];
  let clean;
  if (kind === 'dialog') {
    const result = ev.result === undefined ? undefined : (typeof ev.result === 'boolean' || ev.result === null ? ev.result : clip(ev.result));
    clean = { kind, type: ['alert', 'confirm', 'prompt'].includes(ev.type) ? ev.type : 'dialog', pageText: clip(ev.message), handled: HANDLED.includes(ev.handled) ? ev.handled : 'unknown', ...(result !== undefined ? { result } : {}) };
  } else if (kind === 'popup_blocked') {
    clean = { kind, url: clip(ev.url) };
  } else {
    clean = { kind, url: clip(ev.url), ...(Number.isInteger(ev.tabId) ? { tabId: ev.tabId } : {}) };
  }
  clean.at = Date.now();
  const list = pageEventsByTab.get(tabId) || [];
  list.push(clean);
  if (list.length > PAGE_EVENTS_MAX) list.splice(0, list.length - PAGE_EVENTS_MAX);
  pageEventsByTab.set(tabId, list);
}
// Commands after which the page may have raised a dialog or opened a popup.
const PAGE_EVENT_ACTIONS = new Set(['CLICK_ELEMENT', 'CLICK_TEXT', 'TYPE_TEXT', 'PRESS_KEY', 'PRESS_KEYS', 'MOUSE_ACTION',
  'TOUCH_ACTION', 'BATCH_EXECUTE', 'BATCH_FILL_FORM', 'SMART_SELECT_COMBOBOX', 'EXECUTE_SCRIPT', 'OPEN_TAB', 'NAVIGATE',
  'TRACE_ACTION', 'FILL_SECRET', 'SCROLL_PAGE', 'WAIT_FOR_ELEMENT']);
// No extra wait after these: nothing they do raises a dialog in the same instant.
const PAGE_EVENT_NO_WAIT = new Set(['OPEN_TAB', 'NAVIGATE', 'WAIT_FOR_ELEMENT', 'SCROLL_PAGE']);
const pageEventText = (e) => e.kind === 'dialog'
  ? `${e.type} (page text: "${e.pageText}") ${e.handled === 'auto' ? (e.type === 'alert' ? 'closed' : (e.result === null || e.result === false ? 'dismissed' : 'accepted')) : e.handled}`
  : e.kind === 'popup_blocked' ? `popup to ${e.url} blocked by Chrome (open it with open_tab)` : `popup opened as tab ${e.tabId} (${e.url})`;
// Adds the tab's pending page events to a result (and clears them).
async function withPageEvents(action, payload, result) {
  if (!PAGE_EVENT_ACTIONS.has(action)) return result;
  const tabId = payload.tabId != null ? Number(payload.tabId) : (result && typeof result === 'object' && result.tabId != null ? result.tabId : getSticky(agentKey(payload)));
  if (tabId == null) return result;
  // The page reports an event one message hop after the click that caused it.
  if (!pageEventsByTab.has(tabId) && !PAGE_EVENT_NO_WAIT.has(action)) await sleep(25);
  const all = pageEventsByTab.get(tabId);
  if (!all || !all.length) return result;
  pageEventsByTab.delete(tabId);
  const since = Math.min(payload._t0 || Date.now(), Date.now() - PAGE_EVENT_TTL_MS);
  const evs = all.filter((e) => e.at >= since).map(({ at, ...e }) => e);
  if (!evs.length) return result;
  if (result && typeof result === 'object' && !Array.isArray(result)) return { ...result, pageEvents: evs };
  if (typeof result === 'string') return result + ' [page: ' + evs.map(pageEventText).join('; ') + ']';
  return result;
}

// ---------------------------------------------------------------------------
// Do not disturb (default ON, popup toggle): automation never takes the user's focus
// or works in the tab the user is busy in.
//  * open_tab opens in the background and new windows open unfocused;
//  * focusTab:true is ignored (input falls back to synthetic events / TAB_HIDDEN);
//  * navigate without a target opens a new background tab instead of loading the URL
//    into the tab the user is looking at;
//  * a changing action on the active tab of the focused window fails with USER_ACTIVE
//    while the user has typed/clicked/scrolled there in the last 3 seconds;
//  * set_viewport_size only resizes windows that agents opened.
// ---------------------------------------------------------------------------
const DND_KEY = 'xdp.doNotDisturb';
const USER_ACTIVE_MS = 3000;
let doNotDisturb = true;
try {
  chrome.windows.onRemoved.addListener((id) => { if (agentWindows.delete(id)) saveAgentState(true); });
} catch (e) {}
const dndReady = new Promise((resolve) => {
  try {
    chrome.storage.local.get([DND_KEY], (r) => { if (r && typeof r[DND_KEY] === 'boolean') doNotDisturb = r[DND_KEY]; resolve(); });
  } catch (e) { resolve(); }
});
try {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[DND_KEY]) doNotDisturb = changes[DND_KEY].newValue !== false;
  });
} catch (e) {}

// Reads that are not in LEASE_READ_ONLY (leases treat them as tab-owned) but change
// nothing: they may still default to the active tab without a working tab.
const NO_TAB_READS = new Set(['GET_STORAGE', 'DOWNLOAD_SOURCES', 'GET_CANVAS_SNAPSHOT']);

// Not checked for USER_ACTIVE: they don't touch the page the user is working in.
const DND_EXEMPT = new Set(['OPEN_TAB', 'NAVIGATE', 'SET_VIEWPORT_SIZE', 'MANAGE_COOKIES', 'RELOAD_EXTENSION',
  'CLAIM_TAB', 'RELEASE_TAB', 'CLOSE_TAB', 'CONFIRM_REQUEST', 'LIST_TAB_LEASES', 'STOP_AUTOMATION', 'RESUME_AUTOMATION', 'GET_AUTOMATION_STATE', 'GET_DND']);

function getWindow(id) {
  return new Promise((r) => { try { chrome.windows.get(id, (w) => r(chrome.runtime.lastError ? null : w)); } catch (e) { r(null); } });
}

async function checkUserActive(action, payload) {
  if (!doNotDisturb || DND_EXEMPT.has(action) || isReadOnly(action, payload)) return;
  // An agent with no working tab (it never opened one, or it closed it) would fall back
  // to the user's active tab: with Do not disturb, refuse instead of acting there.
  if (payload.tabId == null && !NO_TAB_READS.has(action)) {
    const sticky = getSticky(agentKey(payload));
    if (sticky == null || !(await getTabById(sticky))) {
      throw new Error('[NO_WORKING_TAB] You have no working tab, and Do-not-disturb keeps automation out of the tab the user is using. Call open_tab first, or pass the tabId of a tab you opened.');
    }
  }
  let tab;
  try { tab = await resolveTargetTab(payload, { updateSticky: false }); } catch (e) { return; }
  if (!tab || !tab.active) return;
  const win = await getWindow(tab.windowId);
  if (!win || !win.focused || agentWindows.has(tab.windowId)) return;
  const st = await pageState(tab.id);
  if (st && st.userIdleMs != null && st.userIdleMs < USER_ACTIVE_MS) {
    throw new Error(`[USER_ACTIVE] The user is working in this tab right now (last input ${Math.round(st.userIdleMs / 100) / 10}s ago), so Do-not-disturb keeps automation out of it. Retry in a few seconds, or open your own tab with open_tab.`);
  }
}

function isReadOnly(action, payload) {
  if (action === 'EXPORT_HAR') return !payload.clearAfterExport; // clearing wipes the owner's capture
  if (action === 'NAVIGATE' && payload.newTab) return true;       // opens a new tab, changes none
  // With Do not disturb, navigate without a target and without a working tab opens a
  // new background tab: it changes no existing tab.
  if (action === 'NAVIGATE' && payload.tabId == null && doNotDisturb && getSticky(agentKey(payload)) == null) return true;
  return LEASE_READ_ONLY.has(action);
}

// Throws TAB_LEASED when `action` would change a tab another agent is driving.
// Returns the tab id it checked, so the caller can pin the command to that tab:
// resolving the default tab a second time later could pick a different tab.
async function checkLease(action, payload) {
  if (isReadOnly(action, payload)) return null;
  const agent = agentKey(payload);
  if (!agent) return null;
  let tabId = payload.tabId;
  if (tabId == null) {
    try { tabId = (await resolveTargetTab(payload, { updateSticky: false })).id; } catch (e) { return null; }
  }
  const lease = activeLease(tabId);
  if (lease) {
    if (lease.agent !== agent) {
      throw new Error(`[TAB_LEASED] Tab ${tabId} is being driven by another agent (${lease.agent}). Open your own tab with open_tab, or call claim_tab with force:true only if the user asked you to take it over.`);
    }
    const stale = Date.now() - lease.at > 60000;
    lease.at = Date.now();
    if (stale) saveAgentState(true); // keep the refresh across worker restarts
  }
  return tabId;
}

// Chrome refuses tab edits while the user is dragging a tab ("Tabs cannot be edited
// right now"). That is the user working, not an error: wait briefly and retry.
function withTabEditRetry(fn, attempts = 15) {
  return new Promise((resolve, reject) => {
    const tryOnce = (left) => fn((tab) => {
      const err = chrome.runtime.lastError;
      if (err && /cannot be edited right now|user may be dragging/i.test(err.message) && left > 0) {
        return setTimeout(() => tryOnce(left - 1), 200);
      }
      if (err) return reject(new Error(err.message));
      resolve(tab);
    });
    tryOnce(attempts);
  });
}
// With every Chrome window closed (Chrome still running in the background) tabs.create
// fails with "No current window": open a window for the agent instead (unfocused with
// Do not disturb). It counts as an agent window, not the user's.
const createTab = (opts) => withTabEditRetry((cb) => chrome.tabs.create(opts, cb)).catch((e) => {
  if (!/no current window/i.test(e.message)) throw e;
  return new Promise((resolve, reject) => {
    chrome.windows.create({ url: opts.url, focused: doNotDisturb ? false : opts.active !== false, type: 'normal' }, (win) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      const tab = win && win.tabs && win.tabs[0];
      if (!tab) return reject(new Error('Could not open a new window.'));
      agentWindows.add(win.id);
      saveAgentState(true);
      resolve({ ...tab, windowId: win.id });
    });
  });
});
const updateTab = (id, opts) => withTabEditRetry((cb) => chrome.tabs.update(id, opts, cb));

function getTabById(id) {
  return new Promise((resolve) => {
    try {
      chrome.tabs.get(id, (tab) => resolve(!chrome.runtime.lastError && tab ? tab : null));
    } catch (e) { resolve(null); }
  });
}

function queryActiveTab() {
  return new Promise((resolve) => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => resolve(tabs && tabs[0] ? tabs[0] : null));
  });
}

// Resolve the tab a command should act on: an explicit tabId always wins (and
// becomes the new sticky target); otherwise the current sticky tab is used if it
// still exists; otherwise we fall back to the active tab and remember it. Pure
// read-only callers pass { updateSticky:false } so meta queries (tab info, logs)
// never change which tab automation is working on.
async function resolveTargetTab(payload = {}, { updateSticky = true } = {}) {
  if (payload && payload._noSticky) updateSticky = false; // internal probes never move a working tab
  const agent = agentKey(payload);
  if (payload && payload.tabId != null) {
    const t = await getTabById(payload.tabId);
    if (!t) throw new Error(`Tab with ID ${payload.tabId} not found.`);
    // Another agent's leased tab never becomes your working tab, also for commands
    // without an agent key (the legacy key): reading it is fine, adopting it is not.
    const lease = activeLease(t.id);
    if (updateSticky && !(lease && lease.agent !== agent)) setStickyTab(t.id, agent);
    return t;
  }
  const sticky = getSticky(agent);
  if (sticky != null) {
    const t = await getTabById(sticky);
    if (t) return t;
    stickyByAgent.delete(agent); // sticky tab was closed; fall through to active
    saveAgentState();
  }
  const active = await queryActiveTab();
  if (!active) throw new Error('No active tab found.');
  // With Do not disturb, reading the user's active tab never makes it the agent's working
  // tab: otherwise the agent's next click or script would land in the user's tab.
  if (updateSticky && !doNotDisturb) setStickyTab(active.id, agent);
  return active;
}

const MAX_AGENTS = 200; // bound the map: agents come and go (ephemeral agentIds)
function setStickyTab(id, agent = '') {
  if (id == null) return;
  if (stickyByAgent.get(agent) === id) return;
  stickyByAgent.delete(agent);           // re-insert so Map order is least-recently-set first
  stickyByAgent.set(agent, id);
  while (stickyByAgent.size > MAX_AGENTS) stickyByAgent.delete(stickyByAgent.keys().next().value);
  saveAgentState();
}

// Runs in the page world of an agent tab, as early as possible on every load.
function emulateVisiblePage() {
  if (window.__xdpVisibleEmulation) return;
  window.__xdpVisibleEmulation = true;
  const nativeHidden = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden');
  const realHidden = () => { try { return nativeHidden.get.call(document); } catch (e) { return false; } };
  try {
    Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: () => 'visible' });
    Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: () => false });
    Object.defineProperty(Document.prototype, 'webkitVisibilityState', { configurable: true, get: () => 'visible' });
    // Hidden tabs never run requestAnimationFrame; fall back to a timer while hidden.
    const raf = window.requestAnimationFrame.bind(window);
    const caf = window.cancelAnimationFrame.bind(window);
    const timers = new Map();
    let seq = 0;
    window.requestAnimationFrame = (cb) => {
      if (!realHidden()) return raf(cb);
      const id = -(++seq);
      // ~10 fps is plenty for a page nobody is watching and keeps many background
      // agent tabs from loading the CPU (60 fps in 20 tabs starved Chrome in tests).
      timers.set(id, setTimeout(() => { timers.delete(id); cb(performance.now()); }, 100));
      return id;
    };
    window.cancelAnimationFrame = (id) => {
      if (id < 0 && timers.has(id)) { clearTimeout(timers.get(id)); timers.delete(id); } else caf(id);
    };
  } catch (e) {}
}

function applyVisibleEmulation(tabId) {
  if (!visibleEmulationTabs.has(tabId)) return;
  try {
    chrome.scripting.executeScript({ target: { tabId, allFrames: false }, world: 'MAIN', injectImmediately: true, func: emulateVisiblePage }, () => void chrome.runtime.lastError);
  } catch (e) {}
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading' && visibleEmulationTabs.has(tabId)) applyVisibleEmulation(tabId);
});

// Forget sticky tabs and leases of a closed tab, so agents cleanly fall back next time.
chrome.tabs.onRemoved.addListener((tabId) => {
  visibleEmulationTabs.delete(tabId);
  dbgForget(tabId);
  inputChains.delete(tabId);
  cursorAgentByTab.delete(tabId);
  // Wait for the saved state to load first, or a cold-starting worker would restore
  // the closed tab's lease right after we deleted it.
  agentStateReady.then(() => {
    let changed = tabLeases.delete(tabId);
    for (const [agent, id] of stickyByAgent) if (id === tabId) { stickyByAgent.delete(agent); changed = true; }
    if (changed) saveAgentState(true);
  });
});

// Stable per-install session id. The MV3 service worker restarts often; a fresh random
// id each time made the bridge treat every restart as a new browser.
const PROTOCOL_VERSION = 2;
let BROWSER_SESSION_ID = 'devpilot_session_' + Math.random().toString(36).slice(2, 10);
let sessionLoaded = false;
const sessionReady = new Promise((resolve) => {
  const finish = () => { sessionLoaded = true; resolve(); };
  try {
    chrome.storage.local.get(['xdp.installSessionId'], (r) => {
      const existing = r && r['xdp.installSessionId'];
      if (existing) {
        BROWSER_SESSION_ID = existing;
        finish();
      } else {
        chrome.storage.local.set({ 'xdp.installSessionId': BROWSER_SESSION_ID }, () => finish());
      }
    });
  } catch (e) { finish(); }
});

// ---------------------------------------------------------------------------
// Stop / resume. The authoritative flag lives here (not in each tab) and survives
// service-worker restarts via chrome.storage.session. While it is set, every command
// fails with AUTOMATION_STOPPED until the user (popup) or, when allowed, the agent
// (RESUME_AUTOMATION) resumes. A new command no longer silently re-arms automation.
// ---------------------------------------------------------------------------
const STOP_KEY = 'xdp.stop';
const AGENT_CAN_RESUME = true; // Community default; Phase 1 policy can turn it off
const STOP_EXEMPT = new Set(['STOP_AUTOMATION', 'RESUME_AUTOMATION', 'GET_AUTOMATION_STATE', 'LIST_TAB_LEASES', 'PAGE_STATE']);
let stopState = { stopped: false, reason: null, at: null };
const stopReady = new Promise((resolve) => {
  try {
    chrome.storage.session.get([STOP_KEY], (r) => {
      if (r && r[STOP_KEY]) stopState = r[STOP_KEY];
      automationStopped = !!stopState.stopped;
      resolve();
    });
  } catch (e) { resolve(); }
});

function broadcastToTabs(message) {
  chrome.tabs.query({}, (tabs) => {
    for (const t of tabs || []) {
      try { chrome.tabs.sendMessage(t.id, message, () => void chrome.runtime.lastError); } catch (e) {}
    }
  });
}

function setStopped(reason) {
  stopState = { stopped: true, reason: reason || 'user', at: Date.now() };
  try { chrome.storage.session.remove('xdp.grants'); } catch (e) {}
  if (typeof confirmOpen !== 'undefined' && confirmOpen) confirmOpen.resolve('deny');
  automationStopped = true; // aborts in-flight trusted gestures
  try { chrome.storage.session.set({ [STOP_KEY]: stopState }); } catch (e) {}
  broadcastToTabs({ action: 'STOP_AUTOMATION' });
  try { chrome.action.setBadgeText({ text: 'STOP' }); chrome.action.setBadgeBackgroundColor({ color: '#71717a' }); } catch (e) {}
}

function clearStopped() {
  stopState = { stopped: false, reason: null, at: null };
  automationStopped = false;
  try { chrome.storage.session.set({ [STOP_KEY]: stopState }); } catch (e) {}
  try { chrome.storage.session.remove('xdp.sessionStart'); } catch (e) {}
  try { chrome.storage.session.remove('xdp.grants'); } catch (e) {}
  broadcastToTabs({ action: 'RESUME_AUTOMATION' });
  try { chrome.action.setBadgeText({ text: '' }); } catch (e) {}
}

// ---------------------------------------------------------------------------
// Admin policy (Phase 1, design 14.3): Chrome managed policy (chrome.storage.managed) plus
// the machine/user layers the bridge sends. Every decision uses the real tab URL.
// ---------------------------------------------------------------------------
try { importScripts('policy-core.js', 'redact-core.js', 'pii-core.js'); } catch (e) { console.error('[DevPilot] policy core failed to load', e); }
const PolicyCore = self.XdpPolicyCore;
let managedPolicyDoc = null;
let managedState = { ok: true, layer: null, error: null };
let nodeLayerDocs = [];
let policyLayers = PolicyCore ? [PolicyCore.defaultLayer()] : [];
const SESSION_START_KEY = 'xdp.sessionStart';

function rebuildPolicyLayers() {
  if (!PolicyCore) return;
  const out = [PolicyCore.defaultLayer()];
  for (const d of nodeLayerDocs) {
    try { out.push(PolicyCore.compile(d.doc, d.source)); } catch (e) { console.error('[DevPilot] ignoring an invalid policy layer from the bridge', d.source, e.message); }
  }
  if (managedState.layer) out.push(managedState.layer);
  policyLayers = out;
}
function policyActive() { return policyLayers.length > 1; }
function applyNodeLayers(docs) { nodeLayerDocs = Array.isArray(docs) ? docs : []; rebuildPolicyLayers(); }

function loadManagedPolicy() {
  return new Promise((resolve) => {
    const done = (st, doc) => { managedState = st; managedPolicyDoc = doc; resolve(); };
    try {
      if (!PolicyCore) return done({ ok: true, layer: null, error: null }, null);
      if (!chrome.storage.managed) return done({ ok: true, layer: null, error: null }, null);
      chrome.storage.managed.get(null, (doc) => {
        if (chrome.runtime.lastError) return done({ ok: false, layer: null, error: chrome.runtime.lastError.message }, null);
        const d = doc && Object.keys(doc).length ? doc : null;
        try { done({ ok: true, layer: d ? PolicyCore.compile(d, 'managed:' + BROWSER_SESSION_ID) : null, error: null }, d); }
        catch (e) { done({ ok: false, layer: null, error: e.message }, d); }
      });
    } catch (e) { done({ ok: false, layer: null, error: e.message }, null); }
  }).then(rebuildPolicyLayers);
}
// Never stays rejected (14.8 B6): a failed read is a state, re-read on every change.
const policyReady = new Promise((resolve) => { setTimeout(() => sessionReady.then(loadManagedPolicy).then(resolve, resolve), 0); });
try {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'managed') return;
    loadManagedPolicy().then(() => {
      if (socket && socket.readyState === WebSocket.OPEN) {
        try { socket.send(JSON.stringify({ type: 'POLICY_MANAGED', managedPolicy: managedPolicyDoc || {} })); } catch (e) {}
      }
    });
  });
} catch (e) {}

function policyUrlAllowed(url, opts) {
  if (!PolicyCore || !policyActive()) return true;
  if (!url) return false; // unknown origin under a policy: fail closed (review #7)
  return PolicyCore.urlAllowed(policyLayers, url, opts);
}
const tabAllowed = (t) => policyUrlAllowed(t.url || t.pendingUrl || 'about:blank') && (!t.pendingUrl || policyUrlAllowed(t.pendingUrl));

// Actions checked against their target only, never the current tab's URL (14.10 R10).
const POLICY_URL_EXEMPT = new Set(['OPEN_TAB', 'NAVIGATE', 'LIST_TABS', 'CLOSE_TAB', 'MANAGE_COOKIES', 'SET_VIEWPORT_SIZE',
  'RELOAD_EXTENSION', 'GET_AUTOMATION_STATE', 'LIST_TAB_LEASES', 'RELEASE_TAB', 'LIST_BROWSERS', 'SWITCH_BROWSER']);

// Throws [POLICY_UNAVAILABLE] / [POLICY_DENIED] / [UNKNOWN_ACTION]; returns the decision.
async function enforcePolicy(action, payload) {
  if (!PolicyCore) {
    // The engine failed to load: fail closed if any policy may apply (review #10).
    if (nodeLayerDocs.length || chrome.storage.managed) {
      const managedRaw = await new Promise((r) => { try { chrome.storage.managed.get(null, (d) => r(chrome.runtime.lastError ? { error: true } : d || {})); } catch (e) { r({}); } });
      if (nodeLayerDocs.length || Object.keys(managedRaw || {}).length) throw new Error('[POLICY_UNAVAILABLE] The policy engine failed to load; reload the extension.');
    }
    return null;
  }
  const tool = PolicyCore.ACTION_TOOL[action];
  if (!managedState.ok && !(tool && PolicyCore.TOOL_CATEGORY[tool] === 'meta')) throw new Error(`[POLICY_UNAVAILABLE] Managed policy could not be read (${managedState.error}).`);
  if (tool === PolicyCore.INTERNAL) return null; // the bridge refuses these from clients
  const cat = tool ? PolicyCore.TOOL_CATEGORY[tool] : null;
  if (cat === 'meta') return null;
  if (!tool) {
    if (policyActive()) throw new Error(`[UNKNOWN_ACTION] Unknown action ${action}.`);
    return null;
  }
  if (action === 'FILL_SECRET') return enforceCredentialFill(payload);
  if (!policyActive()) {
    if (SCRIPT_LOCKED.has(action)) await enforceScriptLock(payload);
    return null;
  }
  if (SCRIPT_LOCKED.has(action)) await enforceScriptLock(payload);
  const urls = [];
  let cookieDomains;
  let tab = null;
  if (action === 'OPEN_TAB' || action === 'NAVIGATE') {
    if (payload.url) urls.push(String(payload.url));
  } else if (action === 'MANAGE_COOKIES') {
    if (payload.url) urls.push(String(payload.url));
    if (payload.domain) cookieDomains = [String(payload.domain)];
  } else if (!POLICY_URL_EXEMPT.has(action)) {
    try { tab = await resolveTargetTab(payload, { updateSticky: false }); } catch (e) {}
    if (tab) {
      urls.push(tab.url || tab.pendingUrl || 'about:blank');
      if (tab.pendingUrl && tab.pendingUrl !== tab.url) urls.push(tab.pendingUrl);
    }
  }
  const own = chrome.runtime.getURL('');
  if (urls.some((u) => String(u).startsWith(own))) throw new Error(`[POLICY_DENIED] extension pages are off limits to agents: ${tool}`);
  const d = PolicyCore.decide(policyLayers, { tool, args: payload, urls, cookieDomains });
  if (!d.allow) throw new Error(`[${d.code}] ${d.rule}: ${tool}`);
  // Pin the checked tab, so the command can't land on another tab after a wait (review #6).
  if (tab && payload.tabId == null && !TAB_PIN_EXEMPT.has(action)) payload.tabId = tab.id;
  if (action === 'CLOSE_TAB' && payload.force) { // closing someone else's tab needs input rights (14.8 M6)
    const f = PolicyCore.decide(policyLayers, { tool: 'click_element' });
    if (!f.allow) throw new Error(`[${f.code}] ${f.rule}: close_tab force`);
  }
  return d;
}

// ---------------------------------------------------------------------------
// Extension audit chain (6.3, A.7 #1, 14.10 R6): every command from the bridge is recorded
// here too, hash-chained, in a ring of 50 chunks x 100 lines in chrome.storage.local, and
// synced to the bridge (AUDIT_SYNC). This keeps a record even of commands sent by a
// modified or foreign bridge. Arguments are summarized; text, scripts and files never stored.
// ---------------------------------------------------------------------------
const AUDIT_SEQ_KEY = 'xdp.audit.seq', AUDIT_PREV_KEY = 'xdp.audit.prev', AUDIT_ACK_KEY = 'xdp.audit.lastAcked';
const AUDIT_CHUNK = 100, AUDIT_CHUNKS = 50;
const AUDIT_GENESIS = '0'.repeat(64);
let auditEnabledByBridge = true;
let auditState = null;            // { seq, prev, lastAcked }
let auditChain = Promise.resolve();
let auditSyncTimer = null;
let auditSyncInFlight = false;
const storageGet = (keys) => new Promise((r) => { try { chrome.storage.local.get(keys, (x) => r(x || {})); } catch (e) { r({}); } });
const storageSet = (obj) => new Promise((r) => { try { chrome.storage.local.set(obj, () => r()); } catch (e) { r(); } });

async function loadAuditState() {
  if (auditState) return auditState;
  const st = await storageGet([AUDIT_SEQ_KEY, AUDIT_PREV_KEY, AUDIT_ACK_KEY]);
  auditState = { seq: st[AUDIT_SEQ_KEY] || 0, prev: st[AUDIT_PREV_KEY] || AUDIT_GENESIS, lastAcked: st[AUDIT_ACK_KEY] || 0 };
  return auditState;
}
const chunkKey = (seq) => `xdp.audit.ring.${Math.floor((seq - 1) / AUDIT_CHUNK) % AUDIT_CHUNKS}`;

// Serialized through a promise chain, so concurrent completions never lose a record.
// Values this worker filled with fill_credential (memory only, never stored): scrubbed from its
// own audit records, like the bridge does for everything it returns or logs.
const filledValues = new Set();
function scrubFilledSecrets(v) {
  if (!filledValues.size) return v;
  if (typeof v === 'string') { let out = v; for (const sec of filledValues) out = out.split(sec).join('[SECRET]'); return out; }
  if (Array.isArray(v)) return v.map(scrubFilledSecrets);
  if (v && typeof v === 'object') { const o = {}; for (const [k, x] of Object.entries(v)) o[k] = scrubFilledSecrets(x); return o; }
  return v;
}

function recordExtensionAudit(fields) {
  if (!PolicyCore || !auditEnabledByBridge) return Promise.resolve();
  auditChain = auditChain.then(async () => {
    const st = await loadAuditState();
    const seq = st.seq + 1;
    let rec = { v: 1, src: 'extension', installSessionId: BROWSER_SESSION_ID, ts: new Date().toISOString(), seq, prev: st.prev, ...scrubFilledSecrets(fields) };
    rec = self.XdpRedactCore ? self.XdpRedactCore.capEvent(rec, 2048) : rec;
    const line = JSON.stringify(rec);
    const key = chunkKey(seq);
    const cur = (await storageGet([key]))[key];
    // The first line of a chunk starts it afresh (this overwrites the oldest chunk).
    const chunk = (seq - 1) % AUDIT_CHUNK === 0 || !Array.isArray(cur) ? [] : cur;
    chunk.push(line);
    st.seq = seq; st.prev = PolicyCore.sha256Hex(line);
    await storageSet({ [key]: chunk, [AUDIT_SEQ_KEY]: st.seq, [AUDIT_PREV_KEY]: st.prev });
    scheduleAuditSync();
  }).catch((e) => console.error('[DevPilot] audit record failed', e));
  return auditChain;
}

async function auditLinesAfter(lastAcked, max) {
  const st = await loadAuditState();
  const out = [];
  const keys = [];
  for (let s = Math.max(lastAcked + 1, st.seq - AUDIT_CHUNK * AUDIT_CHUNKS + 1); s <= st.seq; s += AUDIT_CHUNK) keys.push(chunkKey(s));
  keys.push(chunkKey(st.seq));
  const got = await storageGet([...new Set(keys)]);
  for (const k of [...new Set(keys)]) {
    for (const line of got[k] || []) {
      const m = /"seq":(\d+)/.exec(line);
      if (m && Number(m[1]) > lastAcked) out.push([Number(m[1]), line]);
    }
  }
  out.sort((a, b) => a[0] - b[0]);
  return out.slice(0, max).map((x) => x[1]);
}

function scheduleAuditSync(delay = 1000) {
  if (auditSyncTimer) return;
  auditSyncTimer = setTimeout(() => { auditSyncTimer = null; sendAuditSync(); }, delay);
}
async function sendAuditSync() {
  if (auditSyncInFlight || !socket || socket.readyState !== WebSocket.OPEN) return;
  const st = await loadAuditState();
  if (st.seq <= st.lastAcked) return;
  const lines = await auditLinesAfter(st.lastAcked, 200);
  if (!lines.length) return;
  auditSyncInFlight = true;
  try { socket.send(JSON.stringify({ type: 'AUDIT_SYNC', lines })); } catch (e) { auditSyncInFlight = false; }
  setTimeout(() => { auditSyncInFlight = false; }, 10000); // no ack in 10 s: allow a retry
}
async function onAuditAck(lastAckedSeq) {
  auditSyncInFlight = false;
  const st = await loadAuditState();
  if (typeof lastAckedSeq === 'number') { st.lastAcked = lastAckedSeq; await storageSet({ [AUDIT_ACK_KEY]: lastAckedSeq }); }
  if (st.seq > st.lastAcked) scheduleAuditSync(50);
}
async function exportAuditJsonl() {
  const st = await loadAuditState();
  const lines = await auditLinesAfter(0, AUDIT_CHUNK * AUDIT_CHUNKS);
  return { jsonl: lines.join('\n') + (lines.length ? '\n' : ''), lastSeq: st.seq };
}

// The tab a command acted on, for the reply's meta and the audit record.
async function commandTabUrl(action, payload, result) {
  try {
    if ((action === 'OPEN_TAB' || action === 'NAVIGATE') && result && result.url) return result.url;
    const tool = PolicyCore && PolicyCore.ACTION_TOOL[action];
    if (!tool || tool === PolicyCore.INTERNAL || PolicyCore.TOOL_CATEGORY[tool] === 'meta') return null;
    if (POLICY_URL_EXEMPT.has(action)) return null;
    const tab = await resolveTargetTab(payload, { updateSticky: false });
    return tab ? (tab.url || null) : null;
  } catch (e) { return null; }
}
function originOfUrl(u) { try { const x = new URL(u); return x.origin === 'null' ? x.protocol : x.origin; } catch (e) { return null; } }

// ---------------------------------------------------------------------------
// Confirmation prompts (6.2, 14.10 R2): for a category in policy confirm.categories, the
// user decides in an extension-origin window. One window at a time; a second request gets
// CONFIRMATION_BUSY. No answer in 60 s (or closing the window) = Deny. "Allow for this
// session" grants last until the next Stop or Resume.
// ---------------------------------------------------------------------------
const GRANTS_KEY = 'xdp.grants';
let confirmOpen = null; // { reqId, windowId, resolve }
const sessionGet = (keys) => new Promise((r) => { try { chrome.storage.session.get(keys, (x) => r(x || {})); } catch (e) { r({}); } });
const sessionSet = (obj) => new Promise((r) => { try { chrome.storage.session.set(obj, () => r()); } catch (e) { r(); } });

async function requestConfirmation(items, argsSummary) {
  if (stopState.stopped) throw new Error('[CONFIRMATION_DENIED] Automation is stopped, so nothing is confirmed.');
  // Reserve the one confirmation slot before any await, so two requests can't both open.
  if (confirmOpen) throw new Error('[CONFIRMATION_BUSY] Another confirmation is open; retry in a few seconds.');
  const reqId = Math.random().toString(36).slice(2) + Date.now().toString(36);
  let release = null;
  confirmOpen = { reqId, windowId: null, resolve: (c) => { if (release) release(c); else confirmOpen = null; } };
  let pending;
  try {
    const grants = (await sessionGet([GRANTS_KEY]))[GRANTS_KEY] || {};
    pending = items.filter((it) => !grants[`${it.category}|${it.origin || 'node'}`]);
  } catch (e) { pending = items; }
  if (!pending.length) { confirmOpen = null; return 'session'; }
  const key = `xdp.confirm.${reqId}`;
  await sessionSet({ [key]: { items: pending, argsSummary: String(argsSummary || '').slice(0, 500), createdAt: Date.now() } });
  if (!confirmOpen || confirmOpen.reqId !== reqId) { try { chrome.storage.session.remove(key); } catch (e) {} throw new Error('[CONFIRMATION_DENIED] The request was cancelled (automation stopped).'); }
  const choice = await new Promise((resolve) => {
    const finish = (c) => { if (!confirmOpen || confirmOpen.reqId !== reqId) return; clearTimeout(timer); confirmOpen = null; resolve(c); };
    const timer = setTimeout(() => finish('deny'), 62000);
    release = finish;
    confirmOpen.resolve = finish;
    try {
      chrome.windows.create({ type: 'popup', url: chrome.runtime.getURL(`confirm.html?req=${encodeURIComponent(reqId)}`), focused: true, width: 460, height: 420 }, (w) => {
        if (chrome.runtime.lastError || !w) return finish('deny');
        if (confirmOpen && confirmOpen.reqId === reqId) confirmOpen.windowId = w.id;
      });
    } catch (e) { finish('deny'); }
  });
  try { chrome.storage.session.remove(key); } catch (e) {}
  if (choice === 'session') {
    const g = (await sessionGet([GRANTS_KEY]))[GRANTS_KEY] || {};
    for (const it of pending) g[`${it.category}|${it.origin || 'node'}`] = true;
    await sessionSet({ [GRANTS_KEY]: g });
  }
  if (choice !== 'once' && choice !== 'session') throw new Error('[CONFIRMATION_DENIED] The user declined or did not answer within 60 s.');
  return choice;
}
try {
  chrome.windows.onRemoved.addListener((id) => { if (confirmOpen && confirmOpen.windowId === id) confirmOpen.resolve('deny'); });
} catch (e) {}
function clearGrants() { try { chrome.storage.session.remove(GRANTS_KEY); } catch (e) {} }

// The confirmation a policy decision asks for, after every other check passed (14.3).
async function confirmIfNeeded(decision, action, payload) {
  if (!decision || !decision.confirm) return;
  const already = new Set(Array.isArray(payload._confirmedCategories) ? payload._confirmedCategories : []);
  const cats = decision.confirmCategories.filter((c) => !already.has(c));
  if (!cats.length) return;
  let origin = null;
  const tabUrl = await commandTabUrl(action, payload, null);
  if (tabUrl) origin = originOfUrl(tabUrl);
  else if (payload.url) origin = originOfUrl(String(payload.url));
  const tool = PolicyCore.ACTION_TOOL[action];
  const summary = self.XdpRedactCore ? JSON.stringify(self.XdpRedactCore.redactArgs(tool, payload, 'redacted', { extension: true })) : '';
  await requestConfirmation(cats.map((category) => ({ tool, category, origin })), summary);
}

// ---------------------------------------------------------------------------
// fill_credential (trust pack 6.2, 6.5, 6.7): the extension checks the credential rule against
// its own policy layers and the tab's real (and pending) origin, never trusting the payload.
// ---------------------------------------------------------------------------
// Tabs holding a filled secret: scripts locked until the page is replaced. Kept in
// chrome.storage.session too, so a service-worker restart does not unlock them.
const secretTabs = new Set();
const SECRET_TABS_KEY = 'xdp.secretTabs';
const secretTabsReady = new Promise((resolve) => {
  try { chrome.storage.session.get([SECRET_TABS_KEY], (r) => { for (const id of (r && r[SECRET_TABS_KEY]) || []) secretTabs.add(id); resolve(); }); } catch (e) { resolve(); }
});
function saveSecretTabs() { try { chrome.storage.session.set({ [SECRET_TABS_KEY]: [...secretTabs] }); } catch (e) {} }
function lockSecretTab(id) { secretTabs.add(id); saveSecretTabs(); }
function unlockSecretTab(id) { if (secretTabs.delete(id)) saveSecretTabs(); }
const SCRIPT_LOCKED = new Set(['EXECUTE_SCRIPT', 'INJECT_CSS', 'TOGGLE_LAYOUT_DEBUG']);
try {
  // A top-level navigation unlocks (no webNavigation permission, so a navigation that is later
  // cancelled also unlocks; the content script's own marks still mask reads and screenshots).
  chrome.tabs.onUpdated.addListener((tabId, info) => { if (info.status === 'loading' && info.url) unlockSecretTab(tabId); });
  chrome.tabs.onRemoved.addListener((tabId) => unlockSecretTab(tabId));
} catch (e) {}
async function enforceScriptLock(payload) {
  await secretTabsReady;
  let tab = null;
  try { tab = await resolveTargetTab(payload, { updateSticky: false }); } catch (e) {}
  if (tab && secretTabs.has(tab.id)) throw new Error('[POLICY_DENIED] scripts are disabled on a page holding a filled credential (until it navigates)');
}
function originOf(u) { try { const x = new URL(u); return x.origin === 'null' ? null : x.origin; } catch (e) { return null; } }
async function enforceCredentialFill(payload) {
  if (!PolicyCore) throw new Error('[CREDENTIAL_DENIED] the policy engine is not loaded');
  const tab = await resolveTargetTab(payload, { updateSticky: false });
  const fresh = await getTabById(tab.id);
  const origin = originOf(fresh && fresh.url);
  if (fresh && fresh.pendingUrl && originOf(fresh.pendingUrl) !== origin) throw new Error('[CREDENTIAL_DENIED] the tab is navigating to another site');
  const c = PolicyCore.credentialAllowed(policyLayers, payload.ref, origin);
  if (!c.allow) throw new Error(`[CREDENTIAL_DENIED] ${c.rule}: ${payload.ref} on ${origin || 'this page'}`);
  const d = PolicyCore.decide(policyLayers, { tool: 'fill_credential', args: { ref: payload.ref }, credentialOrigin: origin });
  if (!d.allow) throw new Error(`[${d.code}] ${d.rule}: fill_credential`);
  payload.tabId = tab.id;
  payload.origins = [origin];
  return d;
}

async function captureScreenshotRaw(payload, allowCanvas) {
      const target = await resolveTargetTab(payload);
      const tabId = target.id;
      // Primary: CDP Page.captureScreenshot. Grabs the target tab WITHOUT
      // activating it or focusing its window (so it never interrupts the user),
      // and works even when the tab is backgrounded (no more blank captures).
      try {
        return await captureViaDebugger(tabId, payload);
      } catch (cdpErr) {
        // Fallback: capture the visible tab as-is. We deliberately do NOT switch
        // tabs or focus the window here — if the target isn't visible this will
        // fail and we drop to the content-script canvas snapshot below.
        try {
          // captureVisibleTab grabs whatever tab is showing in that window: only use it
          // when that IS the target, never return a picture of the user's tab.
          if (!target.active) throw new Error('target tab is not the visible tab');
          const dataUrl = await new Promise((resolve, reject) => {
            chrome.tabs.captureVisibleTab(target.windowId, { format: 'png' }, (d) => {
              if (chrome.runtime.lastError || !d) return reject(new Error(chrome.runtime.lastError ? chrome.runtime.lastError.message : 'captureVisibleTab failed'));
              resolve(d);
            });
          });
          return dataUrl;
        } catch (visErr) {
          // A page that is itself a canvas can still be read; otherwise say why it
          // failed instead of returning a drawn placeholder that looks like a screenshot.
          const snap = allowCanvas ? await askContentScript('GET_CANVAS_SNAPSHOT', { ...payload, tabId, realCanvasOnly: true }).catch(() => null) : null;
          if (!allowCanvas) throw new Error('[PII_BLOCKED] this tab can only be captured as a raw canvas, which cannot be masked (pii.screenshots mask)');
          if (snap) return snap;
          if (/different extension/i.test(cdpErr.message)) {
            const ids = await foreignExtensionFrames(tabId);
            throw new Error(`[EXTENSION_CONFLICT] Chrome blocks screenshots of this tab because another extension${ids.length ? ' (' + ids.join(', ') + ')' : ''} has its own frame in the page. In chrome://extensions set that extension's "Site access" to "On click" (or turn it off for this site), then retry.`);
          }
          throw new Error(`Could not capture tab ${tabId}: ${cdpErr.message}. It is in the background, so Chrome's visible-tab capture cannot be used either.`);
        }
      }
    }

// Screenshots under a PII policy, or of a tab holding a filled credential, get opaque boxes over
// fields (and PII text) for the duration of the capture (trust pack 6.5 item 5, 6.7 item 6).
async function captureWithMasking(payload) {
  const target = await resolveTargetTab(payload);
  let cfg = null;
  try { cfg = self.XdpPiiCore ? self.XdpPiiCore.compilePii(policyLayers) : null; } catch (e) { cfg = null; }
  const maskPii = !!(cfg && cfg.screenshots === 'mask');
  await secretTabsReady;
  const masking = maskPii || secretTabs.has(target.id);
  if (!masking) return captureScreenshotRaw({ ...payload, tabId: target.id }, true);
  const rawCustom = policyLayers.flatMap((l) => (l.doc && l.doc.pii && l.doc.pii.custom) || []);
  await askContentScript('PII_MASK', { on: true, fieldsOnly: !maskPii, cfg: maskPii ? { detectors: [...cfg.detectors], custom: rawCustom, allowDomains: cfg.allowDomains } : null, tabId: target.id });
  try {
    return await captureScreenshotRaw({ ...payload, tabId: target.id }, false);
  } finally {
    askContentScript('PII_MASK', { on: false, tabId: target.id }).catch(() => {});
  }
}

// session.maxMinutes: counted from the first command after the last resume (6.2).
async function checkSessionLimit(action) {
  if (!PolicyCore || !policyActive()) return;
  const tool = PolicyCore.ACTION_TOOL[action];
  if (!tool || PolicyCore.TOOL_CATEGORY[tool] === 'meta' || tool === PolicyCore.INTERNAL) return;
  const { maxMinutes } = PolicyCore.sessionSettings(policyLayers);
  if (!maxMinutes) return;
  const st = await new Promise((r) => { try { chrome.storage.session.get([SESSION_START_KEY], (x) => r(x || {})); } catch (e) { r({}); } });
  let start = st[SESSION_START_KEY];
  if (!start) { start = Date.now(); try { chrome.storage.session.set({ [SESSION_START_KEY]: start }); } catch (e) {} }
  if (Date.now() - start > maxMinutes * 60000) {
    setStopped('session_expired');
    throw new Error(`[AUTOMATION_STOPPED] The session limit of ${maxMinutes} minutes set by policy was reached; the user can resume from the extension popup.`);
  }
}

function agentCanResume() {
  return !PolicyCore ? AGENT_CAN_RESUME : PolicyCore.sessionSettings(policyLayers).agentCanResume;
}

// 42820 is the fallback port of a second bridge. Only 127.0.0.1: "localhost" can resolve
// to ::1 and stall against the IPv4-only bridge.
const BRIDGE_URLS = ['ws://127.0.0.1:42819', 'ws://127.0.0.1:42820'];
let bridgeUrlIndex = 0;

let connectQueued = false;
let helloRejected = false;
function connectWebSocket() {
  // Every caller (startup, tab events, RECONNECT) waits for the persisted session id, so a
  // service-worker restart never registers as a new browser.
  if (!sessionLoaded) {
    if (!connectQueued) { connectQueued = true; sessionReady.then(() => { connectQueued = false; connectWebSocket(); }); }
    return;
  }
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    return;
  }
  if (socket) {
    try { socket.close(); } catch (e) {}
    socket = null;
  }

  const url = BRIDGE_URLS[bridgeUrlIndex % BRIDGE_URLS.length];
  console.log(`[DevPilot] Connecting to WebSocket bridge at ${url}...`);
  try {
    socket = new WebSocket(url);
  } catch (err) {
    console.error("[DevPilot] WebSocket init error:", err);
    bridgeUrlIndex++;
    setTimeout(connectWebSocket, 2000);
    return;
  }

  socket.onopen = async () => {
    console.log(`[DevPilot] Connected to IDE Bridge at ${url}`);
    await policyReady;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({
      managedPolicy: managedPolicyDoc || {},
      role: 'extension',
      sessionId: BROWSER_SESSION_ID,
      protocol: PROTOCOL_VERSION,
      extVersion: chrome.runtime.getManifest ? chrome.runtime.getManifest().version : undefined,
      meta: {
        userAgent: navigator.userAgent,
        platform: navigator.platform || (navigator.userAgentData ? navigator.userAgentData.platform : 'unknown'),
        extensionId: chrome.runtime ? chrome.runtime.id : undefined,
        browser: (() => { try { const b = (navigator.userAgentData && navigator.userAgentData.brands || []).map((x) => x.brand).join(' '); return /Edge/i.test(b) ? 'edge' : /Chrome/i.test(b) ? 'chrome' : 'chromium'; } catch (e) { return 'chromium'; } })()
      }
    }));
    
    // Setup 15s Heartbeat Ping
    if (heartbeatInterval) clearInterval(heartbeatInterval);
    heartbeatInterval = setInterval(() => {
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'PING' }));
      }
    }, 15000);
  };

  socket.onmessage = async (event) => {
    try {
      const message = JSON.parse(event.data);
      if (message.type === 'HELLO_ACK' || message.type === 'POLICY_NODE_LAYERS') {
        if (Array.isArray(message.nodeLayers)) applyNodeLayers(message.nodeLayers);
        if (typeof message.auditEnabled === 'boolean') auditEnabledByBridge = message.auditEnabled;
        if (message.type === 'HELLO_ACK') {
          if (message.serverVersion) bridgeVersion = String(message.serverVersion);
          // The bridge knows what it already has; send the rest (A.4).
          loadAuditState().then(async (st) => {
            if (typeof message.lastAckedSeq === 'number') { st.lastAcked = Math.min(message.lastAckedSeq, st.seq); await storageSet({ [AUDIT_ACK_KEY]: st.lastAcked }); }
            scheduleAuditSync(200);
          });
        }
        return;
      }
      if (message.type === 'AUDIT_ACK') { onAuditAck(message.lastAckedSeq); return; }
      if (message.type === 'HELLO_REJECTED') { helloRejected = true; return; }
      if (!message.id || !message.action) return;

      const { id, action, ...payload } = message;
      const cmdT0 = Date.now();
      prepareCommand(action, payload, cmdT0);
      const cmdTool = PolicyCore ? PolicyCore.ACTION_TOOL[action] : null;
      const auditThis = cmdTool !== (PolicyCore && PolicyCore.INTERNAL);
      // The bridge sends a masked copy (_auditArgs) when an arg holds a secret it knows.
      const auditSrc = payload._auditArgs ? maskMergeArgs(payload, payload._auditArgs) : payload;
      delete payload._auditArgs; // audit only: never forwarded to a page
      const auditArgs = PolicyCore && self.XdpRedactCore ? self.XdpRedactCore.redactArgs(cmdTool, auditSrc, 'redacted', { extension: true }) : {};

      try {
        await policyReady;
        await stopReady;
        if (stopState.stopped && !STOP_EXEMPT.has(action)) {
          throw new Error(`[AUTOMATION_STOPPED] Automation was stopped by the user${stopState.reason && stopState.reason !== 'user' ? ' (' + stopState.reason + ')' : ''}. Ask them to resume it from the extension popup${agentCanResume() ? ', or call resume_automation' : ''}.`);
        }
        await agentStateReady;
        await dndReady;
        await checkSessionLimit(action);
        const decision = await enforcePolicy(action, payload);
        const leasedTab = await checkLease(action, payload);
        await checkUserActive(action, payload);
        // Pin the tab the lease check resolved. Pinning never moves a working tab: with Do
        // not disturb that default can be the user's active tab, which must not be adopted.
        if (leasedTab != null && payload.tabId == null && !TAB_PIN_EXEMPT.has(action)) { payload.tabId = leasedTab; if (doNotDisturb) payload._noSticky = true; }
        if (decision && decision.confirm) {
          await confirmIfNeeded(decision, action, payload);
          await enforcePolicy(action, payload); // the tab may have navigated while the user decided
        }
        let result = await handleAction(action, payload);
        try { result = await withPageEvents(action, payload, result); } catch (e) {}
        const tabUrl = await commandTabUrl(action, payload, result);
        socket.send(JSON.stringify({ id, result, ...(tabUrl ? { meta: { tabUrl } } : {}) }));
        if (auditThis) recordExtensionAudit({ tool: cmdTool || null, action, agent: payload._agent || null, tabOrigin: tabUrl ? originOfUrl(tabUrl) : null, args: auditArgs, decision: 'allow', outcome: 'ok', errorCode: null, durationMs: Date.now() - cmdT0 });
      } catch (err) {
        const m = /^\[([A-Z_]+)\]/.exec(err.message || '');
        const tabUrl = await commandTabUrl(action, payload, null);
        socket.send(JSON.stringify({ id, error: err.message, ...(m ? { errorCode: m[1] } : {}), ...(tabUrl ? { meta: { tabUrl } } : {}) }));
        const denied = m && /^(POLICY_DENIED|POLICY_UNAVAILABLE|CONFIRMATION_DENIED|UNKNOWN_ACTION)$/.test(m[1]);
        if (auditThis) recordExtensionAudit({ tool: cmdTool || null, action, agent: payload._agent || null, tabOrigin: tabUrl ? originOfUrl(tabUrl) : null, args: auditArgs, decision: denied ? 'deny' : 'allow', rule: denied ? String(err.message).slice(0, 300) : null, outcome: 'error', errorCode: m ? m[1] : 'TOOL_ERROR', durationMs: Date.now() - cmdT0 });
      }

    } catch (e) {
      console.error("[DevPilot] Error parsing WS message:", e);
    }
  };

  socket.onclose = (ev) => {
    // 4403 = refused by policy (one browser only): retry slowly (14.10 R14).
    const slow = helloRejected || (ev && ev.code === 4403);
    helloRejected = false;
    console.log(`[DevPilot] WebSocket disconnected. Reconnecting in ${slow ? 60 : 3}s...`);
    if (heartbeatInterval) clearInterval(heartbeatInterval);
    setTimeout(connectWebSocket, slow ? 60000 : 3000);
  };
  
  socket.onerror = (error) => {
    console.error("[DevPilot] WebSocket error:", error);
  };
}

function ensureConnected() {
  if (!socket || (socket.readyState !== WebSocket.OPEN && socket.readyState !== WebSocket.CONNECTING)) {
    connectWebSocket();
  }
}

// Initial connection
sessionReady.then(connectWebSocket);

// Reconnect triggers on user tab activity
chrome.tabs.onActivated.addListener(ensureConnected);
chrome.tabs.onUpdated.addListener(ensureConnected);
chrome.runtime.onStartup.addListener(ensureConnected);
chrome.runtime.onInstalled.addListener(ensureConnected);

async function getActiveTabLogs(logsObj, payload) {
  try {
    const tab = await resolveTargetTab(payload || {}, { updateSticky: false });
    const list = logsObj[tab.id] || [];
    // Entries from origins the policy blocks are dropped at read time (6.2, 14.10 R13).
    return policyActive() ? list.filter((e) => policyUrlAllowed(e && (e.url || e.origin))) : list;
  } catch (e) {
    return [];
  }
}

async function handleAction(action, payload = {}) {
  switch (action) {
    case 'FILL_SECRET': {
      // Re-read the tab right before messaging the page (no timing gap, 6.5 item 11).
      const t = await getTabById(payload.tabId);
      if (!t || originOf(t.url) !== (payload.origins || [])[0] || (t.pendingUrl && originOf(t.pendingUrl) !== originOf(t.url))) {
        throw new Error('[CREDENTIAL_DENIED] the tab changed site before the fill');
      }
      if (typeof payload.value === 'string' && payload.value.length >= 4) filledValues.add(payload.value);
      const r = await askContentScript('FILL_SECRET', { selector: payload.selector, value: payload.value, origins: payload.origins, submit: payload.submit, tabId: payload.tabId });
      lockSecretTab(payload.tabId);
      return r;
    }
    case 'CONFIRM_REQUEST': {
      const items = (Array.isArray(payload.items) ? payload.items : []).slice(0, 10).map((it) => ({ tool: String(it.tool || ''), category: String(it.category || ''), origin: it.origin ? String(it.origin) : null }));
      if (!items.length) throw new Error('[CONFIRMATION_DENIED] Nothing to confirm.');
      return { choice: await requestConfirmation(items, payload.argsSummary) };
    }
    case 'STOP_AUTOMATION':
      setStopped('agent'); // a caller-supplied reason could block resume (14.8 M4)
      return { stopped: true };
    case 'RESUME_AUTOMATION':
      await policyReady;
      if (!stopState.stopped) return { resumed: false, stopped: false };
      if (!agentCanResume() || stopState.reason !== 'user' && stopState.reason !== 'agent') {
        throw new Error(`[AUTOMATION_STOPPED] Automation was stopped (${stopState.reason}); only the user can resume it from the extension popup.`);
      }
      clearStopped();
      return { resumed: true };
    case 'GET_AUTOMATION_STATE': {
      let userScriptsPermission = false;
      try { userScriptsPermission = await chrome.permissions.contains({ permissions: ['userScripts'] }); } catch (e) {}
      return { ...stopState, doNotDisturb, userScriptsPermission, userScriptsReady: userScriptsReady(),
        policy: { engine: !!PolicyCore, managed: !!managedState.layer, layers: Math.max(0, policyLayers.length - 1), error: managedState.ok ? null : managedState.error } };
    }
    case 'OPEN_TAB':
    case 'NAVIGATE': {
      // Wait for the page to finish loading before answering (waitUntil:'none' answers
      // at once): agents read right after navigating, and used to see the old or a
      // half-loaded page.
      const settle = async (res) => {
        if (payload.waitUntil === 'none' || !res || res.tabId == null) return res;
        // The budget counts from when the command arrived, so a slow tabs.create (busy
        // browser, several agents opening tabs at once) can't push the answer past the
        // bridge timeout: a late answer made the agent think the tab never opened.
        const budget = Math.min(Number(payload.timeoutMs) || 12000, 25000) - (Date.now() - (payload._t0 || Date.now()));
        const done = budget > 0 ? await waitForTabComplete(res.tabId, budget) : false;
        const t = await getTabById(res.tabId);
        // A failed load (redirect loop, DNS error, refused) or an HTTP error still ends as
        // "complete" (Chrome shows its error page): say so instead of reporting success.
        const since = (payload._t0 || Date.now()) - 50;
        const loads = (networkLogsByTab[res.tabId] || []).filter((r) => r.type === 'main_frame' && (r.time || 0) >= since);
        const last = loads[loads.length - 1];
        const failed = last && (last.error || last.status >= 400) ? (last.error ? { status: 'error', error: last.error, note: `The page did not load (${last.error}).` } : { httpStatus: last.status, note: `The server answered HTTP ${last.status}.` }) : null;
        return { ...res, url: (t && t.url) || res.url, status: done ? 'complete' : ((t && t.status) || res.status), ...(done ? {} : { note: 'still loading after the wait; call wait_for_element before reading' }), ...(failed || {}) };
      };
      return settle(await new Promise((resolve, reject) => {
        const url = payload.url || 'about:blank';
        // open_tab may open in the background (active:false) so it never steals
        // focus from what the user is doing; it still becomes the sticky target.
        const agent = agentKey(payload);
        if ((action === 'OPEN_TAB' || payload.newTab) && payload.newWindow) {
          // Own window: its tab stays visible next to other agents' windows, so every
          // agent can use real (trusted) input at the same time.
          chrome.windows.create({ url, focused: doNotDisturb ? false : !payload.background, type: 'normal' }, (win) => {
            if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
            const tab = win && win.tabs && win.tabs[0];
            if (!tab) return reject(new Error('Could not open a new window.'));
            agentWindows.add(win.id);
            agentOpenedTabs.add(tab.id);
            saveAgentState(true);
            if (payload.emulateVisible === true) { visibleEmulationTabs.add(tab.id); applyVisibleEmulation(tab.id); }
            setStickyTab(tab.id, agent);
            leaseTab(tab.id, agent);
            resolve({ tabId: tab.id, windowId: win.id, url: tab.url || url, status: tab.status, leasedTo: agent || undefined });
          });
        } else if (action === 'OPEN_TAB' || payload.newTab) {
          // Do not disturb: never switch the user away from the tab they are using.
          createTab({ url, active: doNotDisturb ? false : !payload.background }).then((tab) => {
            agentOpenedTabs.add(tab.id); saveAgentState();
            if (!tab.active && payload.emulateVisible === true) { visibleEmulationTabs.add(tab.id); applyVisibleEmulation(tab.id); }
            setStickyTab(tab.id, agent);
            leaseTab(tab.id, agent);
            resolve({ tabId: tab.id, url: tab.url, status: tab.status, leasedTo: agent || undefined });
          }).catch(reject);
        } else if (payload.tabId) {
          updateTab(payload.tabId, { url }).then((tab) => {
            setStickyTab(tab.id, agent);
            resolve({ tabId: tab.id, url: tab.url, status: tab.status });
          }).catch(reject);
        } else {
          // No tabId: navigate the tab automation is working on (sticky), NOT
          // whatever tab the user currently has focused. With Do-not-disturb on and no
          // working tab yet, open a new background tab instead of taking the user's.
          const stickyId = getSticky(agent);
          const openInstead = () => createTab({ url, active: false }).then((tab) => {
            agentOpenedTabs.add(tab.id); saveAgentState();
            if (payload.emulateVisible === true) { visibleEmulationTabs.add(tab.id); applyVisibleEmulation(tab.id); }
            setStickyTab(tab.id, agent);
            leaseTab(tab.id, agent);
            resolve({ tabId: tab.id, url: tab.url, status: tab.status, openedNewTab: true, note: 'Do-not-disturb: there was no working tab, so this opened a new background tab instead of navigating the tab you are using.' });
          }).catch(reject);
          if (doNotDisturb && stickyId == null) return openInstead();
          resolveTargetTab(payload).then((target) => {
            updateTab(target.id, { url }).then((tab) => {
              setStickyTab(tab.id, agent);
              resolve({ tabId: tab.id, url: tab.url, status: tab.status });
            }).catch(reject);
          }).catch(reject);
        }
      }));
    }
    case 'HANDLE_DIALOGS': {
      const tab = await resolveTargetTab(payload);
      const policy = { accept: payload.accept === true, ...(payload.promptText != null ? { promptText: String(payload.promptText).slice(0, 2000) } : {}) };
      dialogPolicyByTab.set(tab.id, policy);
      saveAgentState(true);
      try { await askContentScript('SET_DIALOG_POLICY', { tabId: tab.id, policy }); } catch (e) { /* applied when the page next loads */ }
      return { tabId: tab.id, dialogs: policy.accept ? 'accept' : 'dismiss', ...(policy.promptText != null ? { promptText: policy.promptText } : {}) };
    }
    case 'GET_TAB_INFO':
      return new Promise((resolve, reject) => {
        const parseTab = (tab) => ({
          id: tab.id,
          title: tab.title,
          url: tab.url,
          pendingUrl: tab.pendingUrl || undefined,
          favIconUrl: tab.favIconUrl,
          width: tab.width,
          height: tab.height,
          status: tab.status
        });

        if (payload.tabId) {
          chrome.tabs.get(payload.tabId, (tab) => {
            if (chrome.runtime.lastError || !tab) return reject(new Error(`Tab ID ${payload.tabId} not found.`));
            resolve(parseTab(tab));
          });
        } else {
          resolveTargetTab(payload, { updateSticky: false }).then((tab) => resolve(parseTab(tab))).catch(reject);
        }
      });
    case 'LIST_TABS': {
      let focusedWindowId = null;
      try { focusedWindowId = await new Promise((r) => chrome.windows.getLastFocused({}, (w) => r(chrome.runtime.lastError || !w ? null : w.id))); } catch (e) {}
      return new Promise((resolve, reject) => {
        chrome.tabs.query({}, (tabs) => {
          if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
          const agent = agentKey(payload);
          const mySticky = getSticky(agent);
          // Flags appear only when true, and status only while not complete: with 30+
          // tabs open, false flags were most of what an agent read.
          const TITLE_MAX = 100;
          resolve(tabs.map(t => {
            const lease = activeLease(t.id);
            const title = tabAllowed(t) ? (t.title || '') : '[blocked by policy]';
            return {
              id: t.id,
              title: title.length > TITLE_MAX ? title.slice(0, TITLE_MAX - 1) + '…' : title,
              url: tabAllowed(t) ? t.url : '[blocked by policy]',
              ...(t.pendingUrl && tabAllowed(t) ? { pendingUrl: t.pendingUrl } : {}),
              ...(t.active ? { active: true } : {}),
              ...(t.id === mySticky ? { working: true } : {}),
              ...(t.status && t.status !== 'complete' ? { status: t.status } : {}),
              windowId: t.windowId,
              ...(focusedWindowId != null && t.windowId === focusedWindowId ? { windowFocused: true } : {}),
              ...(agentWindows.has(t.windowId) ? { agentWindow: true } : {}),
              ...(t.openerTabId != null ? { openerTabId: t.openerTabId } : {}),
              ...(lease ? { leasedBy: lease.agent, mine: lease.agent === agent } : {})
            };
          }));
        });
      });
    }
    case 'LIST_TAB_LEASES': {
      const leases = [];
      for (const tabId of [...tabLeases.keys()]) {
        const l = activeLease(tabId);
        if (l) leases.push({ tabId, agent: l.agent, idleSec: Math.round((Date.now() - l.at) / 1000), mine: l.agent === agentKey(payload) });
      }
      const sticky = [...stickyByAgent].map(([agent, tabId]) => ({ agent: agent || '(legacy)', tabId }));
      return { you: agentKey(payload) || '(legacy)', leases, workingTabs: sticky, leaseIdleMinutes: LEASE_IDLE_MS / 60000 };
    }
    case 'CLAIM_TAB': {
      const agent = agentKey(payload);
      if (!agent) throw new Error('[UNKNOWN_ACTION] claim_tab needs a bridge that sends agent keys (2.9+).');
      if (payload.tabId == null) throw new Error('claim_tab needs tabId.');
      const t = await getTabById(payload.tabId);
      if (!t) throw new Error(`Tab with ID ${payload.tabId} not found.`);
      const lease = activeLease(t.id);
      if (lease && lease.agent !== agent && !payload.force) {
        throw new Error(`[TAB_LEASED] Tab ${t.id} is leased to ${lease.agent}. Pass force:true only if the user asked you to take it over.`);
      }
      leaseTab(t.id, agent);
      setStickyTab(t.id, agent);
      return { claimed: true, tabId: t.id, previousOwner: lease && lease.agent !== agent ? lease.agent : undefined };
    }
    case 'CLOSE_TAB': {
      // Agents close the tabs they opened. Never another agent's leased tab, and with
      // Do not disturb never the tab the user is looking at, unless force:true.
      const agent = agentKey(payload);
      const ids = [...new Set([].concat(payload.tabIds || [], payload.tabId != null ? [payload.tabId] : []).map(Number))];
      if (!ids.length) throw new Error('close_tab needs tabId or tabIds.');
      const closed = [], notFound = [], refused = [];
      for (const id of ids) {
        const t = await getTabById(id); // fresh per tab: focus can change while we work
        if (!t) { notFound.push(id); continue; }
        const lease = activeLease(id);
        if (lease && lease.agent !== agent && !payload.force) {
          refused.push({ tabId: id, code: 'TAB_LEASED', reason: `leased to ${lease.agent}` }); continue;
        }
        // Do not disturb: the shown tab of any user window is off limits, whichever
        // window has focus, unless this agent opened (leases) it. Fails closed.
        if (doNotDisturb && !payload.force && t.active && !agentWindows.has(t.windowId) && !(lease && lease.agent === agent)) {
          refused.push({ tabId: id, code: 'USER_TAB', reason: 'the tab the user is looking at' }); continue;
        }
        try {
          await chrome.tabs.remove(id);
          closed.push(id);
          // Forget it now, not only when onRemoved fires, so the next call sees it gone.
          tabLeases.delete(id);
          for (const [a, sid] of stickyByAgent) if (sid === id) stickyByAgent.delete(a);
        } catch (e) {
          if (/No tab with id/i.test(e.message)) notFound.push(id); else refused.push({ tabId: id, code: 'ERROR', reason: e.message });
        }
      }
      if (!closed.length && refused.length && ids.length === 1) {
        throw new Error(`[${refused[0].code === 'USER_TAB' ? 'USER_ACTIVE' : refused[0].code}] Not closing tab ${ids[0]}: ${refused[0].reason}. Pass force:true only if the user asked you to close it.`);
      }
      if (closed.length) saveAgentState(true);
      return { closed, ...(notFound.length ? { notFound } : {}), ...(refused.length ? { refused } : {}) };
    }
    case 'RELEASE_TAB': {
      const agent = agentKey(payload);
      const tabId = payload.tabId != null ? payload.tabId : getSticky(agent);
      if (tabId == null) return { released: false, reason: 'no tab' };
      const lease = activeLease(tabId);
      if (lease && lease.agent !== agent && !payload.force) {
        throw new Error(`[TAB_LEASED] Tab ${tabId} is leased to ${lease.agent}, not to you.`);
      }
      tabLeases.delete(tabId);
      let workingTab = getSticky(agent);
      if (workingTab === tabId) {
        // Fall back to another tab this agent still holds, so it keeps a home tab
        // instead of drifting onto the active (user's) tab.
        stickyByAgent.delete(agent);
        workingTab = null;
        for (const [id, l] of tabLeases) if (l.agent === agent && activeLease(id)) { workingTab = id; setStickyTab(id, agent); break; }
      }
      saveAgentState(true);
      return { released: !!lease, tabId, workingTab };
    }
    case 'GET_NETWORK_LOGS':
      return await getActiveTabLogs(networkLogsByTab, payload);
    case 'GET_CONSOLE_LOGS':
      return await getActiveTabLogs(consoleLogsByTab, payload);
    case 'GET_DOM':
    case 'GET_CLEAN_DOM':
    case 'GET_AX_TREE':
    case 'BATCH_EXECUTE':
    case 'HIGHLIGHT_ELEMENT':
    case 'WAIT_FOR_CLICK':
    case 'UPLOAD_FILE':
    case 'BATCH_FILL_FORM':
    case 'WAIT_FOR_ELEMENT':
    case 'SMART_SELECT_COMBOBOX':
    case 'EXTRACT_JOB_DETAILS':
    case 'SCROLL_PAGE':
    case 'EXTRACT_STRUCTURED_DATA':
    case 'ASSERT_ELEMENT_STATE':
    case 'RECORD_FLOW':
    case 'MANAGE_STORAGE':
    case 'MOCK_NETWORK_RESPONSE':
    case 'CLEAR_NETWORK_MOCKS':
    case 'GET_STORAGE':
    case 'INJECT_CSS':
    case 'TOGGLE_LAYOUT_DEBUG':
    case 'GET_WEB_VITALS':
    case 'RUN_SECURITY_AUDIT':
    case 'RUN_ACCESSIBILITY_AUDIT':
      return await askContentScript(action, payload);
    case 'CLICK_ELEMENT':
    case 'TYPE_TEXT':
    case 'PRESS_KEY':
    case 'PRESS_KEYS':
    case 'MOUSE_ACTION':
    case 'TOUCH_ACTION':
      return await runInput(action, payload);
    case 'DROP_FILES':
      return await dropFiles(payload);
    case 'EXECUTE_SCRIPT':
      return await executeScriptWithFallback(payload);
    case 'DOWNLOAD_PAGE_HTML':
      return await askContentScript('DOWNLOAD_PAGE_HTML', payload);
    case 'TRACE_ACTION': {
      const targetTab = await resolveTargetTab(payload);
      const tabId = targetTab.id;
      // Select by time, not by array position: the buffers are capped (oldest dropped).
      const traceStart = Date.now() - 50;

      let actionResult = null;
      // The sub-action travels as `subAction` (a payload key named `action` is clobbered
      // by the command name in transit). Older senders lose it entirely, so infer.
      const actionType = String(payload.subAction || payload.traceAction || (payload.text ? 'type' : 'click')).toLowerCase();
      if (actionType === 'click') {
        actionResult = await runInput('CLICK_ELEMENT', { selector: payload.selector, timeoutMs: 3000, tabId });
      } else if (actionType === 'type') {
        actionResult = await runInput('TYPE_TEXT', { selector: payload.selector, text: payload.text || '', timeoutMs: 3000, tabId });
      }

      const waitMs = Math.min(Math.max(payload.waitDurationMs || 1500, 200), 10000);
      await new Promise(r => setTimeout(r, waitMs));

      const newHarEntries = (harDataByTab[tabId] || []).filter((r) => (r.startTime || 0) >= traceStart && policyUrlAllowed(r.url));
      const newNetLogs = (networkLogsByTab[tabId] || []).filter((r) => (r.time || 0) >= traceStart && policyUrlAllowed(r.url));

      // The buffers hold raw webRequest records ({url, method, statusCode, ...}), not HAR
      // entries; reading e.request.url crashed with "Cannot read properties of undefined".
      const header = (list, name) => {
        const h = (list || []).find((x) => String(x.name).toLowerCase() === name);
        return h ? h.value : undefined;
      };
      const correlatedRequests = newHarEntries.map((e) => ({
        url: e.url,
        method: e.method,
        type: e.type,
        status: e.statusCode,
        statusLine: e.statusLine,
        mimeType: header(e.responseHeaders, 'content-type'),
        timeMs: e.time,
        startedDateTime: e.startedDateTime
      }));

      return {
        selector: payload.selector,
        action: actionType,
        actionResult,
        waitDurationMs: waitMs,
        triggeredRequestsCount: correlatedRequests.length,
        triggeredRequests: correlatedRequests,
        recentNetworkLogs: newNetLogs
      };
    }
    case 'EXPORT_HAR': {
      const targetTab = await resolveTargetTab(payload);
      const tabId = targetTab.id;
      const allEntries = harDataByTab[tabId] || [];
      const entries = policyActive() ? allEntries.filter((e) => policyUrlAllowed(e && e.url)) : allEntries;
      const harLog = buildHarLog(tabId, targetTab.title, targetTab.url, entries);

      if (payload.clearAfterExport) {
        harDataByTab[tabId] = [];
      }

      return harLog;
    }
    case 'DOWNLOAD_SOURCES': {
      const targetTab = await resolveTargetTab(payload);
      const tabId = targetTab.id;

      const policyBlocked = [];
      const collected = await askContentScript('COLLECT_SOURCE_URLS', { ...payload, tabId });
      if (!collected) {
        throw new Error("Failed to collect source resources from page.");
      }

      const allowedTypes = Array.isArray(payload.types) && payload.types.length > 0
        ? payload.types.map(t => t.toLowerCase())
        : ['scripts', 'styles', 'sourcemaps', 'images', 'fonts'];

      const filesToDownload = [];
      const manifest = [];
      const usedPaths = new Set();

      function getUniquePath(baseRelativePath) {
        let target = baseRelativePath;
        let counter = 1;
        const lastDot = baseRelativePath.lastIndexOf('.');
        const withoutExt = lastDot !== -1 ? baseRelativePath.substring(0, lastDot) : baseRelativePath;
        const ext = lastDot !== -1 ? baseRelativePath.substring(lastDot) : '';
        while (usedPaths.has(target)) {
          target = `${withoutExt}_${counter}${ext}`;
          counter++;
        }
        usedPaths.add(target);
        return target;
      }

      // 1. Inline scripts
      if (allowedTypes.includes('scripts') && collected.inlineScripts) {
        for (const item of collected.inlineScripts) {
          const relPath = getUniquePath(`scripts/${item.name}`);
          filesToDownload.push({
            relativePath: relPath,
            content: item.content,
            isBinary: false,
            mimeType: 'application/javascript',
            size: item.content.length,
            originalUrl: `${collected.baseUrl}#${item.name}`
          });
          manifest.push({ type: 'script (inline)', path: relPath, size: item.content.length, url: `${collected.baseUrl}#${item.name}` });
        }
      }

      // 2. Inline styles
      if (allowedTypes.includes('styles') && collected.inlineStyles) {
        for (const item of collected.inlineStyles) {
          const relPath = getUniquePath(`styles/${item.name}`);
          filesToDownload.push({
            relativePath: relPath,
            content: item.content,
            isBinary: false,
            mimeType: 'text/css',
            size: item.content.length,
            originalUrl: `${collected.baseUrl}#${item.name}`
          });
          manifest.push({ type: 'style (inline)', path: relPath, size: item.content.length, url: `${collected.baseUrl}#${item.name}` });
        }
      }

      // 3. Inline SVGs
      if (allowedTypes.includes('images') && collected.inlineSvgs) {
        for (const item of collected.inlineSvgs) {
          const relPath = getUniquePath(`images/${item.name}`);
          filesToDownload.push({
            relativePath: relPath,
            content: item.content,
            isBinary: false,
            mimeType: 'image/svg+xml',
            size: item.content.length,
            originalUrl: `${collected.baseUrl}#${item.name}`
          });
          manifest.push({ type: 'svg (inline)', path: relPath, size: item.content.length, url: `${collected.baseUrl}#${item.name}` });
        }
      }

      // 4. External resources
      const externalTasks = [];
      if (allowedTypes.includes('scripts') && collected.scripts) {
        collected.scripts.forEach(u => externalTasks.push({ url: u, category: 'scripts', defaultExt: '.js', isBinary: false }));
      }
      if (allowedTypes.includes('styles') && collected.styles) {
        collected.styles.forEach(u => externalTasks.push({ url: u, category: 'styles', defaultExt: '.css', isBinary: false }));
      }
      if (allowedTypes.includes('images') && collected.images) {
        collected.images.forEach(u => externalTasks.push({ url: u, category: 'images', defaultExt: '.png', isBinary: true }));
      }
      if (allowedTypes.includes('fonts') && collected.fonts) {
        collected.fonts.forEach(u => externalTasks.push({ url: u, category: 'fonts', defaultExt: '.woff2', isBinary: true }));
      }

      // Limit to 150 items
      const tasksToRun = externalTasks.slice(0, 150);

      async function fetchResource(task) {
        try {
          // Policy: never fetch a blocked URL, nor follow a redirect onto one (14.8 B5).
          if (!policyUrlAllowed(task.url)) { policyBlocked.push(task.url); return null; }
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 6000);
          const res = await fetch(task.url, { credentials: 'include', signal: controller.signal });
          clearTimeout(timeoutId);
          if (res.url && res.url !== task.url && !policyUrlAllowed(res.url)) { policyBlocked.push(task.url); return null; }

          if (!res.ok) return null;
          const contentType = res.headers.get('content-type') || '';
          const isActuallyBinary = task.isBinary || (!contentType.includes('text') && !contentType.includes('javascript') && !contentType.includes('json') && !contentType.includes('svg'));

          let rawFileName = '';
          try {
            const u = new URL(task.url);
            const segments = u.pathname.split('/').filter(Boolean);
            rawFileName = segments.length > 0 ? segments[segments.length - 1] : `asset_${Math.random().toString(36).substring(7)}`;
          } catch (e) {
            rawFileName = `asset_${Math.random().toString(36).substring(7)}`;
          }
          rawFileName = rawFileName.replace(/[^a-zA-Z0-9._-]/g, '_');
          if (!rawFileName.includes('.')) rawFileName += task.defaultExt;

          const relPath = getUniquePath(`${task.category}/${rawFileName}`);

          if (isActuallyBinary) {
            const buffer = await res.arrayBuffer();
            if (buffer.byteLength > 10 * 1024 * 1024) return null; // skip > 10MB
            const bytes = new Uint8Array(buffer);
            let binary = '';
            const len = bytes.byteLength;
            for (let i = 0; i < len; i += 8192) {
              binary += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + 8192, len)));
            }
            const base64 = btoa(binary);
            return {
              item: {
                relativePath: relPath,
                base64,
                isBinary: true,
                mimeType: contentType || 'application/octet-stream',
                size: buffer.byteLength,
                originalUrl: task.url,
                category: task.category
              }
            };
          } else {
            const text = await res.text();
            let sourceMapUrl = null;
            if (payload.includeSourceMaps !== false && allowedTypes.includes('sourcemaps')) {
              const smMatch = text.match(/\/\/[#@]\s*sourceMappingURL=([^\s]+)/) || text.match(/\/\*[#@]\s*sourceMappingURL=([^\s]+)\s*\*\//);
              if (smMatch && smMatch[1] && !smMatch[1].startsWith('data:')) {
                try {
                  sourceMapUrl = new URL(smMatch[1], task.url).href;
                } catch (e) {}
              }
            }
            return {
              item: {
                relativePath: relPath,
                content: text,
                isBinary: false,
                mimeType: contentType || 'text/plain',
                size: text.length,
                originalUrl: task.url,
                category: task.category
              },
              sourceMapUrl
            };
          }
        } catch (err) {
          return null;
        }
      }

      const sourcemapTasks = [];
      const batchSize = 6;
      for (let i = 0; i < tasksToRun.length; i += batchSize) {
        const batch = tasksToRun.slice(i, i + batchSize);
        const results = await Promise.all(batch.map(fetchResource));
        for (const r of results) {
          if (!r || !r.item) continue;
          filesToDownload.push(r.item);
          manifest.push({ type: r.item.category, path: r.item.relativePath, size: r.item.size, url: r.item.originalUrl });
          if (r.sourceMapUrl) {
            sourcemapTasks.push({ url: r.sourceMapUrl, category: 'sourcemaps', defaultExt: '.map', isBinary: false });
          }
        }
      }

      // Process discovered sourcemaps
      if (sourcemapTasks.length > 0) {
        const smBatch = sourcemapTasks.slice(0, 30);
        for (let i = 0; i < smBatch.length; i += batchSize) {
          const batch = smBatch.slice(i, i + batchSize);
          const results = await Promise.all(batch.map(fetchResource));
          for (const r of results) {
            if (!r || !r.item) continue;
            filesToDownload.push(r.item);
            manifest.push({ type: 'sourcemap', path: r.item.relativePath, size: r.item.size, url: r.item.originalUrl });
          }
        }
      }

      return {
        totalFiles: filesToDownload.length,
        files: filesToDownload,
        ...(policyBlocked.length ? { blocked: policyBlocked } : {}),
        manifest
      };
    }
    case 'MANAGE_COOKIES':
      return new Promise((resolve, reject) => {
        if (!chrome.cookies) return reject(new Error("Cookies permission not available."));
        const op = payload.operation;
        if (op === 'get_all') {
          const filter = {};
          if (payload.domain) filter.domain = payload.domain;
          if (payload.url) filter.url = payload.url;
          chrome.cookies.getAll(filter, (cookies) => {
            if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
            const visible = policyActive() ? cookies.filter((c) => policyUrlAllowed(c.domain, { cookie: true })) : cookies;
            resolve(visible.map(c => ({ name: c.name, value: c.value, domain: c.domain, path: c.path, secure: c.secure, httpOnly: c.httpOnly })));
          });
        } else if (op === 'get') {
          chrome.cookies.get({ url: payload.url, name: payload.name }, (cookie) => {
            if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
            resolve(cookie ? { name: cookie.name, value: cookie.value, domain: cookie.domain } : null);
          });
        } else if (op === 'set') {
          const details = {
            url: payload.url,
            name: payload.name,
            value: payload.value,
            domain: payload.domain,
            path: payload.path || '/',
            secure: payload.secure !== undefined ? payload.secure : false,
            httpOnly: payload.httpOnly !== undefined ? payload.httpOnly : false
          };
          chrome.cookies.set(details, (cookie) => {
            if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
            resolve(`Cookie '${payload.name}' set successfully.`);
          });
        } else if (op === 'remove') {
          chrome.cookies.remove({ url: payload.url, name: payload.name }, (details) => {
            if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
            resolve(`Cookie '${payload.name}' removed.`);
          });
        } else {
          reject(new Error(`Unknown cookie operation: ${op}`));
        }
      });
    case 'CAPTURE_SCREENSHOT':
      return await captureWithMasking(payload);
    case 'RELOAD_EXTENSION':
      saveAgentState(true);
      setTimeout(() => {
        chrome.runtime.reload();
      }, 150);
      return "Extension reloading initiated.";
    case 'SET_VIEWPORT_SIZE': {
      await agentStateReady;
      // Resize the window of the caller's tab (not whichever window is current), so
      // one agent never resizes another agent's window.
      let targetWindowId = null;
      try { targetWindowId = (await resolveTargetTab(payload, { updateSticky: false })).windowId; } catch (e) {}
      if (doNotDisturb && (targetWindowId == null || !agentWindows.has(targetWindowId))) {
        throw new Error('[USER_ACTIVE] Do-not-disturb: set_viewport_size would resize a window you share with the user. Open your tab with open_tab newWindow:true, then resize that window.');
      }
      return new Promise((resolve, reject) => {
        const withWindow = (cb) => targetWindowId != null ? cb({ id: targetWindowId }) : chrome.windows.getCurrent(cb);
        withWindow((win) => {
          if (!win) return reject(new Error("No active window"));
          chrome.windows.update(win.id, {
            width: payload.width,
            height: payload.height
          }, () => {
            if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
            else resolve(`Window resized to ${payload.width}x${payload.height}`);
          });
        });
      });
    }
    default:
      throw new Error(`Unknown action: ${action}`);
  }
}

// Runs page JS. Fast path = MAIN-world injection (content/injected.js). If the page's
// Content-Security-Policy blocks eval there, transparently fall back to the Chrome
// DevTools Protocol, which evaluates in the page context and is not subject to CSP.
// The MAIN-world run goes through chrome.scripting, so the result comes straight back
// over the extension's own channel. (The old route posted the script and its result
// through window.postMessage, where the page could read it and forge the answer.)
async function executeInMainWorld(payload) {
  const tab = await resolveTargetTab(payload);
  if (tab.url && /^(chrome|edge|devtools|chrome-extension):/i.test(tab.url) || (/^about:/i.test(tab.url || '') && !/^about:blank/i.test(tab.url))) {
    throw new Error('Cannot run scripts on browser-internal pages.');
  }
  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id, frameIds: [0] },
    world: 'MAIN',
    args: [String(payload.script || '')],
    func: async (code) => {
      try {
        const src = code.trim();
        let fn;
        if (/^\s*return\b/m.test(src)) {
          fn = new Function(`return (async () => { ${src}\n})()`);
        } else {
          try {
            // newline before ")" so a trailing // comment can't swallow it
            fn = new Function(`return (async () => { return (${src}\n); })()`);
          } catch (e) {
            if (e && e.name !== 'SyntaxError') throw e;
            // A statement list: a direct eval inside the function returns the value of
            // its last statement ("a = 1; a + 1" gives 2) and keeps var declarations
            // local. eval code can't use await, so scripts with await run as a body.
            fn = /\bawait\b/.test(src)
              ? new Function(`return (async () => { ${src}\n})()`)
              : new Function('__xdpSrc', 'return (async () => await eval(__xdpSrc))()').bind(null, src);
          }
        }
        const value = await fn();
        if (value === undefined) return { ok: true, value: null };
        // Plain JSON only survives the trip back. DOM nodes become "<tag#id.class>",
        // cycles "[Circular]", functions "[Function name]" (they used to come back as {}
        // or "[object Object]").
        const desc = (n) => n.nodeType === 1 ? `<${n.tagName.toLowerCase()}${n.id ? '#' + n.id : ''}${typeof n.className === 'string' && n.className.trim() ? '.' + n.className.trim().split(/\s+/).slice(0, 3).join('.') : ''}>` : n.nodeType === 3 ? `#text "${String(n.nodeValue).slice(0, 80)}"` : `[${n.nodeName}]`;
        // A cycle is an object that contains itself (an ancestor), not one seen twice.
        const plain = (v, stack) => {
          if (typeof v === 'function') return `[Function ${v.name || 'anonymous'}]`;
          if (typeof v === 'bigint') return v.toString() + 'n';
          if (typeof v === 'number' && !Number.isFinite(v)) return String(v);
          if (v === undefined || typeof v === 'symbol') return undefined;
          if (!v || typeof v !== 'object') return v;
          if (typeof Node !== 'undefined' && v instanceof Node) return desc(v);
          if (typeof Window !== 'undefined' && v instanceof Window) return '[Window]';
          if (stack.includes(v)) return '[Circular]';
          if (stack.length > 60) return '[Too deep]';
          if (typeof v.toJSON === 'function' && !(v instanceof Map) && !(v instanceof Set)) { try { return plain(v.toJSON(), stack); } catch (e) {} }
          const next = stack.concat([v]);
          if (typeof NodeList !== 'undefined' && (v instanceof NodeList || v instanceof HTMLCollection)) return [...v].slice(0, 1000).map(desc);
          if (v instanceof Map) return { '[Map]': [...v.entries()].slice(0, 1000).map((e) => [plain(e[0], next), plain(e[1], next)]) };
          if (v instanceof Set) return { '[Set]': [...v].slice(0, 1000).map((x) => plain(x, next)) };
          if (Array.isArray(v) || ArrayBuffer.isView(v)) return Array.from(v, (x) => { const r = plain(x, next); return r === undefined ? null : r; });
          const out = {};
          for (const k of Object.keys(v)) { const r = plain(v[k], next); if (r !== undefined) out[k] = r; }
          return out;
        };
        const pv = plain(value, []);
        return { ok: true, value: pv === undefined ? null : pv };
      } catch (e) {
        return { ok: false, error: String((e && (e.name === 'EvalError' ? 'EvalError: ' + e.message : e.message)) || e) };
      }
    }
  });
  const injection = Array.isArray(results) ? results[0] : null;
  const out = injection && injection.result;
  if (!out) return null;
  if (!out.ok) throw new Error(out.error);
  return out.value;
}

// chrome.userScripts (Chrome 135+, optional permission + the "Allow user scripts" switch
// on the extension's details page) injects a code string into the page world. The
// injected code is not eval, so the page's CSP does not block it, and it needs no
// debugger, so other extensions' frames in the tab do not matter either.
function userScriptsReady() {
  try { return !!(chrome.userScripts && typeof chrome.userScripts.execute === 'function'); } catch (e) { return false; }
}

async function executeViaUserScript(payload) {
  const tab = await resolveTargetTab(payload);
  const src = String(payload.script || '').trim();
  const hasReturn = /^\s*return\b/m.test(src);
  // Same expression-vs-statements handling as the in-page path; JSON round trip keeps
  // the result cloneable.
  const body = hasReturn ? src : `try { return (${src}\n); } catch (e) { if (!(e instanceof SyntaxError)) throw e; }`;
  const code = `(async () => {
    const __v = await (async () => { ${body}
    })();
    if (__v === undefined) return null;
    try { return JSON.parse(JSON.stringify(__v)); } catch (e) { return Object.prototype.toString.call(__v); }
  })()`;
  let results;
  try {
    results = await chrome.userScripts.execute({ target: { tabId: tab.id, frameIds: [0] }, js: [{ code }], world: 'MAIN', injectImmediately: true });
  } catch (e) {
    // A statement list (not an expression) is a syntax error in the try/return form.
    if (!hasReturn && /syntax/i.test(String(e && e.message))) {
      results = await chrome.userScripts.execute({ target: { tabId: tab.id, frameIds: [0] }, js: [{ code: `(async () => { ${src}\n })()` }], world: 'MAIN', injectImmediately: true });
    } else {
      throw e;
    }
  }
  const r = Array.isArray(results) ? results[0] : null;
  if (r && r.error) throw new Error(String(r.error));
  return r ? (r.result === undefined ? null : r.result) : null;
}

async function executeScriptWithFallback(payload) {
  try {
    return await executeInMainWorld(payload);
  } catch (err) {
    const msg = String((err && err.message) || err);
    // CSP eval blocks and Trusted Types (e.g. Gemini, ChatGPT, Hacker News) stop the
    // in-page path. Next: a user script (no eval, no debugger), then the DevTools protocol.
    if (/content security policy|unsafe-eval|evalerror|csp\b|trusted.?type|trusted.?script/i.test(msg)) {
      let usFailure = '';
      if (userScriptsReady()) {
        try { return await executeViaUserScript(payload); } catch (usErr) { usFailure = String((usErr && usErr.message) || usErr); }
      }
      try {
        return await evaluateViaDebugger(payload);
      } catch (dbgErr) {
        const d = String((dbgErr && dbgErr.message) || dbgErr);
        if (/chrome-extension:\/\/ URL of different extension|cannot attach|another debugger|attach timed out/i.test(d)) {
          const how = userScriptsReady()
            ? 'Close DevTools or disable that extension for this site'
            : 'Turn on "Script fallback for strict sites" in the XtraDevPilot popup (one click, then switch on "Allow user scripts" on the extension details page)';
          throw new Error(`[CSP_BLOCKED] This page's Content-Security-Policy blocks eval, and the DevTools fallback is not available here (${d}; another extension or DevTools holds this tab).${usFailure ? ` The user-script fallback failed too: ${usFailure}.` : ''} ${how}, or read the page with get_clean_dom_snapshot / extract_structured_data instead.`);
        }
        throw dbgErr;
      }
    }
    throw err;
  }
}

// =====================================================================
// Trusted input via the Chrome DevTools Protocol
// ---------------------------------------------------------------------
// Events made with element.dispatchEvent() are isTrusted:false, carry fake
// pointer ids (so setPointerCapture() throws) and skip browser hit-testing,
// which is why canvas apps (design editors, chess boards, maps) ignore them.
// CDP Input.* injects input at the browser input layer instead: real pointer
// ids, real hit-testing, isTrusted:true. Synthetic dispatch stays as the
// fallback whenever the debugger can't attach.
// =====================================================================
const DBG_IDLE_MS = 20000;        // keep the session warm between actions
const CURSOR_LEAD_MS = 110;       // let the overlay cursor glide before a click lands
// One debugger session PER TAB (Chrome allows several at once), so agents working in
// different tabs never detach each other. Capped; the least recently used is dropped.
const DBG_MAX_SESSIONS = 6;
const dbgSessions = new Map();    // tabId -> { attaching, idleTimer, dragData, lastUsed }
var automationStopped = false;    // mirrors stopState.stopped; checked inside long gestures
const inputChains = new Map();    // tabId -> Promise: input is serialized per tab, not globally

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The debuggee for a tab: { tabId } normally. Some extensions (e.g. Jam, password
// managers) put their own chrome-extension:// frame into pages, and Chrome then refuses a
// tab-level attach from any other extension. Attaching to the page target itself
// ({ targetId }) still works, so such tabs use that.
const debuggeeByTab = new Map();   // tabId -> { targetId }
const tabByTarget = new Map();     // targetId -> tabId
function debuggeeFor(tabId) { return debuggeeByTab.get(tabId) || { tabId }; }
function tabOfSource(src) {
  if (!src) return null;
  if (src.tabId != null) return src.tabId;
  return src.targetId != null && tabByTarget.has(src.targetId) ? tabByTarget.get(src.targetId) : null;
}
function pageTargetOf(tabId) {
  return new Promise((resolve) => chrome.debugger.getTargets((targets) => {
    const t = (targets || []).find((x) => x.tabId === tabId && x.type === 'page');
    resolve(t ? t.id : null);
  }));
}

function dbgRaw(tabId, method, params) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand(debuggeeFor(tabId), method, params || {}, (r) =>
      chrome.runtime.lastError ? reject(new Error(chrome.runtime.lastError.message)) : resolve(r));
  });
}

function dbgTouch(tabId) {
  const s = dbgSessions.get(tabId);
  if (!s) return;
  s.lastUsed = Date.now();
  clearTimeout(s.idleTimer);
  s.idleTimer = setTimeout(() => { dbgDetach(tabId); }, DBG_IDLE_MS);
}

// Drop our bookkeeping for a tab without talking to Chrome (tab closed / detached).
function dbgForget(tabId) {
  const s = dbgSessions.get(tabId);
  if (s) clearTimeout(s.idleTimer);
  dbgSessions.delete(tabId);
  const d = debuggeeByTab.get(tabId);
  if (d) { tabByTarget.delete(d.targetId); debuggeeByTab.delete(tabId); }
}

const dbgDetaching = new Map(); // tabId -> Promise of an in-flight detach
async function dbgDetach(tabId) {
  if (tabId == null || !dbgSessions.has(tabId)) return;
  dbgForget(tabId);
  const debuggee = debuggeeFor(tabId);
  const p = new Promise((res) => chrome.debugger.detach(debuggee, () => { void chrome.runtime.lastError; res(); }));
  dbgDetaching.set(tabId, p);
  try { await p; } finally { if (dbgDetaching.get(tabId) === p) dbgDetaching.delete(tabId); }
}

function dragDataOf(tabId) { const s = dbgSessions.get(tabId); return s ? s.dragData : null; }
function setDragData(tabId, v) { const s = dbgSessions.get(tabId); if (s) s.dragData = v; }

// Attach once per tab and reuse the session for every input, screenshot and
// CSP-fallback eval: one steady "debugging" banner instead of a flicker per action,
// and no attach round-trip on the hot path.
async function dbgEnsure(tabId) {
  const existing = dbgSessions.get(tabId);
  if (existing) {
    if (existing.attaching) await existing.attaching;
    dbgTouch(tabId);
    return;
  }
  // Reserve the slot and publish the in-flight attach synchronously, so concurrent
  // callers for this tab wait for it and the cap can't be exceeded.
  const sess = { attaching: null, idleTimer: null, dragData: null, lastUsed: Date.now() };
  dbgSessions.set(tabId, sess);
  const attachTo = (debuggee) => new Promise((res, rej) => {
    // Never wait forever on an attach (a hung attach used to block screenshots for 15 s).
    const timer = setTimeout(() => rej(new Error('debugger attach timed out')), 5000);
    chrome.debugger.attach(debuggee, '1.3', () => {
      clearTimeout(timer);
      const err = chrome.runtime.lastError;
      if (!err) return res();
      // A previous service-worker instance may still own the session: adopt it.
      if (/already attached/i.test(err.message)) {
        return new Promise((r2, j2) => chrome.debugger.sendCommand(debuggee, 'Runtime.evaluate', { expression: '1' }, () => chrome.runtime.lastError ? j2(new Error(err.message)) : r2()))
          .then(res, rej);
      }
      rej(new Error(err.message));
    });
  });
  const attachOnce = async () => {
    try {
      debuggeeByTab.delete(tabId);
      if (preferTargetAttach.has(tabId)) throw new Error('different extension (known for this tab)');
      await attachTo({ tabId });
    } catch (e) {
      if (!/different extension|chrome-extension:\/\//i.test(e.message)) throw e;
      // Another extension's frame is in this tab: attach to the page target instead.
      const targetId = await pageTargetOf(tabId);
      if (!targetId) throw e;
      await attachTo({ targetId });
      debuggeeByTab.set(tabId, { targetId });
      tabByTarget.set(targetId, tabId);
    }
  };
  sess.attaching = (async () => {
    if (dbgSessions.size > DBG_MAX_SESSIONS) {
      // Evict the least recently used session that is not mid-attach and has no input
      // in progress (detaching a tab mid-drag would leave its mouse button pressed).
      const victim = [...dbgSessions]
        .filter(([id, v]) => id !== tabId && !v.attaching && !inputChains.has(id))
        .sort((x, y) => x[1].lastUsed - y[1].lastUsed)[0];
      if (victim) await dbgDetach(victim[0]);
    }
    // A detach of this same tab may still be in flight; attaching now would race it.
    if (dbgDetaching.has(tabId)) await dbgDetaching.get(tabId);
    try {
      await attachOnce();
    } catch (e) {
      await sleep(150);              // the first attach right after a load can race; retry once
      await attachOnce().catch(() => { throw e; });
    }
  })();
  try {
    await sess.attaching;
  } catch (e) {
    if (dbgSessions.get(tabId) === sess) dbgSessions.delete(tabId);
    e.attachFailed = true;           // nothing was sent yet: safe to fall back to synthetic input
    throw e;
  } finally {
    sess.attaching = null;
  }
  if (dbgSessions.get(tabId) !== sess) {
    // The tab closed or was detached while we were attaching: re-register, so the
    // session is tracked and its idle timer eventually detaches it (no leak).
    dbgSessions.set(tabId, sess);
  }
  dbgTouch(tabId);
  // Several attaches can start together, when nothing is evictable yet. Enforce the
  // cap again once ours is done.
  while (dbgSessions.size > DBG_MAX_SESSIONS) {
    const victim = [...dbgSessions]
      .filter(([id, v]) => id !== tabId && !v.attaching && !inputChains.has(id))
      .sort((x, y) => x[1].lastUsed - y[1].lastUsed)[0];
    if (!victim) break;
    await dbgDetach(victim[0]);
  }
}

const preferTargetAttach = new Set(); // tabs where a tab-level session got refused mid-use
async function dbgSend(tabId, method, params) {
  await dbgEnsure(tabId);
  try {
    return await dbgRaw(tabId, method, params);
  } catch (e) {
    // Session went stale (navigation, DevTools took over): reattach once.
    if (/not attached|detached|no target/i.test(e.message)) {
      dbgForget(tabId);
      await dbgEnsure(tabId);
      return await dbgRaw(tabId, method, params);
    }
    // Another extension's frame appeared after we attached at tab level: switch this
    // tab to a page-target session and retry once.
    if (/different extension/i.test(e.message) && !debuggeeByTab.has(tabId)) {
      preferTargetAttach.add(tabId);
      await dbgDetach(tabId);
      await dbgEnsure(tabId);
      return await dbgRaw(tabId, method, params);
    }
    throw e;
  }
}

chrome.debugger.onDetach.addListener((src) => {
  const tabId = tabOfSource(src);
  if (tabId != null) dbgForget(tabId);
});

// Execution contexts seen per tab (only collected after Runtime.enable), used to aim
// Runtime.evaluate at the main frame's page world explicitly.
const execContextsByTab = new Map(); // tabId -> Map(contextId -> { frameId, isDefault })
chrome.debugger.onEvent.addListener((src, method, params) => {
  const tabId0 = tabOfSource(src);
  if (tabId0 != null && method === 'Runtime.executionContextCreated' && params && params.context) {
    const c = params.context;
    if (!execContextsByTab.has(tabId0)) execContextsByTab.set(tabId0, new Map());
    execContextsByTab.get(tabId0).set(c.id, { frameId: c.auxData && c.auxData.frameId, isDefault: !!(c.auxData && c.auxData.isDefault) });
  } else if (tabId0 != null && method === 'Runtime.executionContextDestroyed' && execContextsByTab.has(tabId0)) {
    execContextsByTab.get(tabId0).delete(params.executionContextId);
  } else if (tabId0 != null && method === 'Runtime.executionContextsCleared') {
    execContextsByTab.delete(tabId0);
  }
});

chrome.debugger.onEvent.addListener((src, method, params) => {
  // Fired when a trusted mouse drag starts a native HTML5 drag (draggable=true).
  const tabId = tabOfSource(src);
  if (method === 'Input.dragIntercepted' && tabId != null) {
    setDragData(tabId, params && params.data);
  }
});

// Serialize input sequences per tab so two commands can't interleave a press/release
// in the same tab, while agents in different tabs run in parallel.
function serializeInput(tabId, fn) {
  const prev = inputChains.get(tabId) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  inputChains.set(tabId, tail);
  tail.then(() => { if (inputChains.get(tabId) === tail) inputChains.delete(tabId); });
  return run;
}

// Fire-and-forget: move the in-page overlay cursor (purely visual).
// Which agent is driving input in each tab right now (for the cursor's colour/name).
const cursorAgentByTab = new Map();
// Background-input notes already sent, per tab, agent and note (see runInput decorate).
const inputNotesShown = new Set();
function moveCursor(tabId, x, y, state) {
  try {
    const msg = { action: 'CURSOR', x: Math.round(x), y: Math.round(y), state };
    if (cursorAgentByTab.has(tabId)) msg._agent = cursorAgentByTab.get(tabId);
    chrome.tabs.sendMessage(tabId, msg, () => { void chrome.runtime.lastError; });
  } catch (e) {}
}

function modifierMask(p = {}) {
  return (p.altKey ? 1 : 0) | (p.ctrlKey ? 2 : 0) | (p.metaKey ? 4 : 0) | (p.shiftKey ? 8 : 0);
}

const MOUSE_BUTTONS = { left: { name: 'left', mask: 1 }, right: { name: 'right', mask: 2 }, middle: { name: 'middle', mask: 4 } };

// `action` on the wire is the command name, so the mouse sub-action travels as
// `subAction` (or `mouseAction`). Older bridges drop it entirely; infer intent
// from the other fields and default to a harmless move, never a click.
function resolveMouseAction(p = {}) {
  const explicit = p.subAction || p.mouseAction;
  if (explicit) return String(explicit).toLowerCase();
  if (p.endX != null || p.endY != null || p.dropSelector) return 'drag';
  if (p.deltaX || p.deltaY) return 'scroll';
  return 'move';
}

const SPECIAL_KEYS = {
  Enter: { code: 'Enter', vk: 13, text: '\r' }, Tab: { code: 'Tab', vk: 9 }, Escape: { code: 'Escape', vk: 27 },
  Backspace: { code: 'Backspace', vk: 8 }, Delete: { code: 'Delete', vk: 46 }, Space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  ArrowUp: { code: 'ArrowUp', vk: 38 }, ArrowDown: { code: 'ArrowDown', vk: 40 }, ArrowLeft: { code: 'ArrowLeft', vk: 37 }, ArrowRight: { code: 'ArrowRight', vk: 39 },
  Home: { code: 'Home', vk: 36 }, End: { code: 'End', vk: 35 }, PageUp: { code: 'PageUp', vk: 33 }, PageDown: { code: 'PageDown', vk: 34 },
  Shift: { code: 'ShiftLeft', vk: 16 }, Control: { code: 'ControlLeft', vk: 17 }, Alt: { code: 'AltLeft', vk: 18 }, Meta: { code: 'MetaLeft', vk: 91 },
  Insert: { code: 'Insert', vk: 45 }
};

// Named keys accepted besides SPECIAL_KEYS (sent with their name as the key value).
const EXTRA_KEYS = new Set(['CapsLock', 'NumLock', 'ScrollLock', 'Pause', 'PrintScreen', 'ContextMenu']);

const IS_MAC = /mac/i.test((self.navigator && ((navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform)) || '');

function keyDescriptor(key, shift) {
  if (key === ' ') key = 'Space';
  if (SPECIAL_KEYS[key]) { const k = SPECIAL_KEYS[key]; return { key: k.key || key, code: k.code, vk: k.vk, text: k.text }; }
  const f = /^F([1-9]|1[0-2])$/.exec(key);
  if (f) return { key, code: key, vk: 111 + Number(f[1]) };
  if (key.length === 1) {
    const ch = key;
    if (/[a-z]/i.test(ch)) { const out = shift ? ch.toUpperCase() : ch; return { key: out, code: 'Key' + ch.toUpperCase(), vk: ch.toUpperCase().charCodeAt(0), text: out }; }
    if (/[0-9]/.test(ch)) return { key: ch, code: 'Digit' + ch, vk: ch.charCodeAt(0), text: ch };
    return { key: ch, code: '', vk: 0, text: ch };
  }
  return { key, code: key, vk: 0 };
}

// ---------------------------------------------------------------- keyboard
const MODIFIER_KEYS = [
  { flag: 'ctrlKey', key: 'Control', code: 'ControlLeft', vk: 17, bit: 2, label: 'Ctrl' },
  { flag: 'altKey', key: 'Alt', code: 'AltLeft', vk: 18, bit: 1, label: 'Alt' },
  { flag: 'shiftKey', key: 'Shift', code: 'ShiftLeft', vk: 16, bit: 8, label: 'Shift' },
  { flag: 'metaKey', key: 'Meta', code: 'MetaLeft', vk: 91, bit: 4, label: IS_MAC ? 'Cmd' : 'Win' }
];
const MOD_ALIASES = { ctrl: 'ctrlKey', control: 'ctrlKey', ctl: 'ctrlKey', alt: 'altKey', option: 'altKey', opt: 'altKey', shift: 'shiftKey', meta: 'metaKey', cmd: 'metaKey', command: 'metaKey', win: 'metaKey', super: 'metaKey' };
const KEY_ALIASES = { esc: 'Escape', return: 'Enter', del: 'Delete', spacebar: 'Space', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', pgup: 'PageUp', pgdn: 'PageDown', ins: 'Insert', plus: '+' };
for (const name of Object.keys(SPECIAL_KEYS)) KEY_ALIASES[name.toLowerCase()] = name;
// macOS doesn't map editing shortcuts in the renderer, so Cmd+A etc. carry the command.
const EDIT_COMMANDS = { a: 'selectAll', c: 'copy', x: 'cut', v: 'paste', z: 'undo', y: 'redo' };

function noFallbackError(msg) { return Object.assign(new Error(msg), { noFallback: true }); }
function hiddenError(e) { return Object.assign(new Error('tab did not accept input (hidden or busy): ' + e.message), { fallbackOk: true }); }

// "Ctrl+Shift+P", "Cmd+A", "Alt+F4", "Ctrl++", "Enter", "a" -> { key, ctrlKey, ... }
function parseChord(spec, base = {}) {
  const s = String(spec == null ? '' : spec);
  const out = { ctrlKey: !!base.ctrlKey, altKey: !!base.altKey, shiftKey: !!base.shiftKey, metaKey: !!base.metaKey, key: s };
  let parts;
  if (s.length > 1 && s.includes('+')) {
    parts = s.endsWith('++') ? s.slice(0, -2).split('+').concat('+') : s.split('+');
  } else {
    parts = [s];
  }
  const keyPart = parts.pop();
  for (const raw of parts) {
    const flag = MOD_ALIASES[raw.trim().toLowerCase()];
    if (!flag) throw noFallbackError(`Unknown modifier "${raw}" in "${s}" (use Ctrl, Alt, Shift, Meta/Cmd).`);
    out[flag] = true;
  }
  const k = keyPart.length === 1 ? keyPart : keyPart.trim();
  if (k.length === 1) {
    out.key = /[a-z]/i.test(k) ? (out.shiftKey ? k.toUpperCase() : k.toLowerCase()) : k;
  } else {
    out.key = KEY_ALIASES[k.toLowerCase()] || (/^f\d{1,2}$/i.test(k) ? k.toUpperCase() : k);
    if (!SPECIAL_KEYS[out.key] && !/^F([1-9]|1[0-2])$/.test(out.key) && !EXTRA_KEYS.has(out.key)) {
      throw noFallbackError(`Unknown key "${k}" in "${s}". Use a single character, or a key name such as Enter, Tab, Escape, Backspace, Delete, ArrowUp, Home, PageDown, Space, F1-F12.`);
    }
  }
  return out;
}

function chordLabel(c) {
  const mods = MODIFIER_KEYS.filter((m) => c[m.flag] && m.key !== c.key).map((m) => m.label);
  let k = c.key === ' ' ? 'Space' : c.key;
  if (k.length === 1) k = k.toUpperCase();
  return mods.concat(k).join(' + ');
}

// Fire-and-forget: show the keystroke HUD in the page.
function hud(tabId, label) {
  try {
    chrome.tabs.sendMessage(tabId, { action: 'KEYS_HUD', label: String(label).slice(0, 80) }, () => { void chrome.runtime.lastError; });
  } catch (e) {}
}

function modKeyEvent(m, type, mask) {
  return { type, key: m.key, code: m.code, windowsVirtualKeyCode: m.vk, nativeVirtualKeyCode: m.vk, modifiers: mask };
}

// Press a key (optionally with modifiers) the way a keyboard does: modifiers down,
// key down/up, modifiers up. The first event doubles as the hidden-tab probe.
async function cdpChord(tabId, chord) {
  const d = keyDescriptor(String(chord.key || 'Enter'), !!chord.shiftKey);
  const held = MODIFIER_KEYS.filter((m) => chord[m.flag] && m.key !== d.key);
  const send = (params, label) => timedSend(tabId, 'Input.dispatchKeyEvent', params, null, label);
  let first = true;
  const sendFirst = async (params, label) => {
    try { await send(params, label); } catch (e) { if (first) throw hiddenError(e); throw e; } finally { first = false; }
  };
  let mask = 0;
  const pressed = [];
  try {
    for (const m of held) {
      mask |= m.bit;
      await sendFirst(modKeyEvent(m, 'rawKeyDown', mask), 'key:mod-down');
      pressed.push(m);
    }
    const isChord = !!(chord.ctrlKey || chord.altKey || chord.metaKey);
    const base = { key: d.key, code: d.code, windowsVirtualKeyCode: d.vk, nativeVirtualKeyCode: d.vk, modifiers: mask };
    const down = d.text && !isChord ? { ...base, type: 'keyDown', text: d.text, unmodifiedText: d.text } : { ...base, type: 'rawKeyDown' };
    if (IS_MAC && chord.metaKey && !chord.altKey && !chord.ctrlKey && d.key.length === 1) {
      const cmd = EDIT_COMMANDS[d.key.toLowerCase()];
      if (cmd) down.commands = [cmd === 'undo' && chord.shiftKey ? 'redo' : cmd];
    }
    await sendFirst(down, 'key:down');
    await send({ ...base, type: 'keyUp' }, 'key:up');
  } finally {
    for (const m of pressed.reverse()) {
      mask &= ~m.bit;
      try { await send(modKeyEvent(m, 'keyUp', mask), 'key:mod-up'); } catch (e) {}
    }
  }
}

async function cdpKey(tabId, key, p = {}) {
  return cdpChord(tabId, parseChord(key, p));
}

// Hold modifier keys for the duration of a mouse gesture (shift-click, ctrl-drag...).
async function withHeldModifiers(tabId, p, fn) {
  const held = MODIFIER_KEYS.filter((m) => p[m.flag]);
  if (!held.length) return fn();
  const send = (params, label) => timedSend(tabId, 'Input.dispatchKeyEvent', params, null, label);
  let mask = 0;
  const pressed = [];
  try {
    for (const m of held) {
      mask |= m.bit;
      try { await send(modKeyEvent(m, 'rawKeyDown', mask), 'key:mod-down'); } catch (e) { if (!pressed.length) throw hiddenError(e); throw e; }
      pressed.push(m);
    }
    return await fn();
  } finally {
    for (const m of pressed.reverse()) {
      mask &= ~m.bit;
      try { await send(modKeyEvent(m, 'keyUp', mask), 'key:mod-up'); } catch (e) {}
    }
  }
}

const SHIFTED_CHARS = '~!@#$%^&*()_+{}|:"<>?';

// Human-like typing: one real key event per character with a jittered delay, so
// code editors, autocomplete boxes and keystroke listeners see actual typing.
async function cdpTypeKeystrokes(tabId, text, p = {}) {
  const base = p.delayMs != null ? Math.max(0, Number(p.delayMs)) : 35;
  let typed = 0;
  for (const ch of Array.from(String(text == null ? '' : text))) {
    if (automationStopped) break;
    if (ch === '\r') continue;
    if (ch === '\n') await cdpChord(tabId, { key: 'Enter' });
    else if (ch === '\t') await cdpChord(tabId, { key: 'Tab' });
    else if (/^[\x20-\x7e]$/.test(ch)) await cdpChord(tabId, { key: ch === ' ' ? 'Space' : ch, shiftKey: /[A-Z]/.test(ch) || SHIFTED_CHARS.includes(ch) });
    else await timedSend(tabId, 'Input.insertText', { text: ch }, null, 'insertText');   // emoji, accents, CJK
    typed++;
    if (base) await sleep(Math.max(0, base + (Math.random() * 2 - 1) * base * 0.4));
  }
  return typed;
}

// Bound a CDP call so a stalled input can never hang the bridge; record slow calls.
async function timedSend(tabId, method, params, trace, label, ms = 2500) {
  const t0 = Date.now();
  let timer;
  try {
    return await Promise.race([
      dbgSend(tabId, method, params),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`${label} timed out after ${ms}ms`)), ms); })
    ]);
  } finally {
    clearTimeout(timer);
    const dt = Date.now() - t0;
    if (trace && dt > 150) trace.push({ call: label, ms: dt });
  }
}

// ---------------------------------------------------------------- mouse
// Drag with real input. If o.measureEnd is given (drop target off-screen), hold
// the drag at the viewport edge and wheel-scroll until the target shows up.
async function cdpDrag(tabId, o) {
  const trace = [];
  const mouse = (params) => timedSend(tabId, 'Input.dispatchMouseEvent', params, trace, 'mouse:' + params.type);
  const dragEvt = (params) => timedSend(tabId, 'Input.dispatchDragEvent', params, trace, 'drag:' + params.type);
  const btn = MOUSE_BUTTONS[o.button] || MOUSE_BUTTONS.left;
  const modifiers = modifierMask(o);
  const steps = Math.max(5, parseInt(o.steps, 10) || 20);
  const stepDelay = o.stepDelayMs != null ? o.stepDelayMs : 16;    // ~one frame per step for rAF-driven apps
  const { x, y } = o;
  let endX = o.endX;
  let endY = o.endY;

  // Probe first: a hidden tab never acks input. Bail out before any button press.
  try { await mouse({ type: 'mouseMoved', x, y, modifiers }); } catch (e) { throw hiddenError(e); }

  setDragData(tabId, null);
  let intercepting = false;
  try { await dbgSend(tabId, 'Input.setInterceptDrags', { enabled: true }); intercepting = true; } catch (e) {}

  let html5 = null;
  let aborted = false;
  let scrolls = 0;
  let curX = x;
  let curY = y;
  const moveTo = async (cx, cy) => {
    if (html5) {
      await dragEvt({ type: 'dragOver', x: cx, y: cy, data: html5, modifiers });
    } else {
      await mouse({ type: 'mouseMoved', x: cx, y: cy, button: btn.name, buttons: btn.mask, modifiers });
      // The element was draggable=true: Chrome handed us its native drag payload.
      if (dragDataOf(tabId)) {
        html5 = dragDataOf(tabId);
        await dragEvt({ type: 'dragEnter', x: cx, y: cy, data: html5, modifiers });
      }
    }
    curX = cx;
    curY = cy;
  };
  const glide = async (tx, ty, n) => {
    const sx = curX;
    const sy = curY;
    for (let i = 1; i <= n; i++) {
      if (automationStopped) { aborted = true; return; }
      const cx = sx + (tx - sx) * i / n;
      const cy = sy + (ty - sy) * i / n;
      await moveTo(cx, cy);
      if (i % 2 === 0 || i === n) moveCursor(tabId, cx, cy, 'drag');
      if (stepDelay) await sleep(stepDelay);
    }
  };

  try {
    moveCursor(tabId, x, y, 'drag');
    await mouse({ type: 'mousePressed', x, y, button: btn.name, buttons: btn.mask, clickCount: 1, modifiers });
    await sleep(40);
    if (o.measureEnd && o.vp) {
      const vw = o.vp.w;
      const vh = o.vp.h;
      await glide(x + 6, y + 6, 3);              // arm the drag past libraries' movement threshold
      let target = null;
      for (let i = 0; i < 40 && !aborted; i++) {
        const m = await o.measureEnd();
        if (m && m.inView) { target = m; break; }
        const my = m ? m.y : vh + 1;           // not rendered yet (virtualized list): keep going down
        const mx = m ? m.x : curX;
        const dirY = my >= vh ? 1 : (my < 0 ? -1 : 0);
        const dirX = mx >= vw ? 1 : (mx < 0 ? -1 : 0);
        const ex = dirX > 0 ? vw - 8 : dirX < 0 ? 8 : Math.min(Math.max(curX, 8), vw - 8);
        const ey = dirY > 0 ? vh - 8 : dirY < 0 ? 8 : Math.min(Math.max(curY, 8), vh - 8);
        await glide(ex, ey, 3);
        await mouse({ type: 'mouseWheel', x: ex, y: ey, deltaX: dirX * Math.round(vw * 0.85), deltaY: dirY * Math.round(vh * 0.85), buttons: btn.mask, modifiers });
        scrolls++;
        await sleep(110);
      }
      if (!target && !aborted) throw noFallbackError('Drop target never scrolled into view while dragging.');
      // Wheel scrolling is animated: wait until the target stops moving before aiming.
      for (let k = 0; target && k < 8 && !aborted; k++) {
        await sleep(70);
        const m2 = await o.measureEnd();
        if (!m2 || !m2.inView) break;
        const still = Math.abs(m2.x - target.x) < 2 && Math.abs(m2.y - target.y) < 2;
        target = m2;
        if (still) break;
      }
      if (target) { endX = target.x; endY = target.y; }
    }
    if (!aborted) await glide(endX, endY, steps);
    // Last check before letting go: if the page still shifted, correct the aim.
    if (!aborted && o.measureEnd) {
      const fin = await o.measureEnd();
      if (fin && fin.inView && (Math.abs(fin.x - curX) > 3 || Math.abs(fin.y - curY) > 3)) {
        endX = fin.x; endY = fin.y;
        await glide(endX, endY, 4);
      }
    }
    if (html5) {
      await dragEvt({ type: aborted ? 'dragCancel' : 'drop', x: aborted ? x : endX, y: aborted ? y : endY, data: html5, modifiers });
    }
  } finally {
    // Always release the button, even on error or Stop, so the page isn't left mid-drag.
    try { await mouse({ type: 'mouseReleased', x: curX, y: curY, button: btn.name, buttons: 0, clickCount: 1, modifiers }); } catch (e) {}
    moveCursor(tabId, curX, curY, 'release');
    if (intercepting) { try { await timedSend(tabId, 'Input.setInterceptDrags', { enabled: false }, trace, 'interceptOff'); } catch (e) {} }
    setDragData(tabId, null);
  }
  const out = { status: aborted ? 'drag_aborted_by_user' : 'dragged', dragMode: html5 ? 'html5-dnd' : 'pointer', steps, end: { x: Math.round(endX), y: Math.round(endY) } };
  if (scrolls) out.autoScrolls = scrolls;
  if (!intercepting) out.html5Interception = false;
  if (trace.length) out.slowCalls = trace;
  return out;
}

async function cdpClick(tabId, x, y, p = {}, clicks = 1) {
  const mouse = (params) => timedSend(tabId, 'Input.dispatchMouseEvent', params, null, 'mouse:' + params.type);
  const btn = MOUSE_BUTTONS[p.button] || MOUSE_BUTTONS.left;
  const modifiers = modifierMask(p);
  moveCursor(tabId, x, y, 'move');
  try { await mouse({ type: 'mouseMoved', x, y, modifiers }); } catch (e) { throw hiddenError(e); }
  await sleep(CURSOR_LEAD_MS);
  moveCursor(tabId, x, y, clicks > 1 ? 'dblclick' : 'click');
  for (let c = 1; c <= clicks; c++) {
    await mouse({ type: 'mousePressed', x, y, button: btn.name, buttons: btn.mask, clickCount: c, modifiers });
    await mouse({ type: 'mouseReleased', x, y, button: btn.name, buttons: 0, clickCount: c, modifiers });
  }
}

// Press and hold (context menus on canvas apps, press-and-hold buttons).
async function cdpLongPress(tabId, x, y, p = {}) {
  const mouse = (params) => timedSend(tabId, 'Input.dispatchMouseEvent', params, null, 'mouse:' + params.type);
  const btn = MOUSE_BUTTONS[p.button] || MOUSE_BUTTONS.left;
  const modifiers = modifierMask(p);
  const holdMs = Math.min(Math.max(parseInt(p.holdMs, 10) || 800, 50), 10000);
  moveCursor(tabId, x, y, 'move');
  try { await mouse({ type: 'mouseMoved', x, y, modifiers }); } catch (e) { throw hiddenError(e); }
  await sleep(CURSOR_LEAD_MS);
  moveCursor(tabId, x, y, 'drag');
  await mouse({ type: 'mousePressed', x, y, button: btn.name, buttons: btn.mask, clickCount: 1, modifiers });
  try {
    await sleep(holdMs);
  } finally {
    try { await mouse({ type: 'mouseReleased', x, y, button: btn.name, buttons: 0, clickCount: 1, modifiers }); } catch (e) {}
    moveCursor(tabId, x, y, 'release');
  }
  return holdMs;
}

// Catmull-Rom spline through the points (or straight segments), sampled evenly.
function samplePath(pts, seg, smooth) {
  const out = [pts[0].slice()];
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    for (let s = 1; s <= seg; s++) {
      const t = s / seg;
      if (!smooth) { out.push([p1[0] + (p2[0] - p1[0]) * t, p1[1] + (p2[1] - p1[1]) * t]); continue; }
      const t2 = t * t;
      const t3 = t2 * t;
      const f = (a, b, c, d) => 0.5 * ((2 * b) + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
      out.push([f(p0[0], p1[0], p2[0], p3[0]), f(p0[1], p1[1], p2[1], p3[1])]);
    }
  }
  return out;
}

function normalizePoints(raw) {
  if (!Array.isArray(raw) || raw.length < 2) throw noFallbackError('path needs a "points" array with at least 2 points, e.g. [[100,100],[200,150]].');
  return raw.map((pt, i) => {
    const xy = Array.isArray(pt) ? pt : (pt && typeof pt === 'object' ? [pt.x, pt.y] : null);
    if (!xy || !Number.isFinite(Number(xy[0])) || !Number.isFinite(Number(xy[1]))) throw noFallbackError(`points[${i}] is not an [x, y] pair.`);
    return [Number(xy[0]), Number(xy[1])];
  });
}

// Freehand stroke: press, follow a (smoothed) polyline, release. Signatures, pen
// tools, whiteboards, curved sliders. hold:false just moves along the path.
async function cdpPath(tabId, pts, p = {}) {
  const mouse = (params) => timedSend(tabId, 'Input.dispatchMouseEvent', params, null, 'mouse:' + params.type);
  const btn = MOUSE_BUTTONS[p.button] || MOUSE_BUTTONS.left;
  const modifiers = modifierMask(p);
  const hold = p.hold !== false;
  const smooth = p.smooth !== false && pts.length > 2;
  const seg = Math.min(Math.max(parseInt(p.steps, 10) || 8, 1), 60);
  const stepDelay = p.stepDelayMs != null ? p.stepDelayMs : 12;
  const vp = p._viewport;
  const clamp = (v, max) => (max ? Math.min(Math.max(v, 0), max - 1) : v);
  const samples = samplePath(pts, seg, smooth).map(([sx, sy]) => [Math.round(clamp(sx, vp && vp.w)), Math.round(clamp(sy, vp && vp.h))]);
  const [x0, y0] = samples[0];
  moveCursor(tabId, x0, y0, 'move');
  try { await mouse({ type: 'mouseMoved', x: x0, y: y0, modifiers }); } catch (e) { throw hiddenError(e); }
  await sleep(CURSOR_LEAD_MS);
  let last = samples[0];
  let aborted = false;
  if (hold) await mouse({ type: 'mousePressed', x: x0, y: y0, button: btn.name, buttons: btn.mask, clickCount: 1, modifiers });
  try {
    for (let k = 1; k < samples.length; k++) {
      if (automationStopped) { aborted = true; break; }
      const [sx, sy] = samples[k];
      await mouse(hold ? { type: 'mouseMoved', x: sx, y: sy, button: btn.name, buttons: btn.mask, modifiers } : { type: 'mouseMoved', x: sx, y: sy, modifiers });
      last = samples[k];
      if (k % 2 === 0 || k === samples.length - 1) moveCursor(tabId, sx, sy, hold ? 'drag' : 'move');
      if (stepDelay) await sleep(stepDelay);
    }
  } finally {
    if (hold) {
      try { await mouse({ type: 'mouseReleased', x: last[0], y: last[1], button: btn.name, buttons: 0, clickCount: 1, modifiers }); } catch (e) {}
      moveCursor(tabId, last[0], last[1], 'release');
    }
  }
  return { status: aborted ? 'path_aborted_by_user' : 'path_drawn', points: pts.length, samples: samples.length, smooth, hold };
}

// ---------------------------------------------------------------- touch
// Real touch input (tap, double tap, long press, swipe, pinch). Touch emulation is
// switched on only for the gesture so desktop sites that check for touch support
// respond, then restored.
async function cdpTouch(tabId, kind, p) {
  const send = (type, touchPoints) => timedSend(tabId, 'Input.dispatchTouchEvent', { type, touchPoints, modifiers: 0 }, null, 'touch:' + type);
  const tp = (tx, ty, id) => ({ x: Math.round(tx), y: Math.round(ty), radiusX: 2, radiusY: 2, force: 1, id });
  const steps = Math.min(Math.max(parseInt(p.steps, 10) || 12, 2), 80);
  const stepDelay = p.stepDelayMs != null ? p.stepDelayMs : 16;
  const { x, y } = p;
  let emulated = false;
  if (p.emulateTouch !== false) {
    try { await dbgSend(tabId, 'Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }); emulated = true; await sleep(40); } catch (e) {}
  }
  let first = true;
  const start = async (pts) => {
    try { await send('touchStart', pts); } catch (e) { if (first) throw hiddenError(e); throw e; } finally { first = false; }
  };
  let touching = false;
  try {
    if (kind === 'tap' || kind === 'doubletap') {
      const n = kind === 'doubletap' ? 2 : 1;
      for (let i = 0; i < n; i++) {
        moveCursor(tabId, x, y, 'click');
        await start([tp(x, y, 0)]); touching = true;
        await sleep(45);
        await send('touchEnd', []); touching = false;
        if (i < n - 1) await sleep(110);
      }
      return { status: kind === 'tap' ? 'tapped' : 'double_tapped', x, y };
    }
    if (kind === 'longpress') {
      const holdMs = Math.min(Math.max(parseInt(p.holdMs, 10) || 800, 50), 10000);
      moveCursor(tabId, x, y, 'drag');
      await start([tp(x, y, 0)]); touching = true;
      await sleep(holdMs);
      await send('touchEnd', []); touching = false;
      moveCursor(tabId, x, y, 'release');
      return { status: 'long_pressed', x, y, holdMs };
    }
    if (kind === 'swipe') {
      const ex = p.endX;
      const ey = p.endY;
      if (ex == null || ey == null) throw noFallbackError('swipe needs endX/endY.');
      moveCursor(tabId, x, y, 'drag');
      await start([tp(x, y, 0)]); touching = true;
      for (let i = 1; i <= steps; i++) {
        const cx = x + (ex - x) * i / steps;
        const cy = y + (ey - y) * i / steps;
        await send('touchMove', [tp(cx, cy, 0)]);
        if (i % 2 === 0 || i === steps) moveCursor(tabId, cx, cy, 'drag');
        if (stepDelay) await sleep(stepDelay);
      }
      await send('touchEnd', []); touching = false;
      moveCursor(tabId, ex, ey, 'release');
      return { status: 'swiped', start: { x, y }, end: { x: ex, y: ey }, steps };
    }
    if (kind === 'pinch') {
      const scale = Number(p.scale) > 0 ? Number(p.scale) : 2;
      const d0 = Number(p.distance) > 10 ? Number(p.distance) : 120;
      const d1 = d0 * scale;
      const at = (d) => [tp(x - d / 2, y, 0), tp(x + d / 2, y, 1)];
      moveCursor(tabId, x, y, 'drag');
      await start(at(d0)); touching = true;
      for (let i = 1; i <= steps; i++) {
        await send('touchMove', at(d0 + (d1 - d0) * i / steps));
        if (stepDelay) await sleep(stepDelay);
      }
      await send('touchEnd', []); touching = false;
      moveCursor(tabId, x, y, 'release');
      return { status: scale >= 1 ? 'pinched_out' : 'pinched_in', center: { x, y }, scale, fromDistance: d0, toDistance: Math.round(d1) };
    }
    throw noFallbackError(`Unknown touch action: ${kind} (use tap, doubletap, longpress, swipe, pinch).`);
  } finally {
    if (touching) { try { await send('touchCancel', []); } catch (e) {} }
    if (emulated && !p.keepTouchEmulation) {
      try { await dbgSend(tabId, 'Emulation.setTouchEmulationEnabled', { enabled: false }); } catch (e) {}
    }
  }
}

// Ask the page-side helpers. Tabs opened before an extension update keep running
// the old content script, which ignores these messages (the port just closes).
// Treat that as "fall back to synthetic" rather than an error.
async function askHelper(action, payload) {
  try {
    return await askContentScript(action, payload);
  } catch (e) {
    if (/port closed|receiving end does not exist|could not establish connection/i.test(String(e && e.message))) {
      throw Object.assign(new Error('this page runs an outdated DevPilot content script; reload the page to enable trusted input'), { fallbackOk: true });
    }
    throw e;
  }
}

// --- trusted handlers (each returns the same shape as its synthetic twin) ---
const TRUSTED_ONLY_MOUSE = new Set(['tripleclick', 'longpress', 'path']);

async function trustedMouseAction(tab, p) {
  const kind = resolveMouseAction(p);
  if (kind === 'path') {
    const pts = normalizePoints(p.points);
    pts.forEach(([px, py], i) => assertInViewport(p, Math.round(px), Math.round(py), `Path point ${i}`));
    return { ...(await withHeldModifiers(tab.id, p, () => cdpPath(tab.id, pts, p))), inputMode: 'trusted' };
  }
  let { x, y, endX, endY } = p;
  let measureEnd = null;
  if (p.selector || p.dropSelector || x == null || y == null) {
    const autoScroll = kind === 'drag' && !!p.dropSelector && p.autoScroll !== false && !!p._viewport;
    const pt = await askHelper('RESOLVE_POINT', { selector: p.selector, dropSelector: p.dropSelector, dropNoScroll: autoScroll, dropOptional: autoScroll, timeoutMs: p.timeoutMs, tabId: tab.id });
    if (pt) {
      if (x == null || y == null) { x = pt.x; y = pt.y; }
      if (pt.endX != null) { endX = pt.endX; endY = pt.endY; }
      if (autoScroll && (pt.endMissing || pt.endInView === false)) {
        measureEnd = async () => {
          const m = await askHelper('RESOLVE_POINT', { dropSelector: p.dropSelector, dropNoScroll: true, dropOptional: true, timeoutMs: 0, tabId: tab.id });
          return m && m.endX != null ? { x: m.endX, y: m.endY, inView: !!m.endInView } : null;
        };
      }
    }
  }
  if (x == null || y == null) throw noFallbackError('mouse_action needs x/y coordinates or a selector.');
  x = Math.round(x); y = Math.round(y);
  const modifiers = modifierMask(p);
  assertInViewport(p, x, y, kind === 'drag' ? 'Drag start' : 'Point');

  if (kind === 'move' || kind === 'hover') {
    moveCursor(tab.id, x, y, 'move');
    await timedSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers }, null, 'mouse:mouseMoved');
    if (kind === 'hover') {
      const dwellMs = Math.min(Math.max(parseInt(p.dwellMs, 10) || 600, 0), 10000);
      if (dwellMs) await sleep(dwellMs);
      return { status: 'hovered', x, y, dwellMs, inputMode: 'trusted' };
    }
    return { status: 'moved', x, y, inputMode: 'trusted' };
  }
  if (kind === 'click' || kind === 'dblclick' || kind === 'tripleclick') {
    const clicks = kind === 'tripleclick' ? 3 : kind === 'dblclick' ? 2 : 1;
    await withHeldModifiers(tab.id, p, () => cdpClick(tab.id, x, y, p, clicks));
    return { status: { 1: 'clicked', 2: 'double_clicked', 3: 'triple_clicked' }[clicks], button: p.button || 'left', x, y, modifiers: chordLabelMods(p), inputMode: 'trusted' };
  }
  if (kind === 'longpress') {
    const held = await withHeldModifiers(tab.id, p, () => cdpLongPress(tab.id, x, y, p));
    return { status: 'long_pressed', x, y, holdMs: held, inputMode: 'trusted' };
  }
  if (kind === 'scroll') {
    moveCursor(tab.id, x, y, 'move');
    await timedSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: p.deltaX || 0, deltaY: p.deltaY || 0, modifiers }, null, 'mouse:mouseWheel');
    return { status: 'scrolled', deltaX: p.deltaX || 0, deltaY: p.deltaY || 0, inputMode: 'trusted' };
  }
  if (kind === 'drag') {
    if (!measureEnd) {
      if (endX == null || endY == null) { endX = x + 100; endY = y + 100; }
      endX = Math.round(endX); endY = Math.round(endY);
      assertInViewport(p, endX, endY, 'Drag end');
    }
    const r = await withHeldModifiers(tab.id, p, () => cdpDrag(tab.id, { ...p, x, y, endX, endY, measureEnd, vp: p._viewport }));
    return { ...r, start: { x, y }, inputMode: 'trusted' };
  }
  throw noFallbackError(`Unknown mouse action: ${kind}`);
}

function chordLabelMods(p) {
  const mods = MODIFIER_KEYS.filter((m) => p[m.flag]).map((m) => m.label);
  return mods.length ? mods.join('+') : undefined;
}

async function trustedClickElement(tab, p) {
  const pt = await askHelper('RESOLVE_POINT', { selector: p.selector, timeoutMs: p.timeoutMs, tabId: tab.id });
  // If something covers the element, a real click would land on the cover; keep
  // the old behaviour (dispatch straight on the element) for that case.
  if (!pt || pt.occluded || !pt.w || !pt.h) {
    throw Object.assign(new Error(pt && pt.occluded ? `element is covered by <${pt.occludedBy}>` : 'element has no visible box'), { fallbackOk: true });
  }
  const clicks = Math.min(Math.max(parseInt(p.clicks, 10) || 1, 1), 3);
  await withHeldModifiers(tab.id, p, () => cdpClick(tab.id, pt.x, pt.y, p, clicks));
  return `Element ${p.selector} clicked successfully (trusted input${chordLabelMods(p) ? ', ' + chordLabelMods(p) : ''}).`;
}

async function trustedPressKey(tab, p) {
  const chord = parseChord(p.key || 'Enter', p);
  if (p.selector) await askHelper('FOCUS_ELEMENT', { selector: p.selector, timeoutMs: p.timeoutMs, tabId: tab.id });
  hud(tab.id, chordLabel(chord));
  await cdpChord(tab.id, chord);
  return `Key '${chordLabel(chord)}' pressed successfully (trusted input).`;
}

async function trustedPressKeys(tab, p) {
  const keys = Array.isArray(p.keys) ? p.keys.map(String) : String(p.keys || '').split(',').map((k) => k.trim()).filter(Boolean);
  if (!keys.length) throw noFallbackError('press_keys needs a non-empty "keys" array, e.g. ["Ctrl+A", "Delete"].');
  const chords = keys.map((k) => parseChord(k));          // validate everything before pressing anything
  if (p.selector) await askHelper('FOCUS_ELEMENT', { selector: p.selector, timeoutMs: p.timeoutMs, tabId: tab.id });
  const delay = p.delayMs != null ? Math.max(0, Number(p.delayMs)) : 60;
  const pressed = [];
  for (const c of chords) {
    if (automationStopped) break;
    hud(tab.id, chordLabel(c));
    await cdpChord(tab.id, c);
    pressed.push(chordLabel(c));
    if (delay) await sleep(delay);
  }
  return { status: pressed.length === chords.length ? 'pressed' : 'stopped_by_user', keys: pressed, inputMode: 'trusted' };
}

async function trustedTypeText(tab, p) {
  const f = await askHelper('FOCUS_ELEMENT', { selector: p.selector, timeoutMs: p.timeoutMs, selectAll: !p.append, tabId: tab.id });
  if (f && f.x != null) moveCursor(tab.id, f.x, f.y, 'click');
  const text = String(p.text == null ? '' : p.text);
  hud(tab.id, '⌨ ' + (text.length > 40 ? text.slice(0, 40) + '…' : text));
  if (p.keystrokes) {
    const typed = await cdpTypeKeystrokes(tab.id, text, p);
    return `Typed ${typed} keystrokes into ${p.selector || 'activeElement'} (trusted input).`;
  }
  await timedSend(tab.id, 'Input.insertText', { text }, null, 'insertText'); // replaces the selection
  return `Typed text into ${p.selector || 'activeElement'} (trusted input).`;
}

async function trustedTouch(tab, p) {
  const kind = String(p.subAction || p.touchAction || 'tap').toLowerCase();
  let { x, y, endX, endY } = p;
  if (p.selector || x == null || y == null) {
    const pt = await askHelper('RESOLVE_POINT', { selector: p.selector, dropSelector: p.dropSelector, timeoutMs: p.timeoutMs, tabId: tab.id });
    if (pt) {
      if (x == null || y == null) { x = pt.x; y = pt.y; }
      if (pt.endX != null) { endX = pt.endX; endY = pt.endY; }
    }
  }
  if (x == null || y == null) throw noFallbackError('touch_action needs x/y coordinates or a selector.');
  x = Math.round(x); y = Math.round(y);
  assertInViewport(p, x, y, 'Touch point');
  if (kind === 'swipe' && endX != null && endY != null) { endX = Math.round(endX); endY = Math.round(endY); assertInViewport(p, endX, endY, 'Swipe end'); }
  const r = await cdpTouch(tab.id, kind, { ...p, x, y, endX, endY });
  return { ...r, inputMode: 'trusted' };
}

const TRUSTED_HANDLERS = {
  MOUSE_ACTION: trustedMouseAction,
  CLICK_ELEMENT: trustedClickElement,
  PRESS_KEY: trustedPressKey,
  PRESS_KEYS: trustedPressKeys,
  TYPE_TEXT: trustedTypeText,
  TOUCH_ACTION: trustedTouch
};

// Actions that only exist as real input (no synthetic twin to fall back to).
function isTrustedOnly(action, payload) {
  if (action === 'PRESS_KEYS' || action === 'TOUCH_ACTION') return true;
  if (action === 'TYPE_TEXT' && payload.keystrokes) return true;
  if (action === 'MOUSE_ACTION' && TRUSTED_ONLY_MOUSE.has(resolveMouseAction(payload))) return true;
  return false;
}

// Trusted by default for mouse/click/key; type_text stays on the React-safe
// synthetic path unless trusted:true or keystrokes:true. trusted:false forces the
// old path (where one exists).
async function runInput(action, payload = {}) {
  // Reject unknown keys before any path runs (the synthetic path never parsed them and
  // reported "pressed successfully" for "NotAKey").
  if (action === 'PRESS_KEY') parseChord(payload.key || 'Enter', payload);
  if (action === 'PRESS_KEYS') {
    const ks = Array.isArray(payload.keys) ? payload.keys.map(String) : String(payload.keys || '').split(',').map((k) => k.trim()).filter(Boolean);
    if (!ks.length) throw noFallbackError('press_keys needs at least one key.');
    ks.forEach((k) => parseChord(k));
  }
  const trustedOnly = isTrustedOnly(action, payload);
  const wantTrusted = trustedOnly || (action === 'TYPE_TEXT' ? payload.trusted === true : payload.trusted !== false);
  const mouseKind = action === 'MOUSE_ACTION' ? resolveMouseAction(payload) : null;
  const synthPayload = action === 'MOUSE_ACTION' ? { ...payload, subAction: mouseKind === 'hover' ? 'move' : mouseKind } : payload;
  if (!wantTrusted) return askContentScript(action, synthPayload);

  const tab = await resolveTargetTab(payload);
  // The long explanation of why synthetic input was used is sent once per tab and
  // agent; after that inputMode alone says it (agents click background tabs all day).
  const decorate = (res, mode, note) => {
    const seenKey = tab.id + '|' + agentKey(payload) + '|' + note;
    const first = !inputNotesShown.has(seenKey);
    if (first) { inputNotesShown.add(seenKey); if (inputNotesShown.size > 500) inputNotesShown.clear(); }
    if (res && typeof res === 'object' && !Array.isArray(res)) return first ? { ...res, inputMode: mode, note } : { ...res, inputMode: mode };
    return typeof res === 'string' ? res + ' [' + mode + (first ? ': ' + note : '') + ']' : res;
  };

  // Chrome never acknowledges real input sent to a hidden tab (it would just hang),
  // and we don't steal focus unless the caller opts in with focusTab:true.
  const state = await pageState(tab.id);
  const visible = state ? state.visible : null;
  if (visible === false) {
    if (payload.focusTab && !doNotDisturb) {
      await bringTabToFront(tab);
      const fresh = await pageState(tab.id);
      if (fresh) Object.assign(state, fresh);
    } else {
      // Keys and keystroke typing have synthetic twins, so background tabs (the normal
      // case with Do not disturb) still work: chords become key events, keystroke
      // typing becomes a value set.
      if (action === 'PRESS_KEYS') {
        const pressed = [];
        for (const chord of (Array.isArray(payload.keys) ? payload.keys : [payload.keys]).filter(Boolean)) {
          const parts = String(chord).split('+').map((x) => x.trim()).filter(Boolean);
          const key = parts.length > 1 ? parts[parts.length - 1] : String(chord);
          const mods = parts.slice(0, -1).map((m) => m.toLowerCase());
          await askContentScript('PRESS_KEY', {
            ...payload, tabId: tab.id, key, selector: payload.selector,
            ctrlKey: mods.includes('ctrl') || mods.includes('control'), shiftKey: mods.includes('shift'),
            altKey: mods.includes('alt') || mods.includes('option'), metaKey: mods.includes('meta') || mods.includes('cmd') || mods.includes('command')
          });
          pressed.push(String(chord));
          if (payload.delayMs) await sleep(Math.min(Number(payload.delayMs) || 0, 2000));
        }
        return decorate({ status: 'pressed', keys: pressed }, 'synthetic-hidden-tab', 'the tab is in the background, so synthetic key events were used');
      }
      if (action === 'TYPE_TEXT' && payload.keystrokes) {
        const res = await askContentScript('TYPE_TEXT', { ...payload, keystrokes: false, trusted: false, tabId: tab.id });
        return decorate(res, 'synthetic-hidden-tab', 'the tab is in the background, so the text was set directly instead of typed key by key');
      }
      // Drags crawl in hidden tabs (timer throttling) and trusted-only gestures have
      // no synthetic twin, so fail fast instead of hanging until the bridge times out.
      if (trustedOnly || mouseKind === 'drag') {
        throw new Error(doNotDisturb
          ? 'Tab is hidden: Chrome only delivers real input to a visible tab, and Do-not-disturb will not bring it to front. Open it with open_tab newWindow:true and keep that window visible.'
          : 'Tab is hidden: Chrome only delivers real input to a visible tab. Bring the tab to front or pass focusTab:true.');
      }
      const res = await askContentScript(action, { ...synthPayload, tabId: tab.id });
      return decorate(res, 'synthetic-hidden-tab', doNotDisturb
        ? 'the tab is not visible and Do-not-disturb keeps it in the background, so synthetic events were used (canvas apps may ignore them). For real input, open the tab with open_tab newWindow:true and keep that window visible.'
        : 'the tab is not visible, so real input cannot be delivered; used synthetic events (canvas apps may ignore them). Pass focusTab:true to bring it to front and use trusted input.');
    }
  }

  try {
    const viewport = state && state.vw ? { w: state.vw, h: state.vh } : null;
    return await serializeInput(tab.id, () => {
      if (payload._agent !== undefined) cursorAgentByTab.set(tab.id, payload._agent); else cursorAgentByTab.delete(tab.id);
      return TRUSTED_HANDLERS[action](tab, { ...payload, _viewport: viewport });
    });
  } catch (err) {
    const msg = String((err && err.message) || err);
    // A stall mid-gesture almost always means another window covered Chrome, which
    // stops input delivery. Say so plainly instead of a bare timeout.
    if (/timed out/i.test(msg) && !(err && err.fallbackOk)) {
      const st = await pageState(tab.id);
      if (st && st.visible === false) {
        throw new Error('Tab is not visible: it became hidden during the action (another window covered Chrome), so Chrome stopped delivering input. The gesture was cancelled safely and the mouse button released. Keep Chrome visible (e.g. side by side) and retry.');
      }
    }
    // Only fall back when no trusted input was sent (debugger unavailable, target
    // covered, or the very first event was refused). Falling back mid-sequence
    // would repeat a half-done action.
    if (!(err && (err.attachFailed || err.fallbackOk)) || trustedOnly) throw err;
    const res = await askContentScript(action, { ...synthPayload, tabId: tab.id });
    return decorate(res, 'synthetic-fallback', msg);
  }
}

// File drop onto a drop zone: synthetic DataTransfer events (what drop-zone
// libraries read), no visibility requirement.
async function dropFiles(payload = {}) {
  const tab = await resolveTargetTab(payload);
  if (!Array.isArray(payload.files) || !payload.files.length) throw noFallbackError('drop_files needs at least one file.');
  return askHelper('DROP_FILES', { ...payload, tabId: tab.id });
}

async function pageState(tabId) {
  try {
    const st = await askContentScript('PAGE_STATE', { tabId, _noSticky: true });
    return st ? { visible: !!st.visible, focused: !!st.focused, vw: st.vw, vh: st.vh, v: st.v || 0, userIdleMs: st.userIdleMs == null ? null : st.userIdleMs } : null;
  } catch (e) {
    return null;                     // unknown (no content script): let trusted input try
  }
}

// Real input outside the viewport hits nothing (or the browser chrome). Coordinates
// are viewport-relative, so say so instead of silently missing.
function assertInViewport(p, x, y, label) {
  const v = p._viewport;
  if (!v) return;
  if (x < 0 || y < 0 || x >= v.w || y >= v.h) {
    throw Object.assign(new Error(`${label} (${x}, ${y}) is outside the visible viewport (${v.w}x${v.h}). Coordinates are viewport-relative: scroll it into view first, or target it with a selector (auto-scrolls).`), { noFallback: true });
  }
}

// Opt-in only (focusTab:true): make the tab visible so Chrome will accept real input.
async function bringTabToFront(tab) {
  await new Promise((r) => chrome.tabs.update(tab.id, { active: true }, () => { void chrome.runtime.lastError; r(); }));
  const win = await new Promise((r) => chrome.windows.get(tab.windowId, (w) => { void chrome.runtime.lastError; r(w); }));
  const upd = { focused: true };
  if (win && win.state === 'minimized') upd.state = 'normal';   // never un-maximize
  await new Promise((r) => chrome.windows.update(tab.windowId, upd, () => { void chrome.runtime.lastError; r(); }));
  // The OS activates the window asynchronously; a focus change landing mid-gesture
  // makes Chrome drop pointer capture (drag libraries then lose the drag). Wait
  // until the page reports visible + focused before sending any input.
  const t0 = Date.now();
  while (Date.now() - t0 < 1500) {
    await sleep(100);
    const st = await pageState(tab.id);
    if (!st) break;
    if (st.visible && st.focused) break;
  }
  await sleep(150);
}

// Capture a tab's viewport via the DevTools Protocol. Unlike captureVisibleTab,
// this does not require the tab to be active/visible and does not steal focus.
// IDs of other extensions that have a chrome-extension:// frame in the page (these make
// Chrome refuse debugger access to the tab).
async function foreignExtensionFrames(tabId) {
  try {
    const [r] = await chrome.scripting.executeScript({ target: { tabId }, func: (self) => [...new Set([...document.querySelectorAll('iframe, embed, object')]
      .map((f) => (f.src || f.data || '').match(/^chrome-extension:\/\/([a-p]{32})/)).filter(Boolean).map((m) => m[1]).filter((id) => id !== self))], args: [chrome.runtime.id] });
    return (r && r.result) || [];
  } catch (e) { return []; }
}

async function captureViaDebugger(tabId, payload = {}) {
  const params = { format: 'png', captureBeyondViewport: !!payload.fullPage, optimizeForSpeed: true };
  // A background tab only produces a new frame now and then, and the capture waits for
  // one. Cap each attempt (it used to run into the 15 s bridge timeout) and retry once.
  const attempt = (ms) => Promise.race([
    dbgSend(tabId, 'Page.captureScreenshot', params),
    new Promise((_, rej) => setTimeout(() => rej(new Error('screenshot timed out waiting for the background tab to paint')), ms))
  ]);
  let res;
  try {
    res = await attempt(7000);
  } catch (e) {
    if (params.captureBeyondViewport && /different extension/i.test(e.message)) {
      // A full-page capture resizes the page, which Chrome refuses while another
      // extension's frame is in it. Fall back to the visible viewport.
      params.captureBeyondViewport = false;
      res = await attempt(7000);
    } else if (/timed out/.test(e.message)) {
      res = await attempt(5000);
    } else {
      throw e;
    }
  }
  if (!res || !res.data) throw new Error('No screenshot data returned by CDP.');
  return 'data:image/png;base64,' + res.data;
}

async function evaluateViaDebugger(payload) {
  const resolved = await resolveTargetTab(payload);
  const tabId = resolved.id;
  const send = (method, params) => dbgSend(tabId, method, params);

  const code = payload.script || '';
  const hasReturn = /^\s*return\b/m.test(code);
  const exprWrap = `(async () => { ${hasReturn ? code : 'return (' + code + '\n);'} })()`;
  const stmtWrap = `(async () => { ${code} })()`;
  let contextId;
  let isolated = false;
  const runEval = async (expression) => send('Runtime.evaluate', {
    expression, awaitPromise: true, returnByValue: true, userGesture: true, allowUnsafeEvalBlockedByCSP: true,
    ...(contextId != null ? { contextId } : {})
  });
  const runEvalRepl = async (expression) => {
    try {
      return await send('Runtime.evaluate', {
        expression, replMode: true, awaitPromise: true, returnByValue: true, userGesture: true, allowUnsafeEvalBlockedByCSP: true,
        ...(contextId != null ? { contextId } : {})
      });
    } catch (e) {
      return runEval(stmtWrap); // older Chrome without replMode
    }
  };

  // When another extension has a frame in this tab, Chrome refuses a plain
  // Runtime.evaluate ("Cannot access a chrome-extension:// URL of different extension").
  // Aim it at the main frame's page world by context id; if Chrome refuses that too,
  // use an isolated world, which can read the whole DOM but not page JS variables.
  try {
    await runEval('1');
  } catch (probeErr) {
    if (!/different extension|chrome-extension:\/\//i.test(probeErr.message)) throw probeErr;
    const tree = await send('Page.getFrameTree', {});
    const mainFrameId = tree && tree.frameTree && tree.frameTree.frame && tree.frameTree.frame.id;
    execContextsByTab.delete(tabId);
    await send('Runtime.enable', {});
    await sleep(150);
    const ctxs = execContextsByTab.get(tabId) || new Map();
    for (const [id, c] of ctxs) if (c.isDefault && c.frameId === mainFrameId) { contextId = id; break; }
    let ok = false;
    if (contextId != null) { try { await runEval('1'); ok = true; } catch (e) {} }
    if (!ok) {
      const w = await send('Page.createIsolatedWorld', { frameId: mainFrameId, worldName: 'xtradevpilot-eval', grantUniveralAccess: false });
      contextId = w.executionContextId;
      isolated = true;
    }
  }

  {
    let evalRes;
    try {
      evalRes = await runEval(exprWrap);
      // A statement list is not an expression: evaluate it as a REPL would, which gives
      // the value of its last statement (and allows top-level await).
      if (evalRes && evalRes.exceptionDetails && !hasReturn) evalRes = await runEvalRepl(code);
    } catch (e) {
      evalRes = await runEval(stmtWrap);
    }
    if (evalRes && evalRes.exceptionDetails) {
      const ex = evalRes.exceptionDetails;
      const text = (ex.exception && (ex.exception.description || ex.exception.value)) || ex.text || 'Script execution error';
      throw new Error(String(text));
    }
    const result = evalRes && evalRes.result ? evalRes.result.value : null;
    return result !== undefined ? result : null;
  }
}

// Actions safe to repeat when a navigation tears the page down mid-request
// ("message channel closed"): they only read or wait.
const RETRY_ON_NAVIGATION = new Set(['WAIT_FOR_ELEMENT', 'GET_DOM', 'GET_CLEAN_DOM', 'GET_AX_TREE', 'PAGE_STATE',
  'EXTRACT_STRUCTURED_DATA', 'EXTRACT_JOB_DETAILS', 'ASSERT_ELEMENT_STATE', 'GET_STORAGE', 'GET_WEB_VITALS',
  'RUN_ACCESSIBILITY_AUDIT', 'RUN_SECURITY_AUDIT', 'DOWNLOAD_PAGE_HTML']);

function waitForTabComplete(tabId, timeoutMs) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const check = () => chrome.tabs.get(tabId, (t) => {
      if (chrome.runtime.lastError || !t) return resolve(false);
      if (t.status === 'complete') return resolve(true);
      if (Date.now() > deadline) return resolve(false);
      setTimeout(check, 150);
    });
    check();
  });
}

async function askContentScript(action, payload = {}) {
  const started = Date.now();
  try {
    return await askContentScriptOnce(action, payload);
  } catch (err) {
    const msg = String((err && err.message) || err);
    if (!RETRY_ON_NAVIGATION.has(action) || !/message channel closed|message port closed|back\/forward cache/i.test(msg)) throw err;
    // The page navigated while we were asking it: wait for the new page, then ask again,
    // within what is left of the caller's timeout (it used to start over: 8 s became 12 s).
    const tab = await resolveTargetTab({ ...payload, _noSticky: true });
    const total = Math.max(1000, Number(payload.timeoutMs) || 10000);
    const left = () => Math.max(300, total - (Date.now() - started));
    await waitForTabComplete(tab.id, left());
    await sleep(150);
    return await askContentScriptOnce(action, { ...payload, tabId: tab.id, ...(payload.timeoutMs ? { timeoutMs: left() } : {}) });
  }
}

async function askContentScriptOnce(action, payload = {}) {
  // Resolve the working tab up front (explicit tabId > sticky tab > active tab),
  // so no command silently follows whatever tab the user switched to.
  const resolvedTab = await resolveTargetTab(payload);
  return new Promise((resolve, reject) => {
    const sendToTab = (tabId, tabUrl) => {
      if (tabUrl && tabUrl.startsWith('chrome://')) {
        return reject(new Error("Cannot access chrome:// pages."));
      }

      chrome.tabs.sendMessage(tabId, { action, ...payload }, (response) => {
        if (chrome.runtime.lastError) {
          const errMsg = chrome.runtime.lastError.message || '';
          if (errMsg.includes('Receiving end does not exist') || errMsg.includes('Could not establish connection')) {
            // Auto-inject the page-world helper and the content script, then retry
            // (after an extension reload, open tabs have neither).
            chrome.scripting.executeScript({ target: { tabId }, files: ['injected.js'], world: 'MAIN' }, () => void chrome.runtime.lastError);
            chrome.scripting.executeScript({
              target: { tabId },
              files: ['pii-core.js', 'content.js']
            }, () => {
              if (chrome.runtime.lastError) {
                return reject(new Error(`Failed to inject content script: ${chrome.runtime.lastError.message}`));
              }
              setTimeout(() => {
                chrome.tabs.sendMessage(tabId, { action, ...payload }, (retryRes) => {
                  if (chrome.runtime.lastError) {
                    reject(new Error(chrome.runtime.lastError.message));
                  } else if (retryRes && retryRes.error) {
                    reject(new Error(retryRes.error));
                  } else {
                    resolve(retryRes ? retryRes.result : null);
                  }
                });
              }, 120);
            });
          } else {
            reject(new Error(errMsg));
          }
        } else if (response && response.error) {
          reject(new Error(response.error));
        } else {
          resolve(response ? response.result : null);
        }
      });
    };

    sendToTab(resolvedTab.id, resolvedTab.url);
  });
}

// Helper to compile standard HAR 1.2 log
function buildHarLog(tabId, tabTitle, tabUrl, entries) {
  const pageId = `page_${tabId || 1}`;
  const now = new Date().toISOString();
  
  const harPages = [
    {
      startedDateTime: entries.length > 0 ? entries[0].startedDateTime : now,
      id: pageId,
      title: tabTitle || tabUrl || 'DevPilot Recorded Page',
      pageTimings: {
        onContentLoad: -1,
        onLoad: -1
      }
    }
  ];

  const harEntries = entries.map(item => {
    let queryString = [];
    try {
      const parsedUrl = new URL(item.url);
      parsedUrl.searchParams.forEach((val, key) => {
        queryString.push({ name: key, value: val });
      });
    } catch (e) {}

    const reqHeaders = item.requestHeaders || [];
    const resHeaders = item.responseHeaders || [];
    
    let mimeType = 'text/plain';
    let contentLength = -1;
    for (const h of resHeaders) {
      const hn = (h.name || '').toLowerCase();
      if (hn === 'content-type') mimeType = h.value;
      if (hn === 'content-length') contentLength = parseInt(h.value, 10) || -1;
    }

    return {
      pageref: pageId,
      startedDateTime: item.startedDateTime || now,
      time: Math.max(1, Math.round(item.time || 0)),
      request: {
        method: item.method || 'GET',
        url: item.url,
        httpVersion: 'HTTP/1.1',
        cookies: [],
        headers: reqHeaders,
        queryString,
        headersSize: -1,
        bodySize: item.requestBodySize || -1
      },
      response: {
        status: item.statusCode || 200,
        statusText: item.statusLine ? item.statusLine.replace(/^HTTP\/\d\.\d\s+\d+\s*/, '') : (item.statusCode === 200 ? 'OK' : ''),
        httpVersion: 'HTTP/1.1',
        cookies: [],
        headers: resHeaders,
        content: {
          size: contentLength > -1 ? contentLength : 0,
          mimeType: mimeType || 'application/octet-stream',
          compression: 0
        },
        redirectURL: '',
        headersSize: -1,
        bodySize: contentLength > -1 ? contentLength : -1
      },
      cache: {},
      timings: {
        blocked: -1,
        dns: -1,
        connect: -1,
        send: 0,
        wait: Math.max(1, Math.round(item.time || 0)),
        receive: 0,
        ssl: -1
      },
      serverIPAddress: item.ip || ''
    };
  });

  return {
    log: {
      version: '1.2',
      creator: {
        name: 'Xtra DevPilot',
        version: '1.0.0'
      },
      pages: harPages,
      entries: harEntries
    }
  };
}

// Intercept network requests natively in the background (with full HAR tracking)
// get_network_logs keeps API calls (fetch/XHR), page and frame loads, and every failed
// request (error or HTTP 4xx/5xx) of any type, such as a missing image. Successful
// images, scripts and styles stay out of it; export_har has the full list.
function logNetworkRequest(type, status) {
  if (type === 'xmlhttprequest' || type === 'fetch' || type === 'main_frame' || type === 'sub_frame') return true;
  return !status || status >= 400;
}

if (chrome.webRequest) {
  // onBeforeRequest
  try {
    chrome.webRequest.onBeforeRequest.addListener((details) => {
      if (details.tabId >= 0) {
        harPendingRequests[details.requestId] = {
          requestId: details.requestId,
          tabId: details.tabId,
          url: details.url,
          method: details.method,
          type: details.type,
          startTime: details.timeStamp,
          startedDateTime: new Date(details.timeStamp).toISOString(),
          requestHeaders: [],
          responseHeaders: []
        };
      }
    }, { urls: ["<all_urls>"] });
  } catch (e) {}

  // onSendHeaders
  try {
    chrome.webRequest.onSendHeaders.addListener((details) => {
      const req = harPendingRequests[details.requestId];
      if (req && details.requestHeaders) {
        req.requestHeaders = details.requestHeaders;
      }
    }, { urls: ["<all_urls>"] }, ["requestHeaders"]);
  } catch (e) {
    try {
      chrome.webRequest.onSendHeaders.addListener((details) => {
        const req = harPendingRequests[details.requestId];
        if (req && details.requestHeaders) {
          req.requestHeaders = details.requestHeaders;
        }
      }, { urls: ["<all_urls>"] });
    } catch (err) {}
  }

  // onHeadersReceived
  try {
    chrome.webRequest.onHeadersReceived.addListener((details) => {
      const req = harPendingRequests[details.requestId];
      if (req) {
        req.statusCode = details.statusCode;
        req.statusLine = details.statusLine;
        if (details.responseHeaders) {
          req.responseHeaders = details.responseHeaders;
        }
      }
    }, { urls: ["<all_urls>"] }, ["responseHeaders"]);
  } catch (e) {
    try {
      chrome.webRequest.onHeadersReceived.addListener((details) => {
        const req = harPendingRequests[details.requestId];
        if (req) {
          req.statusCode = details.statusCode;
          req.statusLine = details.statusLine;
          if (details.responseHeaders) {
            req.responseHeaders = details.responseHeaders;
          }
        }
      }, { urls: ["<all_urls>"] });
    } catch (err) {}
  }

  // onCompleted
  try {
    const handleCompleted = (details) => {
      if (details.tabId >= 0 && logNetworkRequest(details.type, details.statusCode)) {
        if (!networkLogsByTab[details.tabId]) networkLogsByTab[details.tabId] = [];
        networkLogsByTab[details.tabId].push({
          url: details.url,
          method: details.method,
          status: details.statusCode,
          type: details.type,
          time: details.timeStamp
        });
        if (networkLogsByTab[details.tabId].length > 100) networkLogsByTab[details.tabId].shift();
      }

      const req = harPendingRequests[details.requestId] || {
        requestId: details.requestId,
        tabId: details.tabId,
        url: details.url,
        method: details.method,
        type: details.type,
        startTime: details.timeStamp,
        startedDateTime: new Date(details.timeStamp).toISOString()
      };
      req.statusCode = details.statusCode || req.statusCode || 200;
      req.statusLine = details.statusLine || req.statusLine || 'HTTP/1.1 200 OK';
      req.time = Math.max(1, details.timeStamp - (req.startTime || details.timeStamp));
      req.ip = details.ip;

      const tabId = details.tabId;
      if (tabId >= 0) {
        if (!harDataByTab[tabId]) harDataByTab[tabId] = [];
        harDataByTab[tabId].push(req);
        if (harDataByTab[tabId].length > 500) harDataByTab[tabId].shift();
      }
      delete harPendingRequests[details.requestId];
    };

    try {
      chrome.webRequest.onCompleted.addListener(handleCompleted, { urls: ["<all_urls>"] }, ["responseHeaders"]);
    } catch (e) {
      chrome.webRequest.onCompleted.addListener(handleCompleted, { urls: ["<all_urls>"] });
    }
  } catch (e) {}

  // onErrorOccurred
  try {
    chrome.webRequest.onErrorOccurred.addListener((details) => {
      if (details.tabId >= 0 && logNetworkRequest(details.type, 0)) {
        if (!networkLogsByTab[details.tabId]) networkLogsByTab[details.tabId] = [];
        networkLogsByTab[details.tabId].push({
          url: details.url,
          method: details.method,
          status: 0,
          type: details.type,
          error: details.error,
          time: details.timeStamp
        });
        if (networkLogsByTab[details.tabId].length > 100) networkLogsByTab[details.tabId].shift();
      }

      const req = harPendingRequests[details.requestId] || {
        requestId: details.requestId,
        tabId: details.tabId,
        url: details.url,
        method: details.method,
        type: details.type,
        startTime: details.timeStamp,
        startedDateTime: new Date(details.timeStamp).toISOString()
      };
      req.statusCode = 0;
      req.error = details.error;
      req.time = Math.max(1, details.timeStamp - (req.startTime || details.timeStamp));

      const tabId = details.tabId;
      if (tabId >= 0) {
        if (!harDataByTab[tabId]) harDataByTab[tabId] = [];
        harDataByTab[tabId].push(req);
        if (harDataByTab[tabId].length > 500) harDataByTab[tabId].shift();
      }
      delete harPendingRequests[details.requestId];
    }, { urls: ["<all_urls>"] });
  } catch (e) {}
}

// Listen for messages from content.js or popup.js
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message && message.type === 'AUTOMATION_STOPPED') {
    setStopped('user'); // the in-page Stop badge; also aborts an in-flight trusted drag
    return false;
  }
  if (message && message.type === 'PAGE_EVENT' && sender && sender.tab && sender.frameId === 0) {
    pushPageEvent(sender.tab.id, message.event);
    return false;
  }
  if (message && message.type === 'GET_DIALOG_POLICY' && sender && sender.tab) {
    sendResponse({ policy: dialogPolicyFor(sender.tab) });
    return false;
  }
  if (message && message.type === 'XDP_STOP') {
    setStopped('user');
    sendResponse({ stopped: true });
    return false;
  }
  if (message && message.type === 'XDP_RESUME') {
    clearStopped();
    sendResponse({ resumed: true });
    return false;
  }
  if (message && message.type === 'XDP_SET_DND') {
    doNotDisturb = message.value !== false;
    try { chrome.storage.local.set({ [DND_KEY]: doNotDisturb }); } catch (e) {}
    sendResponse({ doNotDisturb });
    return false;
  }
  if (message && message.type === 'XDP_CONFIRM_RESULT') {
    // Only our own confirm page may answer (it runs at our extension origin).
    if (sender && sender.url && sender.url.startsWith(chrome.runtime.getURL('confirm.html')) && confirmOpen && confirmOpen.reqId === message.reqId) {
      confirmOpen.resolve(['once', 'session'].includes(message.choice) ? message.choice : 'deny');
    }
    sendResponse({ ok: true });
    return false;
  }
  if (message && message.type === 'XDP_EXPORT_AUDIT') {
    exportAuditJsonl().then(sendResponse, (e) => sendResponse({ error: String(e && e.message || e) }));
    return true;
  }
  if (message && message.type === 'XDP_GET_STATE') {
    Promise.all([stopReady, dndReady, policyReady]).then(() => sendResponse({ ...stopState, stopReason: stopState.reason, doNotDisturb, userScripts: userScriptsReady(), bridgeVersion,
      agentCanResume: agentCanResume(), policy: { managed: !!managedState.layer, layers: Math.max(0, policyLayers.length - 1), error: managedState.ok ? null : managedState.error } }));
    return true;
  }

  if (message.action === 'START_SELECTION' && message.tabId) {
    chrome.tabs.sendMessage(message.tabId, { action: 'WAIT_FOR_CLICK' }, (response) => {
      if (response && response.result) {
        const tabId = message.tabId;
        if (!consoleLogsByTab[tabId]) consoleLogsByTab[tabId] = [];
        let origin = null;
        try { origin = new URL(sender && sender.tab ? sender.tab.url : '').origin; } catch (e) {}
        consoleLogsByTab[tabId].push({
          level: 'info',
          text: `[DevPilot UI Selection]: \n${response.result}`,
          timestamp: Date.now(),
          origin
        });
        if (consoleLogsByTab[tabId].length > 200) consoleLogsByTab[tabId].shift();
      }
    });
    sendResponse({ success: true });
    return true;
  }

  if (message.action === 'MANUAL_SELECTION') {
    const tabId = message.tabId || (sender.tab ? sender.tab.id : null);
    if (tabId) {
      if (!consoleLogsByTab[tabId]) consoleLogsByTab[tabId] = [];
      let origin = null;
      try { origin = new URL(sender && sender.tab ? sender.tab.url : '').origin; } catch (e) {}
      consoleLogsByTab[tabId].push({
        level: 'info',
        text: `[DevPilot UI Selection]: \n${message.html}`,
        timestamp: Date.now(),
        origin
      });
      if (consoleLogsByTab[tabId].length > 200) consoleLogsByTab[tabId].shift();
    }
    return true;
  }

  if (message.action === 'RECONNECT') {
    connectWebSocket();
    sendResponse({ success: true });
    return true;
  }

  if (message.action === 'GET_STATS') {
    const isConnected = socket && socket.readyState === WebSocket.OPEN;
    
    // Count total network logs
    let totalNetwork = 0;
    for (const tab in networkLogsByTab) {
      totalNetwork += networkLogsByTab[tab].length;
    }
    
    // Count total console logs
    let totalConsole = 0;
    for (const tab in consoleLogsByTab) {
      totalConsole += consoleLogsByTab[tab].length;
    }

    sendResponse({ isConnected, totalNetwork, totalConsole });
    return true;
  }

  if (message.type === 'CONSOLE_LOG' && sender.tab) {
    const tabId = sender.tab.id;
    if (!consoleLogsByTab[tabId]) consoleLogsByTab[tabId] = [];
    let origin = null;
    try { origin = new URL(sender.url || sender.tab.url).origin; } catch (e) {}
    consoleLogsByTab[tabId].push(message.data && typeof message.data === 'object' ? { ...message.data, origin } : message.data);
    if (consoleLogsByTab[tabId].length > 200) consoleLogsByTab[tabId].shift();
  }
});

// A tab a page opened (window.open, target=_blank) is reported to the agent on the opener
// tab; a popup from an agent's tab is an agent tab too (its dialogs are answered).
chrome.tabs.onCreated.addListener((tab) => {
  if (!tab || tab.openerTabId == null) return;
  if (!agentOpenedTabs.has(tab.openerTabId) && !activeLease(tab.openerTabId)) return; // the user's own tabs: not ours to report
  pushPageEvent(tab.openerTabId, { kind: 'popup', tabId: tab.id, url: tab.pendingUrl || tab.url || '' }, 'browser');
  agentOpenedTabs.add(tab.id);
  saveAgentState();
});

// Clean up logs when a tab is closed
chrome.tabs.onRemoved.addListener((tabId) => {
  const hadState = agentOpenedTabs.delete(tabId) | dialogPolicyByTab.delete(tabId);
  pageEventsByTab.delete(tabId);
  pageEventRate.delete(tabId);
  if (hadState) saveAgentState();
  delete networkLogsByTab[tabId];
  delete consoleLogsByTab[tabId];
  delete harDataByTab[tabId];
});

// Keep alive hack for Manifest V3 Service Worker
setInterval(() => {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: 'PING' }));
  }
  // Calling a Chrome API resets the idle timer
  if (chrome.runtime && chrome.runtime.getPlatformInfo) {
    chrome.runtime.getPlatformInfo();
  }
}, 20000);
