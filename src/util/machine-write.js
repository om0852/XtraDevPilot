// Machine-wide files (machine policy, machine license) written safely (Phase 2 design 6.8 B1,
// 6.9 item 6):
//  - real elevation is required (Windows: High or System integrity level; POSIX: root);
//  - the folder and file must not be links (a normal user could plant a junction);
//  - on Windows the folder's owner is reset to Administrators and its ACL to
//    Administrators/SYSTEM full, Users read, BEFORE anything is written;
//  - files are written to a random temp name with 'wx', then renamed; the old file is backed up.
// Test mode (NODE_ENV=test + XTRADEVPILOT_MACHINE_DIR, without XDP_TEST_ACL=1) skips the
// elevation check and the ACL commands, so non-elevated CI exercises the file logic.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const IS_WIN = process.platform === 'win32';
// Full paths, so a whoami.exe/icacls.exe planted in the current folder is never run (review #4).
const SYS32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const WHOAMI = IS_WIN ? path.join(SYS32, 'whoami.exe') : 'whoami';
const ICACLS = IS_WIN ? path.join(SYS32, 'icacls.exe') : 'icacls';

export class MachineWriteError extends Error {
  constructor(message, code = 'NOT_ELEVATED', exitCode = 6) { super(message); this.code = code; this.exitCode = exitCode; }
}

export function testMode() {
  return process.env.NODE_ENV === 'test' && !!process.env.XTRADEVPILOT_MACHINE_DIR && process.env.XDP_TEST_ACL !== '1';
}

export function isElevated() {
  if (!IS_WIN) return typeof process.getuid === 'function' && process.getuid() === 0;
  try {
    const out = execFileSync(WHOAMI, ['/groups'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    return /S-1-16-12288|S-1-16-16384/.test(out); // High / System mandatory level
  } catch (e) { return false; }
}

export function assertElevated() {
  if (testMode()) return;
  if (!isElevated()) {
    throw new MachineWriteError(`[NOT_ELEVATED] Machine-wide changes need ${IS_WIN ? 'an elevated PowerShell (Run as administrator)' : 'root (sudo)'}.`);
  }
}

function assertNotLink(p) {
  let st;
  try { st = fs.lstatSync(p); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  if (st.isSymbolicLink()) throw new MachineWriteError(`[UNSAFE_PATH] ${p} is a link or junction; refusing to write through it.`, 'UNSAFE_PATH', 1);
}

const run = (cmd, args) => execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

// The parent may be a system link owned by root (macOS: /etc -> /private/etc); any other
// link in the parent is refused (review #1).
function assertParentSafe(parent) {
  let st;
  try { st = fs.lstatSync(parent); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  if (st.isSymbolicLink() && (IS_WIN || st.uid !== 0)) throw new MachineWriteError(`[UNSAFE_PATH] ${parent} is a link or junction; refusing to write through it.`, 'UNSAFE_PATH', 1);
}

/** Create the machine folder (if needed) and lock it down before any write. */
export function prepareMachineDir(dir) {
  assertNotLink(dir);
  assertParentSafe(path.dirname(dir));
  fs.mkdirSync(dir, { recursive: true });
  assertNotLink(dir);
  if (testMode()) return;
  if (IS_WIN) {
    // Well-known SIDs: S-1-5-32-544 Administrators, S-1-5-18 SYSTEM, S-1-5-32-545 Users.
    // /T /C: also files already in the folder (a pre-planted policy.json keeps no special rights).
    run(ICACLS, [dir, '/setowner', '*S-1-5-32-544', '/T', '/C']);
    run(ICACLS, [dir, '/reset', '/T', '/C']);
    run(ICACLS, [dir, '/inheritance:r', '/grant:r', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-545:(OI)(CI)RX']);
    for (const f of fs.readdirSync(dir)) { try { fs.chmodSync(path.join(dir, f), 0o666); } catch (e) {} } // clear read-only
  } else {
    fs.chownSync(dir, 0, 0);
    fs.chmodSync(dir, 0o755);
  }
}

/** <target>.bak-YYYYMMDD-HHMMSS-mmm, with -2, -3 ... on collision. */
export function backupName(target) {
  const d = new Date();
  const p2 = (n, w = 2) => String(n).padStart(w, '0');
  const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}-${p2(d.getMilliseconds(), 3)}`;
  let name = `${target}.bak-${stamp}`;
  for (let i = 2; fs.existsSync(name); i++) name = `${target}.bak-${stamp}-${i}`;
  return name;
}

/** Atomic write with backup. Returns {target, backup|null}. */
export function writeFileSecure(target, content, { backup = true } = {}) {
  assertNotLink(target);
  let bak = null;
  if (backup && fs.existsSync(target)) {
    bak = backupName(target);
    fs.copyFileSync(target, bak, fs.constants.COPYFILE_EXCL);
  }
  const tmp = `${target}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, content, { flag: 'wx', mode: 0o644 });
  try { fs.renameSync(tmp, target); } catch (e) { try { fs.unlinkSync(tmp); } catch (e2) {} throw e; }
  if (!IS_WIN && !testMode() && typeof process.getuid === 'function' && process.getuid() === 0) {
    try { fs.chownSync(target, 0, 0); fs.chmodSync(target, 0o644); } catch (e) {}
  }
  return { target, backup: bak };
}

/** Move the file to a backup name (reversible removal). Returns {backup} or null. */
export function removeWithBackup(target) {
  assertNotLink(target);
  if (!fs.existsSync(target)) return null;
  const bak = backupName(target);
  fs.renameSync(target, bak);
  return { backup: bak };
}
