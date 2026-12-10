// `xtradevpilot policy apply` (Phase 2 design 6.3, 6.8 M7, 6.9 items 4 and 6): validate,
// back up and install a policy for this user or (elevated) for the whole machine.
import fs from 'node:fs';
import path from 'node:path';
import { validatePolicy, policyFiles } from './index.js';
import { machineDir } from '../util/safe-path.js';
import { assertElevated, prepareMachineDir, writeFileSecure, removeWithBackup } from '../util/machine-write.js';

export class ApplyError extends Error {
  constructor(message, exitCode = 2, code = 'POLICY_INVALID') { super(message); this.exitCode = exitCode; this.code = code; }
}

export function targetFor(machine) {
  return machine ? path.join(machineDir(), 'policy.json') : policyFiles().user;
}

function readDoc(file) {
  if (!fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return { '(unreadable)': true }; }
}

/** Top-level key diff of two policy documents. */
export function diffDocs(before, after) {
  const a = before || {}, b = after || {};
  const diff = { added: {}, removed: {}, changed: {} };
  for (const k of Object.keys(b)) {
    if (!(k in a)) diff.added[k] = b[k];
    else if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) diff.changed[k] = { before: a[k], after: b[k] };
  }
  for (const k of Object.keys(a)) if (!(k in b)) diff.removed[k] = a[k];
  return diff;
}

export function applyPolicy({ file, machine = false, dryRun = false } = {}) {
  if (!file) throw new ApplyError('policy apply needs a policy file (or --remove).', 2, 'BAD_INPUT');
  let doc;
  try { doc = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')); } catch (e) {
    throw new ApplyError(`cannot read ${file}: ${e.message}`, 2);
  }
  const v = validatePolicy(doc, machine ? 'machine' : 'user');
  if (!v.ok) throw new ApplyError(v.error, 2);
  if (machine) assertElevated();
  const target = targetFor(machine);
  const before = readDoc(target);
  const result = { scope: machine ? 'machine' : 'user', target, dryRun, removed: false, backup: null, warnings: v.warnings, diff: diffDocs(before, doc) };
  if (dryRun) return result;
  if (machine) prepareMachineDir(path.dirname(target));
  else fs.mkdirSync(path.dirname(target), { recursive: true });
  const w = writeFileSecure(target, JSON.stringify(doc, null, 2) + '\n');
  result.backup = w.backup;
  return result;
}

export function removePolicy({ machine = false, dryRun = false } = {}) {
  const target = targetFor(machine);
  const before = readDoc(target);
  const result = { scope: machine ? 'machine' : 'user', target, dryRun, removed: false, backup: null, warnings: [], diff: diffDocs(before, {}) };
  if (!fs.existsSync(target)) return { ...result, warnings: ['nothing to remove'] };
  if (machine) assertElevated();
  if (dryRun) return { ...result, removed: true };
  if (machine) prepareMachineDir(path.dirname(target));
  const r = removeWithBackup(target);
  return { ...result, removed: !!r, backup: r ? r.backup : null };
}
