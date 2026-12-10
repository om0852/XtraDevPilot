// Node side of the policy engine (design 6.2, 14.3, 14.10): loads the machine and user
// policy files, keeps the managed layer each browser reports, and answers tool and path
// decisions for the bridge and the CLI. The rules themselves live in
// extension/policy-core.js, shared with the extension.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { xtradevpilotHome, machineDir, resolveWithin, PathPolicyError } from '../util/safe-path.js';

export const core = createRequire(import.meta.url)('../../extension/policy-core.js');

export function policyFiles() {
  return {
    machine: path.join(machineDir(), 'policy.json'),
    user: process.env.XTRADEVPILOT_POLICY_FILE ? path.resolve(process.env.XTRADEVPILOT_POLICY_FILE) : path.join(xtradevpilotHome(), 'policy.json')
  };
}

// --------------------------------------------------------------- file layers
// Re-read through an mtime/size check, at most every 2 s (14.8 m4), so editing the file
// takes effect without a restart and without fs.watch.
const CACHE_MS = 2000;
let cache = null; // { at, stamp, docs, layers, errors }

function stampOf(file) {
  try { const st = fs.statSync(file); return `${st.mtimeMs}:${st.size}`; } catch (e) { return 'none'; }
}

/** Validate a policy document; returns { ok, layer?, error? }. */
export function validatePolicy(doc, source = 'user') {
  const warnings = [];
  if (doc && typeof doc === 'object' && 'userLabel' in doc && !/^managed/.test(source)) {
    warnings.push('userLabel only has an effect in the Chrome managed policy; it is ignored in a policy file.');
  }
  try { return { ok: true, layer: core.compile(doc, source), warnings }; } catch (e) { return { ok: false, error: e.message, warnings }; }
}

function readFileLayer(source, file) {
  if (!fs.existsSync(file)) return { doc: null };
  let doc;
  try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    return { error: `[POLICY_INVALID] ${source} (${file}): not valid JSON: ${e.message}` };
  }
  const v = validatePolicy(doc, source);
  return v.ok ? { doc, layer: v.layer } : { error: `${v.error} (${file})` };
}

/**
 * The Node-side layers: default, machine (if present), user (if present).
 * An invalid file is reported in `errors`; decisions then fail closed (POLICY_INVALID).
 */
export function loadNodePolicy({ force = false } = {}) {
  const files = policyFiles();
  const stamp = `${stampOf(files.machine)}|${stampOf(files.user)}|${files.user}`;
  if (!force && cache && cache.stamp === stamp && Date.now() - cache.at < CACHE_MS) return cache;
  if (!force && cache && cache.stamp === stamp) { cache.at = Date.now(); return cache; }
  const docs = [];
  const layers = [core.defaultLayer()];
  const errors = [];
  for (const source of ['machine', 'user']) {
    const r = readFileLayer(source, files[source]);
    if (r.error) errors.push({ source, file: files[source], error: r.error });
    else if (r.doc) { docs.push({ source, doc: r.doc }); layers.push(r.layer); }
  }
  cache = { at: Date.now(), stamp, docs, layers, errors, hash: core.policyHash(docs) };
  return cache;
}

// --------------------------------------------------------------- managed layers
// One managed layer per connected browser (A.7 #6), keyed by its installSessionId.
const managed = new Map(); // key -> { source, doc, layer }

export function setManagedPolicy(key, doc) {
  const source = `managed:${key}`;
  if (doc == null || (typeof doc === 'object' && !Object.keys(doc).length)) { managed.delete(key); return { ok: true }; }
  const v = validatePolicy(doc, source);
  if (!v.ok) { managed.set(key, { source, doc, error: v.error }); return { ok: false, error: v.error }; }
  managed.set(key, { source, doc, layer: v.layer });
  return { ok: true };
}
export function clearManagedPolicy(key) { managed.delete(key); }
export function managedLayerDocs() { return [...managed.values()].map((m) => ({ source: m.source, doc: m.doc })); }

/** Layers for an action on one browser (managedKey) or, with no key, for Node-only tools:
 *  then every managed layer seen applies, each as its own layer (A.7 #6). */
export function layersFor(managedKey) {
  const node = loadNodePolicy();
  const out = [...node.layers];
  const errors = [...node.errors];
  const pick = managedKey != null ? [managed.get(managedKey)].filter(Boolean) : [...managed.values()];
  for (const m of pick) { if (m.layer) out.push(m.layer); else if (m.error) errors.push({ source: m.source, error: m.error }); }
  return { layers: out, errors };
}

/** Raw layer documents for the wire (14.10 R3): node layers, plus managed ones if asked. */
export function layerDocs({ includeManaged = true } = {}) {
  const docs = [...loadNodePolicy().docs];
  if (includeManaged) docs.push(...managedLayerDocs());
  return docs;
}

export function policyHashFor(managedKey) {
  const docs = [...loadNodePolicy().docs];
  const m = managedKey != null ? managed.get(managedKey) : null;
  if (m) docs.push({ source: m.source, doc: m.doc });
  return core.policyHash(docs);
}

/** True when any layer other than the built-in default exists (14.7 (4)). */
export function hasPolicy() {
  const node = loadNodePolicy();
  return node.docs.length > 0 || node.errors.length > 0 || managed.size > 0;
}

// --------------------------------------------------------------- decisions
/**
 * Decide a tool call on the Node side: tool and category rules (domains are left to the
 * extension, which knows real URLs). Returns core.decide()'s result; an invalid policy file
 * fails closed with code POLICY_INVALID (meta tools still pass).
 */
export function decideTool({ tool, args, managedKey, urls }) {
  const { layers, errors } = layersFor(managedKey);
  if (errors.length && core.TOOL_CATEGORY[tool] !== 'meta') {
    return { allow: false, code: 'POLICY_INVALID', rule: errors[0].error.replace(/^\[POLICY_INVALID\]\s*/, ''), category: core.TOOL_CATEGORY[tool] || null, categories: [], confirm: false, confirmCategories: [] };
  }
  return core.decide(layers, { tool, args, urls: urls || [] });
}

/**
 * Check an agent-supplied path against every layer's roots and the built-in deny list.
 * Returns the absolute path; throws PathPolicyError ([POLICY_DENIED] ...).
 */
export function checkPath(p, mode, { managedKey, base } = {}) {
  const { layers, errors } = layersFor(managedKey);
  if (errors.length) throw new PathPolicyError(`policy invalid, file access blocked until it is fixed: ${errors[0].error.replace(/^\[POLICY_INVALID\]\s*/, '')}`);
  const per = core.rootsPerLayer(layers, mode);
  let abs = resolveWithin(undefined, p, { mode, base });
  for (const { source, roots } of per) {
    try { abs = resolveWithin(roots, p, { mode, base }); } catch (e) {
      throw new PathPolicyError(`${source}: ${e.message.replace(/^\[POLICY_DENIED\]\s*/, '')}`);
    }
  }
  return abs;
}

export function readRootsSet(managedKey) {
  return core.rootsPerLayer(layersFor(managedKey).layers, 'read').length > 0;
}

export function effectiveFor(managedKey) { return core.effective(layersFor(managedKey).layers); }

/** Wire actions whose category currently needs a confirmation (14.10 R7). */
export function confirmActions(managedKey) {
  const cats = new Set(core.confirmCategoriesOf(layersFor(managedKey).layers));
  if (!cats.size) return [];
  // Composites may prompt for any category their steps can use (review #12).
  const POSSIBLE_SUBTOOLS = {
    batch_execute: ['click_element', 'type_text', 'scroll_page', 'wait_for_element'],
    batch_fill_form: ['type_text', 'click_element'],
    trace_action_network: ['click_element', 'type_text', 'get_network_logs'],
    export_rea_evidence: ['get_tab_info', 'export_har', 'get_clean_dom_snapshot', 'get_storage', 'manage_storage_and_cookies']
  };
  const needs = (tool) => cats.has(core.TOOL_CATEGORY[tool]) || (cats.has('file_write') && core.writesFile(tool));
  return Object.entries(core.ACTION_TOOL)
    .filter(([, tool]) => needs(tool) || (POSSIBLE_SUBTOOLS[tool] || []).some(needs))
    .map(([action]) => action);
}

export { PathPolicyError };
