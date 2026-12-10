// XtraDevPilot redaction core: pure, synchronous, shared by the extension service worker
// (importScripts, after policy-core.js) and Node (require). Design 14.10 R5.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./policy-core.js'));
  else root.XdpRedactCore = factory(root.XdpPolicyCore);
})(typeof self !== 'undefined' ? self : this, function (core) {
  'use strict';
  const sha256Hex = core.sha256Hex;

  function maskValue(v) {
    if (v === undefined || v === null) return v;
    const s = String(v);
    if (s.length < 8) return '…';
    return s.slice(0, 4) + '…';
  }

  function summarize(v) {
    const s = typeof v === 'string' ? v : (JSON.stringify(v) || '');
    return { len: s.length, sha256: sha256Hex(s) };
  }
  function lenOnly(v) {
    const s = typeof v === 'string' ? v : (JSON.stringify(v) || '');
    return { len: s.length };
  }
  function originPath(u) {
    try { const x = new URL(String(u)); return x.origin === 'null' ? x.protocol : x.origin + x.pathname; } catch (e) { return String(u).slice(0, 200); }
  }

  const SECRET_TEXT = new Set(['text', 'script', 'code', 'css', 'expression', 'body', 'responseBody', 'content']);
  const BLOB = new Set(['base64', 'data', 'dataUrl', 'fileBase64', 'fileData']);
  const URLISH = new Set(['url', 'href', 'urlPattern', 'pageUrl', 'baseUrl']);
  const MAX_STRING = 300;

  /**
   * Summarize tool arguments for an audit record.
   * includeArgs: 'none' -> {}, 'redacted' (default), 'full' -> raw text/script (bridge only).
   * opts.extension: true for the extension ring, which never stores text, script or base64.
   * base64 payloads are always reduced to {len}, even with 'full'.
   */
  function redactArgs(tool, args, includeArgs, opts) {
    includeArgs = includeArgs || 'redacted';
    opts = opts || {};
    if (includeArgs === 'none' || !args || typeof args !== 'object') return {};
    if (tool === 'fill_credential' || tool === 'FILL_SECRET') {
      // A filled secret never enters any record, not even its length or hash (trust pack 6.5 item 7).
      return { selector: args.selector, ref: args.ref, submit: !!args.submit };
    }
    const full = includeArgs === 'full' && !opts.extension;
    const out = {};
    for (const [k, v] of Object.entries(args)) {
      if (v === undefined) continue;
      if (k.startsWith('_')) continue; // wire-internal fields (_agent, _client, _srcPaths)
      if (/^(token|password|passwd|secret|apiKey|api_key|authorization|auth)$/i.test(k)) { out[k] = '[redacted]'; continue; }
      if (BLOB.has(k)) { out[k] = lenOnly(v); continue; }
      if (k === 'files' && Array.isArray(v)) {
        out[k] = v.map((f) => (f && typeof f === 'object' ? { name: f.name, type: f.type || f.mimeType, base64: f.base64 != null ? lenOnly(f.base64) : undefined } : f));
        continue;
      }
      if ((k === 'actions' || k === 'steps') && Array.isArray(v)) {
        out[k] = v.map((s) => (s && typeof s === 'object'
          ? { action: s.action || s.type, selector: s.selector, value: (s.value ?? s.text) != null ? (full ? (s.value ?? s.text) : { len: String(s.value ?? s.text).length }) : undefined }
          : s));
        continue;
      }
      if (k === 'value' && (tool === 'manage_storage_and_cookies' || tool === 'get_storage')) { out[k] = maskValue(v); continue; }
      if (k === 'value' || SECRET_TEXT.has(k)) { out[k] = full ? v : summarize(v); continue; }
      if (URLISH.has(k) && typeof v === 'string') { out[k] = full ? v : originPath(v); continue; }
      if (typeof v === 'string') { out[k] = v.length > MAX_STRING && !full ? summarize(v) : v; continue; }
      if (v && typeof v === 'object') {
        const json = JSON.stringify(v);
        out[k] = json.length > MAX_STRING && !full ? summarize(json) : v;
        continue;
      }
      out[k] = v;
    }
    return out;
  }

  // Cap one audit event at maxBytes (default 2 KB, the extension ring) by replacing args.
  function capEvent(event, maxBytes) {
    maxBytes = maxBytes || 2048;
    const s = JSON.stringify(event);
    if (s.length <= maxBytes) return event;
    return Object.assign({}, event, { args: { truncated: true, len: JSON.stringify(event.args || {}).length } });
  }

  return { maskValue, redactArgs, capEvent, originPath };
});
