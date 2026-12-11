// Vault credential resolution and secret scrubbing (trust pack design 6.2, 6.5 items 10/13/14,
// 6.6 item 4, 6.7 item 1). Secrets are read from the customer's own vault CLI at fill time and
// never stored on disk by XtraDevPilot.
import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const core = createRequire(import.meta.url)('../../extension/policy-core.js');
const IS_WIN = process.platform === 'win32';

export class VaultError extends Error {
  constructor(message, code, exitCode) { super(message); this.code = code; this.exitCode = exitCode; }
}
const denied = (m) => new VaultError(`[CREDENTIAL_DENIED] ${m}`, 'CREDENTIAL_DENIED', 2);
const unavailable = (m) => new VaultError(`[CREDENTIAL_UNAVAILABLE] ${m}`, 'CREDENTIAL_UNAVAILABLE', 1);

/** {scheme, parts}; throws [CREDENTIAL_DENIED] for a bad ref. */
export function parseRef(ref) {
  try { return core.parseCredentialRef(ref); } catch (e) { throw denied(`bad credential ref: ${e.message}`); }
}

// Shell metacharacters that must never reach cmd.exe (6.5 item 14). Ref segments already
// exclude them; this is a second check right before execution.
const CMD_UNSAFE = /[&|<>^"%!\r\n]/;

/** Full path of a CLI, or null. */
export function whichCli(name) {
  try {
    const out = execFileSync(IS_WIN ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'where.exe') : 'which', [name],
      // cwd = System32: where.exe searches the current folder first, and the bridge often runs
      // in an untrusted project folder (binary planting).
      { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], cwd: IS_WIN ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32') : '/' });
    const first = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    // Prefer a real executable over a script wrapper when both exist.
    return first.find((p) => /\.exe$/i.test(p)) || first[0] || null;
  } catch (e) { return null; }
}

/** Default runner: execFile, or cmd.exe /d /s /c for .cmd/.bat wrappers, 15 s, no shell. */
export function defaultRunner(cmd, args, { env } = {}) {
  return new Promise((resolve) => {
    const full = whichCli(cmd);
    if (!full) return resolve({ code: 127, stdout: '', stderr: `${cmd} not found` });
    let file = full, argv = args;
    if (IS_WIN && /\.(cmd|bat)$/i.test(full)) {
      if (CMD_UNSAFE.test(full) || args.some((a) => CMD_UNSAFE.test(a))) return resolve({ code: 2, stdout: '', stderr: 'unsafe argument' });
      file = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
      argv = ['/d', '/s', '/c', `"${[`"${full}"`, ...args.map((a) => `"${a}"`)].join(' ')}"`];
    }
    execFile(file, argv, { cwd: path.dirname(full), timeout: 15000, windowsHide: true, env: env || process.env, maxBuffer: 1024 * 1024, windowsVerbatimArguments: file.endsWith('cmd.exe') },
      (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') }));
  });
}

/** The CLI command for a parsed ref. */
export function commandFor({ scheme, parts }) {
  if (scheme === 'op') return ['op', ['read', '--no-newline', `op://${parts.join('/')}`]];
  if (scheme === 'bw') return ['bw', ['get', parts[1], parts[0]]];
  if (scheme === 'akv') return ['az', ['keyvault', 'secret', 'show', '--vault-name', parts[0], '--name', parts[1], '--query', 'value', '-o', 'tsv']];
  return null;
}

const strip = (s, secret) => String(s || '').replace(/[A-Za-z0-9+/=_-]{24,}/g, '[…]').slice(0, 300) + (secret ? '' : '');

/**
 * Resolve a secret. Never returns an empty string.
 * @param {string} ref
 * @param {{runner?: Function, env?: object, forbiddenEnv?: string[]}} opts
 */
export async function resolveSecret(ref, opts = {}) {
  const parsed = parseRef(ref);
  if (parsed.parts[parsed.parts.length - 1] === '*') throw denied('a ref to fill must name one field, not *');
  const env = opts.env || process.env;
  if (parsed.scheme === 'env') {
    const name = parsed.parts[0];
    if ((opts.forbiddenEnv || []).includes(name)) throw denied(`env://${name} is reserved`);
    const v = env[name];
    if (!v) throw unavailable(`environment variable ${name} is not set for the bridge`);
    return v;
  }
  if (parsed.scheme === 'bw' && !env.BW_SESSION) throw unavailable('Bitwarden is locked: run `bw unlock` and set BW_SESSION for the bridge');
  const [cmd, args] = commandFor(parsed);
  const runner = opts.runner || defaultRunner;
  const r = await runner(cmd, args, { env });
  if (r.code === 127) throw unavailable(`${cmd} not found; install the ${cmd === 'op' ? '1Password' : cmd === 'bw' ? 'Bitwarden' : 'Azure'} CLI and sign in`);
  if (r.code !== 0) throw unavailable(`${cmd} failed (exit ${r.code}): ${strip(r.stderr)}`);
  const value = r.stdout.replace(/\r?\n$/, '');
  if (!value) throw unavailable(`${cmd} returned an empty secret for ${ref}`);
  return value;
}

// ---------------------------------------------------------------- scrubbing (6.5 item 10)
const secrets = new Set();
function forms(v) {
  const out = new Set([v]);
  try { out.add(encodeURIComponent(v)); out.add(encodeURIComponent(v).replace(/%20/g, '+')); } catch (e) {}
  out.add(JSON.stringify(v).slice(1, -1));
  out.add(v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
  return [...out].filter((f) => f.length >= 4).sort((a, b) => b.length - a.length);
}
let FORMS = [];

/** Remember a secret this process handled; scrubbing then hides it everywhere. */
export function registerSecret(value) {
  if (typeof value !== 'string' || value.length < 4 || secrets.has(value)) return;
  secrets.add(value);
  // Longest first across all secrets, so a short secret never cuts into a longer one.
  FORMS = [...new Set([...secrets].flatMap(forms))].sort((a, b) => b.length - a.length);
}
export function hasSecrets() { return FORMS.length > 0; }

/** Replace any registered secret (and its URL/JSON/HTML forms) with [SECRET]. */
export function scrub(text) {
  if (!FORMS.length || typeof text !== 'string' || !text) return { text, count: 0 };
  let out = text, count = 0;
  for (const f of FORMS) {
    if (out.indexOf(f) < 0) continue;
    const parts = out.split(f);
    count += parts.length - 1;
    out = parts.join('[SECRET]');
  }
  return { text: out, count };
}
export function scrubValue(value) {
  if (!FORMS.length) return { value, count: 0 };
  let count = 0;
  const walk = (v) => {
    if (typeof v === 'string') { const r = scrub(v); count += r.count; return r.text; }
    if (typeof v === 'number' && secrets.has(String(v))) { count += 1; return '[SECRET]'; } // a numeric PIN or code
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') { const o = {}; for (const [k, x] of Object.entries(v)) { const rk = scrub(k); count += rk.count; o[rk.text] = walk(x); } return o; }
    return v;
  };
  return { value: walk(value), count };
}
export function _resetForTests() { secrets.clear(); FORMS = []; }
