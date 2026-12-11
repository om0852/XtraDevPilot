// Path safety for every file the bridge or CLI reads or writes on an agent's or a web
// page's behalf. Two jobs:
//  * safeJoin(base, rel): join a page-derived relative path (sourcemap source, downloaded
//    asset name) under base, or return null if it would escape base.
//  * resolveWithin(roots, p, {mode}): resolve an agent-supplied path and refuse it when it
//    is outside the allowed roots (if any) or inside the built-in deny list (the bridge's
//    own secrets, SSH keys, machine policy).
import fs from 'fs';
import os from 'os';
import path from 'path';

const IS_WIN = process.platform === 'win32';

export class PathPolicyError extends Error {
  constructor(message) {
    super(`[POLICY_DENIED] ${message}`);
    this.code = 'POLICY_DENIED';
  }
}

function expandHome(p) {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function norm(p) {
  const r = path.resolve(p);
  return IS_WIN ? r.toLowerCase() : r;
}

function isInside(child, parent) {
  const c = norm(child);
  const pr = norm(parent);
  if (c === pr) return true;
  const withSep = pr.endsWith(path.sep) ? pr : pr + path.sep;
  return c.startsWith(withSep);
}

// realpath of the nearest existing ancestor, with the missing tail re-attached, so a
// symlinked directory cannot smuggle a not-yet-existing output file outside a root.
function realish(p, depth = 0) {
  let cur = path.resolve(p);
  const tail = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native ? fs.realpathSync.native(cur) : fs.realpathSync(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch (e) {
      // A dangling symlink: writing to it would create its target, so check the target.
      try {
        if (depth < 8 && fs.lstatSync(cur).isSymbolicLink()) {
          const target = path.resolve(path.dirname(cur), fs.readlinkSync(cur));
          const resolved = realish(target, depth + 1);
          return tail.length ? path.join(resolved, ...tail.reverse()) : resolved;
        }
      } catch (e2) {}
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

export function xtradevpilotHome() {
  return process.env.XTRADEVPILOT_HOME ? path.resolve(process.env.XTRADEVPILOT_HOME) : path.join(os.homedir(), '.xtradevpilot');
}

export function machineDir() {
  if (process.env.XTRADEVPILOT_MACHINE_DIR) return path.resolve(process.env.XTRADEVPILOT_MACHINE_DIR);
  return IS_WIN ? path.join(process.env.ProgramData || 'C:\\ProgramData', 'XtraDevPilot') : '/etc/xtradevpilot';
}

// Places an agent may never read or write through the bridge.
export function builtInDenyList() {
  const home = os.homedir();
  const list = [xtradevpilotHome(), path.join(home, '.ssh'), machineDir(),
    // The license signing key (owner tooling) and common credential stores.
    path.join(home, '.xtradevpilot-license-signing'),
    path.join(home, '.aws'), path.join(home, '.gnupg'), path.join(home, '.azure'), path.join(home, '.kube'),
    path.join(home, '.docker'), path.join(home, '.npmrc'), path.join(home, '.git-credentials')];
  if (process.env.XTRADEVPILOT_LICENSE_SIGNING_DIR) list.push(path.resolve(process.env.XTRADEVPILOT_LICENSE_SIGNING_DIR));
  return list;
}

/**
 * Join a page-derived relative path under base. Returns the absolute path, or null when
 * the result would escape base (../, absolute, drive letters, UNC, NUL bytes).
 */
export function safeJoin(base, rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0')) return null;
  const cleaned = rel.replace(/\\/g, '/');
  if (/^[a-zA-Z]:/.test(cleaned) || cleaned.startsWith('//')) return null;
  const parts = cleaned.split('/').filter((s) => s && s !== '.');
  if (!parts.length || parts.some((s) => s === '..')) return null;
  const full = path.resolve(base, ...parts);
  return isInside(full, base) && norm(full) !== norm(base) ? full : null;
}

/**
 * Resolve an agent-supplied path for reading or writing.
 * @param {string[]|undefined} roots allowed roots; undefined/empty = anywhere except the deny list
 * @param {string} p the path (absolute, ~-relative or relative to opts.base / cwd)
 * @param {{mode?: 'read'|'write', base?: string}} opts
 * @returns {string} absolute path
 * @throws {PathPolicyError}
 */
export function resolveWithin(roots, p, opts = {}) {
  if (typeof p !== 'string' || !p.trim()) throw new PathPolicyError('empty path');
  if (p.includes('\0')) throw new PathPolicyError('path contains a NUL byte');
  const raw = expandHome(p.trim());
  if (IS_WIN && /^[\\/]{2}/.test(raw)) throw new PathPolicyError(`network and device paths are not allowed: ${p}`);
  const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(opts.base || process.cwd(), raw);
  const real = realish(abs);
  for (const denied of builtInDenyList()) {
    if (isInside(abs, denied) || isInside(real, realish(denied))) {
      throw new PathPolicyError(`${opts.mode || 'access'} of ${abs} is not allowed (protected location)`);
    }
  }
  if (Array.isArray(roots) && roots.length) {
    const ok = roots.some((r) => {
      const rootAbs = path.resolve(expandHome(r));
      return isInside(real, realish(rootAbs));
    });
    if (!ok) throw new PathPolicyError(`${opts.mode || 'access'} of ${abs} is outside the allowed folders (${roots.join(', ')})`);
  }
  return abs;
}
