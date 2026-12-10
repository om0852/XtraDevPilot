// Redaction for anything XtraDevPilot writes to disk (HAR exports, REA evidence) and,
// later, for audit records. Levels: 'off' (raw), 'mask' (first 4 chars + '…'),
// 'drop' (value removed).

import { createRequire } from 'node:module';

// Shared with the extension (14.10 R5): masking and audit-argument summaries.
const core = createRequire(import.meta.url)('../../extension/redact-core.cjs');
export const maskValue = core.maskValue;
export const redactArgs = core.redactArgs;
export const capEvent = core.capEvent;

const DEFAULT_SECRET_HEADERS = ['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key', 'x-auth-token', 'x-csrf-token', 'x-xsrf-token'];

function redactOne(value, level) {
  if (level === 'off') return value;
  if (level === 'drop') return undefined;
  return maskValue(value);
}

/** Redact an array of cookies ({name, value, ...}), or a single cookie object. */
export function redactCookies(list, level = 'mask') {
  if (level === 'off' || !list || typeof list !== 'object') return list;
  if (!Array.isArray(list)) return redactCookies([list], level)[0];
  return list.map((c) => {
    if (!c || typeof c !== 'object') return c;
    const out = { ...c };
    if (level === 'drop') delete out.value;
    else out.value = maskValue(out.value);
    return out;
  });
}

/** Redact every value of a key/value object, or of {localStorage, sessionStorage, cookies}. */
export function redactStorage(obj, level = 'mask') {
  if (!obj || typeof obj !== 'object' || level === 'off') return obj;
  // A single entry from MANAGE_STORAGE get: {key, value} - mask the value only.
  const keys = Object.keys(obj);
  if (keys.length <= 3 && 'key' in obj && 'value' in obj && typeof obj.key === 'string') {
    const out = { ...obj };
    if (level === 'drop') delete out.value; else out.value = maskValue(out.value);
    return out;
  }
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = redactStorage(v, level);
    else if (typeof v === 'string' && /^cookies?$/i.test(k)) out[k] = v.split(/;\s*/).filter(Boolean).map((pair) => {
      const i = pair.indexOf('=');
      return i < 0 ? pair : `${pair.slice(0, i)}=${redactOne(pair.slice(i + 1), level) ?? ''}`;
    }).join('; ');
    else {
      const r = redactOne(v, level);
      if (r !== undefined) out[k] = r;
    }
  }
  return out;
}

function isSecretHeader(name, patterns) {
  const n = String(name || '').toLowerCase();
  if (DEFAULT_SECRET_HEADERS.includes(n)) return true;
  return patterns.some((re) => re.test(n));
}

function redactHeaderList(headers, level, patterns) {
  if (!Array.isArray(headers)) return headers;
  const out = [];
  for (const h of headers) {
    if (h && isSecretHeader(h.name, patterns)) {
      if (level === 'drop') continue;
      out.push({ ...h, value: maskValue(h.value) });
    } else {
      out.push(h);
    }
  }
  return out;
}

/** Entries of a HAR given as {log:{entries}} or {entries}. */
export function harEntries(har) {
  if (!har || typeof har !== 'object') return [];
  if (har.log && Array.isArray(har.log.entries)) return har.log.entries;
  if (Array.isArray(har.entries)) return har.entries;
  return [];
}

/**
 * Mask auth headers and cookies in a HAR ({log:{entries}} or {entries}). Returns a copy.
 * @param {object} har
 * @param {'off'|'mask'|'drop'} level
 * @param {(string|RegExp)[]} extraPatterns more header names to treat as secret (regex source or RegExp)
 */
export function redactHarHeaders(har, level = 'mask', extraPatterns = []) {
  if (!har || typeof har !== 'object' || level === 'off') return har;
  const patterns = extraPatterns.map((p) => (p instanceof RegExp ? new RegExp(p.source, p.flags.replace(/[gy]/g, '')) : new RegExp(String(p), 'i')));
  const fixEntry = (e) => {
    if (!e || typeof e !== 'object') return e;
    const out = { ...e };
    if (e.request) {
      out.request = { ...e.request, headers: redactHeaderList(e.request.headers, level, patterns), cookies: redactCookies(e.request.cookies, level) };
    }
    if (e.response) {
      out.response = { ...e.response, headers: redactHeaderList(e.response.headers, level, patterns), cookies: redactCookies(e.response.cookies, level) };
    }
    return out;
  };
  if (har.log && Array.isArray(har.log.entries)) {
    return { ...har, log: { ...har.log, entries: har.log.entries.map(fixEntry) } };
  }
  if (Array.isArray(har.entries)) return { ...har, entries: har.entries.map(fixEntry) };
  return har;
}
