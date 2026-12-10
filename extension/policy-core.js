// XtraDevPilot policy core: pure functions shared by the extension service worker
// (importScripts) and Node (require). No Chrome or Node APIs.
// Design: docs/designs/2026-12-09-enterprise-edition.md sections 6.2, 14 (14.7, 14.8, 14.10).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.XdpPolicyCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ------------------------------------------------------------------ categories
  const CATEGORIES = ['read', 'navigate', 'input', 'script', 'network', 'cookies', 'file_write', 'admin', 'meta'];
  const TOOL_CATEGORY = {
    // read (wait_for_element is read: it changes nothing, and read-only agents need it)
    get_tab_info: 'read', list_tabs: 'read', get_dom_snapshot: 'read', get_clean_dom_snapshot: 'read',
    get_ax_tree: 'read', capture_screenshot: 'read', get_web_vitals: 'read', get_console_logs: 'read',
    get_network_logs: 'read', extract_structured_data: 'read', extract_job_details: 'read',
    assert_element_state: 'read', run_accessibility_audit: 'read', run_security_audit: 'read',
    wait_for_element: 'read',
    // navigate
    open_tab: 'navigate', navigate: 'navigate', list_browsers: 'navigate', switch_browser: 'navigate',
    set_viewport_size: 'navigate', scroll_page: 'navigate', close_tab: 'navigate', claim_tab: 'navigate',
    release_tab: 'navigate',
    // input
    click_element: 'input', click_text: 'input', type_text: 'input', press_key: 'input', press_keys: 'input',
    mouse_action: 'input', touch_action: 'input', batch_execute: 'input', batch_fill_form: 'input',
    smart_select_combobox: 'input', wait_for_user_click: 'input', highlight_element: 'input',
    upload_file: 'input', drop_files: 'input',
    // script
    execute_script: 'script', inject_css: 'script', toggle_layout_debug_mode: 'script',
    // network
    mock_network_response: 'network', clear_network_mocks: 'network', export_har: 'network',
    trace_action_network: 'network',
    // cookies
    get_storage: 'cookies', manage_storage_and_cookies: 'cookies',
    // file_write
    download_page_html: 'file_write', download_sources: 'file_write', reconstruct_source_tree: 'file_write',
    extract_api_endpoints: 'file_write', export_rea_evidence: 'file_write',
    // admin
    reload_extension: 'admin', record_user_flow: 'admin',
    // meta: always allowed
    resume_automation: 'meta', license_status: 'meta', list_tab_leases: 'meta', get_policy: 'meta',
    get_bridge_status: 'meta'
  };

  // Wire action -> tool. '_internal' = helper actions only the bridge or the extension
  // itself may send (R8); 'meta' tools are always allowed.
  const INTERNAL = '_internal';
  const ACTION_TOOL = {
    GET_TAB_INFO: 'get_tab_info', LIST_TABS: 'list_tabs', GET_DOM: 'get_dom_snapshot',
    GET_CLEAN_DOM: 'get_clean_dom_snapshot', GET_AX_TREE: 'get_ax_tree', CAPTURE_SCREENSHOT: 'capture_screenshot',
    GET_CANVAS_SNAPSHOT: 'capture_screenshot', GET_WEB_VITALS: 'get_web_vitals', GET_CONSOLE_LOGS: 'get_console_logs',
    GET_NETWORK_LOGS: 'get_network_logs', EXTRACT_STRUCTURED_DATA: 'extract_structured_data',
    EXTRACT_JOB_DETAILS: 'extract_job_details', ASSERT_ELEMENT_STATE: 'assert_element_state',
    RUN_ACCESSIBILITY_AUDIT: 'run_accessibility_audit', RUN_SECURITY_AUDIT: 'run_security_audit',
    WAIT_FOR_ELEMENT: 'wait_for_element',
    OPEN_TAB: 'open_tab', NAVIGATE: 'navigate', LIST_BROWSERS: 'list_browsers', SWITCH_BROWSER: 'switch_browser',
    SET_VIEWPORT_SIZE: 'set_viewport_size', SCROLL_PAGE: 'scroll_page', CLOSE_TAB: 'close_tab',
    CLAIM_TAB: 'claim_tab', RELEASE_TAB: 'release_tab',
    CLICK_ELEMENT: 'click_element', CLICK_TEXT: 'click_text', TYPE_TEXT: 'type_text', PRESS_KEY: 'press_key',
    PRESS_KEYS: 'press_keys', MOUSE_ACTION: 'mouse_action', TOUCH_ACTION: 'touch_action',
    BATCH_EXECUTE: 'batch_execute', BATCH_FILL_FORM: 'batch_fill_form', SMART_SELECT_COMBOBOX: 'smart_select_combobox',
    WAIT_FOR_CLICK: 'wait_for_user_click', HIGHLIGHT_ELEMENT: 'highlight_element', UPLOAD_FILE: 'upload_file',
    DROP_FILES: 'drop_files',
    EXECUTE_SCRIPT: 'execute_script', INJECT_CSS: 'inject_css', TOGGLE_LAYOUT_DEBUG: 'toggle_layout_debug_mode',
    MOCK_NETWORK_RESPONSE: 'mock_network_response', CLEAR_NETWORK_MOCKS: 'clear_network_mocks',
    EXPORT_HAR: 'export_har', TRACE_ACTION: 'trace_action_network', TRACE_ACTION_NETWORK: 'trace_action_network',
    GET_STORAGE: 'get_storage', MANAGE_STORAGE: 'manage_storage_and_cookies', MANAGE_COOKIES: 'manage_storage_and_cookies',
    MANAGE_STORAGE_AND_COOKIES: 'manage_storage_and_cookies',
    DOWNLOAD_PAGE_HTML: 'download_page_html', DOWNLOAD_SOURCES: 'download_sources', COLLECT_SOURCE_URLS: 'download_sources',
    RELOAD_EXTENSION: 'reload_extension', RECORD_FLOW: 'record_user_flow', RECORD_USER_FLOW: 'record_user_flow',
    RESUME_AUTOMATION: 'resume_automation', LIST_TAB_LEASES: 'list_tab_leases', GET_POLICY: 'get_policy',
    GET_BRIDGE_STATUS: 'get_bridge_status', GET_AUTOMATION_STATE: 'get_bridge_status', STOP_AUTOMATION: 'resume_automation',
    // internal helpers (R8)
    PAGE_STATE: INTERNAL, CURSOR: INTERNAL, KEYS_HUD: INTERNAL, RESOLVE_POINT: INTERNAL, FOCUS_ELEMENT: INTERNAL,
    GET_DND: INTERNAL, CONFIRM_REQUEST: INTERNAL
  };

  // Tools that always write a file on the machine running the bridge (R2).
  const WRITES_FILE = new Set(['capture_screenshot', 'export_har', 'download_page_html', 'download_sources',
    'reconstruct_source_tree', 'extract_api_endpoints', 'export_rea_evidence']);
  function writesFile(tool) { return WRITES_FILE.has(tool); }

  // Composite tools -> the tools their steps use (R4).
  const BATCH_STEP_TOOL = { click: 'click_element', select: 'click_element', check: 'click_element', uncheck: 'click_element',
    type: 'type_text', scroll: 'scroll_page', wait: 'wait_for_element',
    click_element: 'click_element', type_text: 'type_text', select_option: 'click_element' };
  function subToolsOf(tool, args) {
    args = args || {};
    if (tool === 'batch_execute') {
      const steps = Array.isArray(args.actions) ? args.actions : (Array.isArray(args.steps) ? args.steps : []);
      const out = [];
      for (const s of steps) {
        const t = BATCH_STEP_TOOL[String((s && (s.action || s.type)) || '').toLowerCase()];
        out.push(t || 'click_element');
      }
      return [...new Set(out)];
    }
    if (tool === 'batch_fill_form') return ['type_text', 'click_element'];
    if (tool === 'trace_action_network') {
      const a = String(args.action || args.subAction || args.traceAction || (args.text ? 'type' : 'click')).toLowerCase();
      return [a === 'type' ? 'type_text' : 'click_element', 'get_network_logs'];
    }
    if (tool === 'export_rea_evidence') return ['get_tab_info', 'export_har', 'get_clean_dom_snapshot', 'get_storage', 'manage_storage_and_cookies'];
    return [];
  }

  // ------------------------------------------------------------------ hashing
  // Compact synchronous SHA-256 over the UTF-8 bytes of a string (R5).
  const K = [0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2];
  function utf8Bytes(str) {
    const out = [];
    for (let i = 0; i < str.length; i++) {
      let c = str.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
        const d = str.charCodeAt(i + 1);
        if (d >= 0xdc00 && d <= 0xdfff) { c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00); i++; }
      }
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return out;
  }
  function sha256Hex(str) {
    const bytes = utf8Bytes(String(str));
    const bitLen = bytes.length * 8;
    bytes.push(0x80);
    while (bytes.length % 64 !== 56) bytes.push(0);
    const hi = Math.floor(bitLen / 0x100000000), lo = bitLen >>> 0;
    bytes.push((hi >>> 24) & 255, (hi >>> 16) & 255, (hi >>> 8) & 255, hi & 255, (lo >>> 24) & 255, (lo >>> 16) & 255, (lo >>> 8) & 255, lo & 255);
    const H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    const W = new Array(64);
    for (let off = 0; off < bytes.length; off += 64) {
      for (let t = 0; t < 16; t++) W[t] = (bytes[off + 4 * t] << 24) | (bytes[off + 4 * t + 1] << 16) | (bytes[off + 4 * t + 2] << 8) | bytes[off + 4 * t + 3];
      for (let t = 16; t < 64; t++) {
        const x = W[t - 15], y = W[t - 2];
        const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
        const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
        W[t] = (W[t - 16] + s0 + W[t - 7] + s1) | 0;
      }
      let [a, b, c, d, e, f, g, h] = H;
      for (let t = 0; t < 64; t++) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const ch = (e & f) ^ (~e & g);
        const t1 = (h + S1 + ch + K[t] + W[t]) | 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) | 0;
        h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
      H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
    }
    return H.map((v) => (v >>> 0).toString(16).padStart(8, '0')).join('');
  }

  // Same as canonicalJson in src/license/index.js: keys sorted recursively, no whitespace.
  function canonicalJson(value) {
    if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
    if (value && typeof value === 'object') {
      return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
    }
    return JSON.stringify(value);
  }

  // ------------------------------------------------------------------ validation
  class PolicyError extends Error {}
  const LEVELS = ['off', 'mask', 'drop'];
  const INCLUDE_ARGS = ['none', 'redacted', 'full'];
  const S = {
    schemaVersion: 'number', userLabel: 'string',
    domains: { allow: 'strings', block: 'strings' },
    tools: { allow: 'strings', allowCategories: 'categories', deny: 'strings', denyCategories: 'categories' },
    redaction: { cookies: 'level', storage: 'level', authHeaders: 'level', passwords: 'level', headerPatterns: 'regexes' },
    confirm: { categories: 'categories' },
    session: { maxMinutes: 'number', allowMultiBrowser: 'boolean' },
    stopButton: { agentCanResume: 'boolean' },
    files: { readRoots: 'strings', writeRoots: 'strings' },
    audit: { enabled: 'boolean', includeArgs: 'includeArgs', retentionDays: 'number', webhook: { url: 'url', authEnv: 'string' } },
    bridge: { extensionIdPin: 'strings' }
  };
  function fail(path, why) { throw new PolicyError(`[POLICY_INVALID] ${path}: ${why}`); }
  function checkValue(path, spec, v) {
    if (spec && typeof spec === 'object') {
      if (!v || typeof v !== 'object' || Array.isArray(v)) fail(path, 'must be an object');
      for (const k of Object.keys(v)) {
        if (!(k in spec)) fail(`${path}.${k}`, 'unknown key');
        checkValue(`${path}.${k}`, spec[k], v[k]);
      }
      return;
    }
    switch (spec) {
      case 'number': if (typeof v !== 'number' || !isFinite(v) || v < 0) fail(path, 'must be a non-negative number'); return;
      case 'string': if (typeof v !== 'string') fail(path, 'must be a string'); return;
      case 'boolean': if (typeof v !== 'boolean') fail(path, 'must be true or false'); return;
      case 'url': if (typeof v !== 'string' || !/^https:\/\//i.test(v)) fail(path, 'must be an https:// URL'); return;
      case 'level': if (!LEVELS.includes(v)) fail(path, `must be one of ${LEVELS.join(', ')}`); return;
      case 'includeArgs': if (!INCLUDE_ARGS.includes(v)) fail(path, `must be one of ${INCLUDE_ARGS.join(', ')}`); return;
      case 'strings': if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) fail(path, 'must be a list of strings'); return;
      case 'categories':
        if (!Array.isArray(v)) fail(path, 'must be a list');
        for (const c of v) if (!CATEGORIES.includes(c)) fail(path, `unknown category "${c}"`);
        return;
      case 'regexes':
        if (!Array.isArray(v)) fail(path, 'must be a list');
        for (const r of v) { try { new RegExp(r, 'i'); } catch (e) { fail(path, `bad pattern "${r}"`); } }
        return;
      default: fail(path, 'unsupported');
    }
  }

  // Host and scheme patterns (6.2, 14.7 (6)).
  const SCHEME_PATTERN = /^([a-z][a-z0-9+.-]*):\/\/\*$/;
  function compilePattern(p, path) {
    const raw = String(p).trim().toLowerCase();
    const scheme = SCHEME_PATTERN.exec(raw);
    if (scheme) return { kind: 'scheme', scheme: scheme[1], text: raw };
    if (/[/?#]/.test(raw)) fail(path, `"${p}" must be a host, not a URL with a path or query`);
    if (/^\[[0-9a-f:.]+\]$/.test(raw)) return { kind: 'host', host: raw, text: raw };
    if (/:\d+$/.test(raw)) fail(path, `"${p}" must not have a port`);
    let wild = false, host = raw;
    if (host.startsWith('*.')) { wild = true; host = host.slice(2); }
    if (host.includes('*')) fail(path, `"${p}": "*" is only allowed as the whole leftmost label`);
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(host)) fail(path, `"${p}" is not a valid host pattern`);
    return { kind: 'host', host, wild, text: raw };
  }
  const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
  function hostMatches(pat, host, cookie) {
    if (pat.kind !== 'host') return false;
    if (pat.host === 'localhost' && LOOPBACK.has(host)) return true;
    if (!pat.wild) return host === pat.host;
    if (host.endsWith('.' + pat.host)) return true;
    return !!cookie && host === pat.host; // a .example.com cookie goes to every subdomain (14.7 (7))
  }

  function compile(doc, source) {
    source = source || 'user';
    const managed = /^managed/.test(source);
    if (doc == null) doc = {};
    if (typeof doc !== 'object' || Array.isArray(doc)) fail(source, 'policy must be a JSON object');
    const d = Object.assign({}, doc);
    if (d.schemaVersion === undefined && (managed || source === 'default')) d.schemaVersion = 1;
    if (d.schemaVersion !== 1) fail(`${source}.schemaVersion`, 'must be 1');
    checkValue(source, S, d);
    const pats = (list, path) => (Array.isArray(list) ? list.map((p, i) => compilePattern(p, `${path}[${i}]`)) : null);
    const dom = d.domains || {};
    const tools = d.tools || {};
    const red = d.redaction || {};
    const audit = d.audit || {};
    return {
      source, hash: sha256Hex(canonicalJson({ source, doc })).slice(0, 16), doc,
      domains: { allow: dom.allow && dom.allow.length ? pats(dom.allow, `${source}.domains.allow`) : null, block: pats(dom.block, `${source}.domains.block`) || [] },
      tools: {
        allow: tools.allow && tools.allow.length ? new Set(tools.allow) : null,
        allowCategories: Array.isArray(tools.allowCategories) ? new Set(tools.allowCategories) : null,
        deny: new Set(tools.deny || []), denyCategories: new Set(tools.denyCategories || [])
      },
      redaction: { cookies: red.cookies, storage: red.storage, authHeaders: red.authHeaders, passwords: red.passwords, headerPatterns: (red.headerPatterns || []).map((r) => new RegExp(r, 'i')), headerPatternSources: red.headerPatterns || [] },
      confirm: new Set((d.confirm && d.confirm.categories) || []),
      session: d.session || {}, stopButton: d.stopButton || {}, files: d.files || {}, audit,
      bridge: d.bridge || {}, userLabel: typeof d.userLabel === 'string' ? d.userLabel : null
    };
  }

  // Built-in defaults (6.2): passwords dropped, auth headers masked. The default layer
  // never votes on audit.enabled (14.7 (1)).
  const DEFAULT_DOC = { schemaVersion: 1, redaction: { passwords: 'drop', authHeaders: 'mask' } };
  function defaultLayer() { return compile(DEFAULT_DOC, 'default'); }

  // ------------------------------------------------------------------ URL decisions
  function parseUrl(u) { try { return new URL(u); } catch (e) { return null; } }
  // One layer's verdict on one URL: null = allowed, else the rule that denies it.
  function urlRule(layer, rawUrl, cookie) {
    const src = layer.source;
    if (rawUrl === 'about:blank' || rawUrl === 'about:srcdoc') return null;
    let u = parseUrl(rawUrl);
    if (!u) return `${src}:url:unparseable`;
    let scheme = u.protocol.replace(/:$/, '');
    if (scheme === 'view-source') return urlRule(layer, rawUrl.slice('view-source:'.length), cookie);
    if (scheme === 'blob') {
      const inner = parseUrl(rawUrl.slice(5));
      if (!inner) return `${src}:url:blob`;
      u = inner; scheme = inner.protocol.replace(/:$/, '');
    }
    if (scheme === 'javascript') return `${src}:url:javascript`;
    const named = (list) => (list || []).find((p) => p.kind === 'scheme' && p.scheme === scheme);
    if (scheme === 'data') {
      if (named(layer.domains.block)) return `${src}:domains.block:data://*`;
      if (layer.domains.allow && !named(layer.domains.allow)) return `${src}:domains.allow`;
      return null;
    }
    if (scheme !== 'http' && scheme !== 'https') {
      // Other schemes (file, chrome, chrome-extension, devtools, filesystem, ...) are denied
      // unless some layer names them (checked across layers in schemeRule); here only this
      // layer's own block and allow lists apply.
      const b = named(layer.domains.block);
      if (b) return `${src}:domains.block:${b.text}`;
      if (layer.domains.allow && !named(layer.domains.allow)) return `${src}:domains.allow`;
      return null;
    }
    // "bank.com." is bank.com to Chrome (review #2).
    const host = u.hostname.toLowerCase().replace(/\.+$/, '');
    const blocked = layer.domains.block.find((p) => hostMatches(p, host, cookie));
    if (blocked) return `${src}:domains.block:${blocked.text}`;
    if (layer.domains.allow && !layer.domains.allow.some((p) => hostMatches(p, host, cookie))) return `${src}:domains.allow`;
    return null;
  }

  // A scheme other than http(s), data, about and blob is allowed only when a layer's allow
  // list names it (e.g. "file://*"); otherwise it is denied (14.8 B5).
  function schemeRule(layers, rawUrl) {
    if (rawUrl === 'about:blank' || rawUrl === 'about:srcdoc') return null;
    let u = parseUrl(rawUrl);
    if (!u) return 'url:unparseable';
    let scheme = u.protocol.replace(/:$/, '');
    if (scheme === 'view-source') return schemeRule(layers, rawUrl.slice('view-source:'.length));
    if (scheme === 'blob') { u = parseUrl(rawUrl.slice(5)); if (!u) return 'url:blob'; scheme = u.protocol.replace(/:$/, ''); }
    if (scheme === 'javascript') return 'url:javascript';
    if (['http', 'https', 'data'].includes(scheme)) return null;
    const named = layers.some((l) => (l.domains.allow || []).some((p) => p.kind === 'scheme' && p.scheme === scheme));
    return named ? null : `default:scheme:${scheme}`;
  }

  // ------------------------------------------------------------------ decide
  // request: { tool, urls?: string[], cookieDomains?: string[], args?, subTools?: string[], writesFile?: boolean }
  // -> { allow, code, rule, category, categories, confirm, confirmCategories }
  function decide(layers, request) {
    const tool = request.tool;
    const category = TOOL_CATEGORY[tool] || (tool === INTERNAL ? 'internal' : null);
    const base = { category, categories: [], confirm: false, confirmCategories: [] };
    if (category === 'meta') return Object.assign(base, { allow: true, code: null, rule: null, categories: ['meta'] });
    if (!category) {
      const strict = layers.some((l) => l.source !== 'default');
      return strict ? Object.assign(base, { allow: false, code: 'UNKNOWN_ACTION', rule: `unknown tool ${tool}` })
        : Object.assign(base, { allow: true, code: null, rule: null });
    }
    if (category === 'internal') return Object.assign(base, { allow: true, code: null, rule: null, categories: ['internal'] });
    const subTools = request.subTools || subToolsOf(tool, request.args);
    const tools = [tool, ...subTools];
    const writes = request.writesFile !== undefined ? !!request.writesFile : writesFile(tool);
    const cats = new Set(tools.map((t) => TOOL_CATEGORY[t]).filter(Boolean));
    if (writes) cats.add('file_write');
    base.categories = [...cats];
    for (const u of request.urls || []) {
      const r = schemeRule(layers, u);
      if (r) return Object.assign(base, { allow: false, code: 'POLICY_DENIED', rule: r });
    }
    for (const layer of layers) {
      const src = layer.source;
      for (const t of tools) {
        const c = TOOL_CATEGORY[t];
        if (!c) return Object.assign(base, { allow: false, code: 'POLICY_DENIED', rule: `${src}:tools.unknown:${t}` });
        if (c === 'meta') continue;
        if (layer.tools.allow && !layer.tools.allow.has(t)) return Object.assign(base, { allow: false, code: 'POLICY_DENIED', rule: `${src}:tools.allow:${t}` });
        if (layer.tools.allowCategories && !layer.tools.allowCategories.has(c)) return Object.assign(base, { allow: false, code: 'POLICY_DENIED', rule: `${src}:tools.allowCategories:${c}` });
        if (layer.tools.deny.has(t)) return Object.assign(base, { allow: false, code: 'POLICY_DENIED', rule: `${src}:tools.deny:${t}` });
        if (layer.tools.denyCategories.has(c)) return Object.assign(base, { allow: false, code: 'POLICY_DENIED', rule: `${src}:tools.denyCategories:${c}` });
      }
      if (writes && layer.tools.denyCategories.has('file_write')) return Object.assign(base, { allow: false, code: 'POLICY_DENIED', rule: `${src}:tools.denyCategories:file_write` });
      for (const u of request.urls || []) {
        const r = urlRule(layer, u, false);
        if (r) return Object.assign(base, { allow: false, code: 'POLICY_DENIED', rule: r });
      }
      for (const dmn of request.cookieDomains || []) {
        const r = urlRule(layer, `https://${String(dmn).replace(/^\./, '').replace(/\.+$/, '')}/`, true);
        if (r) return Object.assign(base, { allow: false, code: 'POLICY_DENIED', rule: r });
      }
    }
    const confirmSet = new Set();
    for (const l of layers) for (const c of l.confirm) confirmSet.add(c);
    const confirmCategories = base.categories.filter((c) => confirmSet.has(c));
    return Object.assign(base, { allow: true, code: null, rule: null, confirm: confirmCategories.length > 0, confirmCategories });
  }

  // Only the URL part, for read filters (LIST_TABS masking, log filtering).
  function urlAllowed(layers, url, opts) {
    const cookie = !!(opts && opts.cookie);
    const u = cookie ? `https://${String(url).replace(/^\./, '')}/` : url;
    if (!cookie && schemeRule(layers, u)) return false;
    for (const l of layers) if (urlRule(l, u, cookie)) return false;
    return true;
  }

  // ------------------------------------------------------------------ merged settings
  const LEVEL_RANK = { off: 0, mask: 1, drop: 2 };
  // explicitOnly: ignore the default layer (A.6: results stay raw unless a policy asks).
  function redactionLevel(layers, kind, opts) {
    let best = null;
    for (const l of layers) {
      if (opts && opts.explicitOnly && l.source === 'default') continue;
      const v = l.redaction[kind];
      if (v && (best == null || LEVEL_RANK[v] > LEVEL_RANK[best])) best = v;
    }
    return best || 'off';
  }
  function headerPatterns(layers) { const out = []; for (const l of layers) out.push(...l.redaction.headerPatterns); return out; }
  function confirmCategoriesOf(layers) { const s = new Set(); for (const l of layers) for (const c of l.confirm) s.add(c); return [...s]; }
  function sessionSettings(layers) {
    let maxMinutes = null, allowMultiBrowser = true, agentCanResume = true;
    for (const l of layers) {
      if (typeof l.session.maxMinutes === 'number' && l.session.maxMinutes > 0) maxMinutes = maxMinutes == null ? l.session.maxMinutes : Math.min(maxMinutes, l.session.maxMinutes);
      if (l.session.allowMultiBrowser === false) allowMultiBrowser = false;
      if (l.stopButton.agentCanResume === false) agentCanResume = false;
    }
    return { maxMinutes, allowMultiBrowser, agentCanResume };
  }
  const INCLUDE_RANK = { none: 0, redacted: 1, full: 2 };
  function auditSettings(layers) {
    let anyTrue = false, anyFalse = false, includeArgs = null, retentionDays = 30, retentionSet = false;
    const webhooks = [];
    for (const l of layers) {
      if (l.source === 'default') continue;
      const a = l.audit;
      if (a.enabled === true) anyTrue = true;
      if (a.enabled === false) anyFalse = true;
      if (a.includeArgs && (includeArgs == null || INCLUDE_RANK[a.includeArgs] < INCLUDE_RANK[includeArgs])) includeArgs = a.includeArgs;
      if (typeof a.retentionDays === 'number') { retentionDays = retentionSet ? Math.max(retentionDays, a.retentionDays) : a.retentionDays; retentionSet = true; }
      if (a.webhook && a.webhook.url) webhooks.push({ url: a.webhook.url, authEnv: a.webhook.authEnv || null, source: l.source });
    }
    return { enabled: anyTrue || !anyFalse, includeArgs: includeArgs || 'redacted', retentionDays, webhooks };
  }
  // Every layer that sets a pin must list the id (R14: machine/user layers only).
  function pinAllows(layers, extensionId) {
    for (const l of layers) {
      if (/^managed/.test(l.source)) continue;
      const pins = l.bridge.extensionIdPin;
      if (Array.isArray(pins) && pins.length && !pins.includes(extensionId)) return false;
    }
    return true;
  }
  function rootsPerLayer(layers, mode) {
    const key = mode === 'write' ? 'writeRoots' : 'readRoots';
    return layers.filter((l) => Array.isArray(l.files[key])).map((l) => ({ source: l.source, roots: l.files[key] }));
  }
  function userLabelOf(layers) {
    const labels = layers.filter((l) => /^managed/.test(l.source) && l.userLabel).map((l) => l.userLabel);
    return labels.length === 1 ? labels[0] : null;
  }
  function effective(layers) {
    const audit = auditSettings(layers);
    const sess = sessionSettings(layers);
    const pat = (list) => (list ? list.map((p) => p.text) : null);
    return {
      domains: layers.map((l) => ({ source: l.source, allow: pat(l.domains.allow), block: pat(l.domains.block) })),
      tools: layers.map((l) => ({ source: l.source, allow: l.tools.allow ? [...l.tools.allow] : null, allowCategories: l.tools.allowCategories ? [...l.tools.allowCategories] : null, deny: [...l.tools.deny], denyCategories: [...l.tools.denyCategories] })),
      files: { readRoots: rootsPerLayer(layers, 'read').map((x) => x.roots), writeRoots: rootsPerLayer(layers, 'write').map((x) => x.roots) },
      redaction: { cookies: redactionLevel(layers, 'cookies'), storage: redactionLevel(layers, 'storage'), authHeaders: redactionLevel(layers, 'authHeaders'), passwords: redactionLevel(layers, 'passwords'), headerPatterns: [].concat(...layers.map((l) => l.redaction.headerPatternSources)) },
      confirm: confirmCategoriesOf(layers),
      session: { maxMinutes: sess.maxMinutes, allowMultiBrowser: sess.allowMultiBrowser },
      stopButton: { agentCanResume: sess.agentCanResume },
      audit: { enabled: audit.enabled, includeArgs: audit.includeArgs, retentionDays: audit.retentionDays, webhookOrigins: audit.webhooks.map((w) => { const u = parseUrl(w.url); return u ? u.origin : null; }).filter(Boolean) }
    };
  }
  // R4: first 16 hex chars of sha256 over the canonical layer docs, sorted by source.
  function policyHash(layerDocs) {
    const docs = (layerDocs || []).map((l) => ({ source: l.source, doc: l.doc })).sort((a, b) => (a.source < b.source ? -1 : a.source > b.source ? 1 : 0));
    return sha256Hex(canonicalJson(docs)).slice(0, 16);
  }

  return {
    CATEGORIES, TOOL_CATEGORY, ACTION_TOOL, INTERNAL, DEFAULT_DOC, PolicyError, SCHEMA_SPEC: S,
    compile, defaultLayer, decide, urlAllowed, writesFile, subToolsOf,
    redactionLevel, headerPatterns, confirmCategoriesOf, sessionSettings, auditSettings, pinAllows,
    rootsPerLayer, userLabelOf, effective, policyHash, sha256Hex, canonicalJson
  };
});
