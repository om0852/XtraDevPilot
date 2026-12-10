// XtraDevPilot PII detection and masking: pure, shared by the bridge (require), the
// extension service worker and the page (importScripts / content script).
// Design: docs/designs/2026-12-10-enterprise-trust-pack.md 6.1, 6.5, 6.6 item 4.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.XdpPiiCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DETECTORS = ['email', 'phone', 'card', 'aadhaar', 'pan', 'ssn', 'iban', 'ipv4', 'jwt', 'apiKey'];
  const DEFAULT_DETECTORS = DETECTORS.filter((d) => d !== 'ipv4');
  const MODE_RANK = { off: 0, mask: 1, block: 2 };
  const SKIP_KEY = /(Path|Dir|File|To)$|^(manifestPath|durationMs)$/;
  const CHUNK = 65536, OVERLAP = 512;

  // ---------------------------------------------------------------- checksums
  function luhn(digits) {
    let sum = 0, alt = false;
    for (let i = digits.length - 1; i >= 0; i--) {
      let n = digits.charCodeAt(i) - 48;
      if (alt) { n *= 2; if (n > 9) n -= 9; }
      sum += n; alt = !alt;
    }
    return sum % 10 === 0;
  }
  const V_D = [[0,1,2,3,4,5,6,7,8,9],[1,2,3,4,0,6,7,8,9,5],[2,3,4,0,1,7,8,9,5,6],[3,4,0,1,2,8,9,5,6,7],[4,0,1,2,3,9,5,6,7,8],[5,9,8,7,6,0,4,3,2,1],[6,5,9,8,7,1,0,4,3,2],[7,6,5,9,8,2,1,0,4,3],[8,7,6,5,9,3,2,1,0,4],[9,8,7,6,5,4,3,2,1,0]];
  const V_P = [[0,1,2,3,4,5,6,7,8,9],[1,5,7,6,2,8,3,0,9,4],[5,8,0,3,7,9,6,1,4,2],[8,9,1,6,0,4,3,5,2,7],[9,4,5,3,1,2,6,8,7,0],[4,2,8,6,5,7,3,9,0,1],[2,7,9,3,8,0,6,4,1,5],[7,0,4,6,9,1,3,2,5,8]];
  function verhoeff(digits) {
    let c = 0;
    const a = digits.split('').reverse().map(Number);
    for (let i = 0; i < a.length; i++) c = V_D[c][V_P[i % 8][a[i]]];
    return c === 0;
  }
  function ibanOk(s) {
    const t = (s.slice(4) + s.slice(0, 4)).toUpperCase();
    let rem = 0;
    for (const ch of t) {
      const v = /[0-9]/.test(ch) ? ch : String(ch.charCodeAt(0) - 55);
      for (const d of v) rem = (rem * 10 + (d.charCodeAt(0) - 48)) % 97;
    }
    return rem === 1;
  }
  function cardPrefixOk(d) {
    const p2 = +d.slice(0, 2), p3 = +d.slice(0, 3), p4 = +d.slice(0, 4);
    return d[0] === '4' || (p2 >= 51 && p2 <= 55) || (p4 >= 2221 && p4 <= 2720) || p2 === 34 || p2 === 37
      || p4 === 6011 || p2 === 65 || (p3 >= 644 && p3 <= 649) || p2 === 60 || p2 === 81 || p2 === 82 || p3 === 508
      || (p4 >= 3528 && p4 <= 3589) || p2 === 36 || p2 === 38 || (p3 >= 300 && p3 <= 305);
  }

  // ---------------------------------------------------------------- detectors
  // Each: { re (global, linear), ok(match, cfg) -> boolean }
  const ASSET_TLD = /^(png|jpe?g|gif|svg|webp|css|js|map|ico|woff2?)$/i;
  const D = {
    email: {
      re: /[A-Za-z0-9._%+-]{1,64}@([A-Za-z0-9-]{1,63}\.)+([A-Za-z]{2,24})\b/g,
      ok: (m, cfg) => {
        const domain = m.slice(m.indexOf('@') + 1).toLowerCase();
        const tld = domain.slice(domain.lastIndexOf('.') + 1);
        if (ASSET_TLD.test(tld)) return false;
        return !cfg.allowDomains.some((a) => domain === a || domain.endsWith('.' + a));
      }
    },
    phone: {
      re: /(?<![\w+])(?:\+\d{1,3}[\s.-]?)?(?:\(\d{2,5}\)[\s.-]?)?\d{2,5}(?:[\s.-]\d{2,5}){1,4}(?![\w])|(?<![\w+])\+\d{8,15}(?!\d)/g,
      ok: (m) => {
        const digits = m.replace(/\D/g, '');
        if (digits.length < 10 || digits.length > 15) return false;
        return m.startsWith('+') || /[\s.()-]/.test(m);
      }
    },
    card: {
      re: /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g,
      ok: (m) => { const d = m.replace(/\D/g, ''); return d.length >= 13 && d.length <= 19 && cardPrefixOk(d) && luhn(d); }
    },
    aadhaar: {
      re: /(?<!\d)[2-9]\d{3}[ -]?\d{4}[ -]?\d{4}(?!\d)/g,
      ok: (m) => { const d = m.replace(/\D/g, ''); return d.length === 12 && verhoeff(d); }
    },
    pan: { re: /\b[A-Z]{3}[ABCFGHLJPT][A-Z]\d{4}[A-Z]\b/g, ok: () => true },
    ssn: {
      re: /(?<!\d)\d{3}-\d{2}-\d{4}(?!\d)/g,
      ok: (m) => { const a = +m.slice(0, 3); return a !== 0 && a !== 666 && a < 900 && m.slice(4, 6) !== '00' && m.slice(7) !== '0000'; }
    },
    iban: {
      re: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\b/g,
      ok: (m) => { const s = m.replace(/ /g, ''); return s.length >= 15 && s.length <= 34 && ibanOk(s); }
    },
    ipv4: {
      re: /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\d.])/g,
      ok: (m) => !/^(127\.|0\.|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.)/.test(m)
    },
    jwt: { re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, ok: () => true },
    apiKey: {
      re: /\b(?:sk-[A-Za-z0-9_-]{20,}|sk_live_[A-Za-z0-9]{16,}|pk_live_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{60,}|xox[abpr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/g,
      ok: () => true
    }
  };
  // Order matters: specific, checksummed types first, so a card is not also called a phone.
  const ORDER = ['jwt', 'apiKey', 'email', 'iban', 'card', 'aadhaar', 'pan', 'ssn', 'ipv4', 'phone'];

  // ---------------------------------------------------------------- policy
  // Reject a quantified group whose body has a quantifier or an alternation at any depth, e.g.
  // (a+)+, ((a+))+, (a|a)+ (catastrophic backtracking).
  function unsafeRegex(src) {
    const stack = [];
    for (let i = 0; i < src.length; i++) {
      const ch = src[i];
      if (ch === '\\') { i++; continue; }
      if (ch === '[') { while (i < src.length && src[i] !== ']') { if (src[i] === '\\') i++; i++; } continue; }
      if (ch === '(') { stack.push({ risky: false }); continue; }
      if (ch === ')') {
        const g = stack.pop() || { risky: false };
        const next = src[i + 1];
        if (g.risky && (next === '+' || next === '*' || next === '{' || next === '?')) return true;
        if (stack.length && g.risky) stack[stack.length - 1].risky = true;
        continue;
      }
      if ((ch === '+' || ch === '*' || ch === '{' || ch === '|') && stack.length) stack[stack.length - 1].risky = true;
    }
    return false;
  }
  function compileCustom(list) {
    const out = [];
    for (const c of list || []) {
      if (!c || typeof c.pattern !== 'string' || c.pattern.length > 200) throw new Error(`[POLICY_INVALID] pii.custom ${c && c.name}: pattern must be at most 200 characters`);
      if (unsafeRegex(c.pattern) || /\\[1-9]|\\k</.test(c.pattern)) throw new Error(`[POLICY_INVALID] pii.custom ${c.name}: nested quantifiers and backreferences are not allowed`);
      let re;
      try { re = new RegExp(c.pattern, 'gi'); } catch (e) { throw new Error(`[POLICY_INVALID] pii.custom ${c.name}: ${e.message}`); }
      out.push({ name: c.name, re });
    }
    return out;
  }

  /** Merge the `pii` sections of the policy layers (6.6 item 3). Null when off. */
  function compilePii(layers) {
    let mode = 'off', detSet = null, screenshots = null, allow = null;
    const custom = [];
    for (const l of layers || []) {
      const p = l && l.doc && l.doc.pii;
      if (!p) continue;
      if (p.mode && MODE_RANK[p.mode] > MODE_RANK[mode]) mode = p.mode;
      if (Array.isArray(p.detectors)) { detSet = detSet || new Set(); for (const d of p.detectors) detSet.add(d); }
      if (Array.isArray(p.custom)) custom.push(...compileCustom(p.custom));
      if (Array.isArray(p.allowDomains)) {
        const mine = p.allowDomains.map((d) => String(d).toLowerCase().replace(/^\*\./, ''));
        allow = allow === null ? mine : allow.filter((d) => mine.includes(d));
      }
      if (p.screenshots === 'mask') screenshots = 'mask';
      else if (p.screenshots === 'off' && screenshots === null) screenshots = 'off';
    }
    if (mode === 'off') return null;
    return {
      mode,
      detectors: detSet || new Set(DEFAULT_DETECTORS),
      custom,
      allowDomains: allow || [],
      screenshots: screenshots === 'off' ? 'off' : 'mask'
    };
  }

  // ---------------------------------------------------------------- scanning
  function scanChunk(text, cfg, counts) {
    let out = text;
    for (const type of ORDER) {
      if (!cfg.detectors.has(type)) continue;
      const det = D[type];
      det.re.lastIndex = 0;
      out = out.replace(det.re, (m) => {
        if (m.includes('[PII:')) return m;
        if (!det.ok(m, cfg)) return m;
        counts[type] = (counts[type] || 0) + 1;
        return `[PII:${type}]`;
      });
    }
    for (const c of cfg.custom) {
      c.re.lastIndex = 0;
      out = out.replace(c.re, (m) => { if (!m || m.includes('[PII:') || /^PII:\w*$/.test(m)) return m; counts[c.name] = (counts[c.name] || 0) + 1; return `[PII:${c.name}]`; });
    }
    return out;
  }

  /** Mask PII in a string. Long strings are scanned in 64 KB chunks with an overlap. */
  function scanText(text, cfg) {
    const counts = {};
    if (!cfg || typeof text !== 'string' || !text) return { text, counts };
    if (text.length <= CHUNK) return { text: scanChunk(text, cfg, counts), counts };
    let out = '';
    let pos = 0;
    while (pos < text.length) {
      // Extend the chunk to a whitespace boundary within the overlap, so a match is never cut.
      let end = Math.min(text.length, pos + CHUNK);
      if (end < text.length) {
        // Only split at whitespace with no digit on either side: cards, phones and IBANs
        // contain spaces between digits, so they are never cut.
        const win = text.slice(end - 1, Math.min(text.length, end + OVERLAP));
        const m = /[^\d\s]\s+(?=[^\d\s])/.exec(win);
        // No such whitespace (minified text): split after a character that no detector matches
        // across (quote, bracket, angle bracket, comma, semicolon).
        const m2 = m ? null : /["'<>{}\[\](),;](?=[^\d])/.exec(win);
        end = m ? end - 1 + m.index + 1 : m2 ? end - 1 + m2.index + 1 : Math.min(text.length, end + OVERLAP);
      }
      out += scanChunk(text.slice(pos, end), cfg, counts);
      pos = end;
    }
    return { text: out, counts };
  }

  function addCounts(into, from) { for (const [k, v] of Object.entries(from)) into[k] = (into[k] || 0) + v; return into; }

  /** Walk a result (string, array, object): mask values and keys; skip path-like keys. */
  function scanValue(value, cfg) {
    const counts = {};
    if (!cfg) return { value, counts };
    const walk = (v, key) => {
      if (typeof v === 'string') {
        if (key && SKIP_KEY.test(key)) return v;
        const r = scanText(v, cfg); addCounts(counts, r.counts); return r.text;
      }
      if (Array.isArray(v)) return v.map((x) => walk(x, null));
      if (v && typeof v === 'object') {
        const o = {};
        for (const [k, x] of Object.entries(v)) {
          const rk = scanText(k, cfg); addCounts(counts, rk.counts);
          o[rk.text] = walk(x, k);
        }
        return o;
      }
      return v;
    };
    return { value: walk(value, null), counts };
  }

  function total(counts) { let n = 0; for (const v of Object.values(counts || {})) n += v; return n; }

  return { DETECTORS, DEFAULT_DETECTORS, compilePii, compileCustom, scanText, scanValue, total, luhn, verhoeff, ibanOk };
});
