import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { fork } from 'child_process';
import { BridgeClient } from './bridge-client.js';
import * as fmt from './formatters.js';
import { reconstructCodebaseFromDirectory, unpackSourceMap } from '../src/reconstruction/sourcemap-unpacker.js';
import { scanEndpoints } from '../src/reconstruction/endpoint-scanner.js';
import { buildReaEvidenceBundle, exportReaEvidenceToFile } from '../src/bridge/rea-exporter.js';
import { saveSources } from '../src/io/files.js';
import { redactHarHeaders } from '../src/redact/index.js';
import { loadLicense, verifyLicense, userLicensePath, machineLicensePath, requireFeature, LicenseError } from '../src/license/index.js';
import { exportAudit, ExportError } from '../src/audit/export.js';
import { applyPolicy, removePolicy, ApplyError } from '../src/policy/apply.js';
import { assertElevated, prepareMachineDir, writeFileSecure, MachineWriteError } from '../src/util/machine-write.js';
import * as policy from '../src/policy/index.js';
import * as vault from '../src/vault/index.js';
import { createAuditLog, auditDir } from '../src/audit/index.js';

// Agent-supplied paths: the built-in deny list plus the files.readRoots / writeRoots of the
// machine and user policy (offline the CLI cannot see the browser's managed policy; the
// machine policy is authoritative there, 14.8 M7).
// Error envelope of the Phase 2 commands (design 6.8/6.9): {"error":{code,message},"exitCode":N}.
function failNew(isJson, code, message, exitCode) {
  if (isJson) fmt.printJson({ error: { code, message }, exitCode });
  else console.error(fmt.error(message));
  return exitCode;
}
function phase2Error(e, isJson) {
  if (e instanceof LicenseError) return failNew(isJson, 'LICENSE_REQUIRED', e.message, 5);
  if (e instanceof MachineWriteError) return failNew(isJson, e.code, e.message, e.exitCode);
  if (e instanceof ExportError || e instanceof ApplyError) return failNew(isJson, e.code || 'BAD_INPUT', e.message, e.exitCode);
  if (e && e.code === 'POLICY_DENIED') return failNew(isJson, 'POLICY_DENIED', e.message, 1);
  return failNew(isJson, 'ERROR', String(e && e.message || e), 1);
}

const readPath = (p) => policy.checkPath(p, 'read');
const writePath = (p) => policy.checkPath(p, 'write');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Helper to parse flags and arguments manually for maximum compatibility
// Flags that never take a value, so "--json status" keeps "status" as the command.
export const BOOLEAN_FLAGS = new Set(['include-extension', 'machine', 'dry-run', 'remove', 'json', 'background', 'append', 'keystrokes', 'contains', 'help', 'h', 'version', 'v', 'no-maps', 'all', 'full', 'clean', 'c', 'clear', 'raw', 'global', 'cursor']);

export function parseArgs(rawArgs) {
  const flags = {};
  const positional = [];

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (arg.startsWith('--')) {
      const keyVal = arg.slice(2);
      if (keyVal.includes('=')) {
        const [k, ...v] = keyVal.split('=');
        flags[k] = v.join('=');
      } else if (BOOLEAN_FLAGS.has(keyVal)) {
        flags[keyVal] = true;
      } else {
        const next = rawArgs[i + 1];
        const isNegativeNum = next && /^-\d+(\.\d+)?$/.test(next);
        if (next && (!next.startsWith('-') || isNegativeNum)) {
          flags[keyVal] = next;
          i++;
        } else {
          flags[keyVal] = true;
        }
      }
    } else if (arg.startsWith('-') && arg.length > 1) {
      const shortKey = arg.slice(1);
      if (BOOLEAN_FLAGS.has(shortKey)) { flags[shortKey] = true; continue; }
      const next = rawArgs[i + 1];
      const isNegativeNum = next && /^-\d+(\.\d+)?$/.test(next);
      if (next && (!next.startsWith('-') || isNegativeNum)) {
        flags[shortKey] = next;
        i++;
      } else {
        flags[shortKey] = true;
      }
    } else {
      positional.push(arg);
    }
  }

  return { flags, positional };
}

function printHelp() {
  console.log(`
${fmt.bold(fmt.cyan('XtraDevPilot CLI'))} — Real-Browser AI Automation & Diagnostics

${fmt.bold('USAGE:')}
  devpilot <command> [arguments] [options]
  xtradevpilot <command> [arguments] [options]

${fmt.bold('COMMANDS:')}
  ${fmt.cyan('status')}                                Check connection to Chrome bridge
  ${fmt.cyan('browsers, list-browsers')}               List all connected browser sessions
  ${fmt.cyan('switch-browser <id>')}                   Switch active target browser session
  ${fmt.cyan('tabs, list-tabs')}                       List all open Chrome tabs
  ${fmt.cyan('open <url>')}                            Open a new tab or navigate to URL
  ${fmt.cyan('goto, navigate <url>')}                  Navigate active tab to URL
  ${fmt.cyan('tab-info')}                              Get active or targeted tab metadata
  ${fmt.cyan('dom')}                                   Get current HTML DOM (supports --clean, --selector)
  ${fmt.cyan('click <selector>')}                      Click an element
  ${fmt.cyan('drag <startX> <startY> <endX> <endY>')}  High-precision drag-and-drop / canvas drawing
  ${fmt.cyan('mouse <action>')}                        Coordinate mouse action (click, dblclick, move, drag)
  ${fmt.cyan('type <selector> <text>')}                Type text into an input field
  ${fmt.cyan('fill <jsonFile|jsonString>')}            Batch fill form inputs
  ${fmt.cyan('combobox <trigger> <option>')}           Select option from searchable combobox
  ${fmt.cyan('upload <filePath>')}                     Upload a local file to input[type=file]
  ${fmt.cyan('screenshot')}                            Capture visible viewport screenshot
  ${fmt.cyan('download-html')}                         Download live DOM or scoped feature HTML
  ${fmt.cyan('export-har')}                            Export network requests to standard HAR 1.2
  ${fmt.cyan('download-sources')}                      Download all client JS, CSS, images, and fonts
  ${fmt.cyan('unpack-sources, reconstruct')}           Reconstruct original project source tree from sourcemaps
  ${fmt.cyan('trace-action <selector>')}               Trace outgoing network calls triggered by UI action
  ${fmt.cyan('extract-endpoints [dir|har]')}           Discover API endpoints & generate OpenAPI 3.0 spec
  ${fmt.cyan('export-rea')}                            Export authenticated session to REA Evidence Bundle
  ${fmt.cyan('eval <javascript>')}                     Evaluate JS in page's main execution context
  ${fmt.cyan('assert <sel> <cond> [exp]')}             Run deterministic QA checks
  ${fmt.cyan('network')}                               Display recent HTTP network requests
  ${fmt.cyan('console')}                               Display recent browser console logs
  ${fmt.cyan('storage <local|session|cookie> <op>')}   Manage storage and cookies (get, set, clear)
  ${fmt.cyan('record <start|stop|status>')}            Record user actions into Playwright script
  ${fmt.cyan('audit <security|a11y>')}                 Run security or accessibility audit scan
  ${fmt.cyan('inject-css <cssString>')}                Inject CSS rules without page reload
  ${fmt.cyan('debug-layout')}                          Toggle red outline layout debug mode
  ${fmt.cyan('mcp')}                                   Launch stdio MCP server for IDEs
  ${fmt.cyan('init-skill')}                            Initialize AI agent skill for Antigravity, Cursor, and IDEs
  ${fmt.cyan('license <status|install <file>>')}       Show or install a Team/Enterprise license (offline)
  ${fmt.cyan('policy show|validate <file>')}           Show the policy in force / check a policy file
  ${fmt.cyan('policy apply <file> [--machine] [--dry-run]')} Install a policy (Team/Enterprise); --remove to undo
  ${fmt.cyan('audit tail|verify')}                      Read the audit log / check its hash chains
  ${fmt.cyan('audit export --format csv|jsonl')}        Export the audit log with a manifest (Team/Enterprise)
  ${fmt.cyan('vault test <ref>')}                      Check a vault secret ref resolves (never prints it)

${fmt.bold('GLOBAL OPTIONS:')}
  --json                     Output strictly structured JSON for AI tools & automation
  -b, --browser <id>         Target a specific browser session ID
  --tab-id <id>              Target a specific Chrome tab ID
  -s, --selector <sel>       CSS selector for targeting elements
  -o, --output <path>        Output file or directory path
  -t, --timeout <ms>         Action wait timeout in milliseconds
  -c, --clean                Strip noisy SVGs and comments (for DOM/HTML)
  -h, --help                 Show help message
  -v, --version              Show version information
`);
}

export async function runCli(argv = process.argv.slice(2)) {
  const { flags, positional } = parseArgs(argv);

  if (flags.help || flags.h || (positional.length === 0 && !flags.version && !flags.v)) {
    printHelp();
    return 0;
  }

  if (flags.version || flags.v) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8'));
      console.log(pkg.version || '2.12.1');
    } catch {
      console.log('2.12.1');
    }
    return 0;
  }

  const isJson = Boolean(flags.json);
  const tabId = flags['tab-id'] ? parseInt(flags['tab-id'], 10) : undefined;
  if (flags['tab-id'] && isNaN(tabId)) {
    if (isJson) fmt.printJson({ error: "Invalid --tab-id: must be an integer", code: 2 });
    else console.error(fmt.error("Invalid --tab-id: must be an integer"));
    return 2;
  }

  const command = positional[0]?.toLowerCase();
  const args = positional.slice(1);

  // Initialize AI agent skill for Antigravity, Cursor, and IDEs
  if (command === 'init-skill') {
    const target = flags.target || 'antigravity';
    const isGlobal = Boolean(flags.global);
    const createdFiles = [];

    const bundledTemplate = path.resolve(__dirname, 'templates', 'SKILL.md');
    const localTemplate = path.resolve(__dirname, '..', '.agents', 'skills', 'xtradevpilot', 'SKILL.md');
    const templatePath = fs.existsSync(bundledTemplate) ? bundledTemplate : localTemplate;

    let skillContent = '';
    if (fs.existsSync(templatePath)) {
      skillContent = fs.readFileSync(templatePath, 'utf8');
    } else {
      skillContent = `---
name: xtradevpilot
description: Expert runbook for controlling, inspecting, automating, debugging, and reverse engineering web pages using Xtra DevPilot.
---

# Xtra DevPilot Agent Skill
Connects to real Google Chrome via ws://127.0.0.1:42819.
- Always use get_clean_dom_snapshot or npx xtradevpilot dom --clean to save up to 94% tokens.
- Use batch_fill_form or npx xtradevpilot fill for sub-200ms form completion.
- Use execute_script or npx xtradevpilot eval for runtime JS and Redux/Zustand store inspection.
- Use assert_element_state or npx xtradevpilot assert for deterministic QA.
- Use download-sources and extract-endpoints for reverse engineering.
`;
    }

    let skillDir;
    if (isGlobal) {
      const home = process.env.USERPROFILE || process.env.HOME || '';
      skillDir = path.resolve(home, '.gemini', 'config', 'skills', 'xtradevpilot');
    } else {
      skillDir = path.resolve(process.cwd(), '.agents', 'skills', 'xtradevpilot');
    }
    if (!fs.existsSync(skillDir)) fs.mkdirSync(skillDir, { recursive: true });
    const skillFilePath = path.join(skillDir, 'SKILL.md');
    fs.writeFileSync(skillFilePath, skillContent, 'utf8');
    createdFiles.push(skillFilePath);

    // Copy references if bundled
    const bundledRefs = path.resolve(__dirname, 'templates', 'references');
    if (fs.existsSync(bundledRefs)) {
      const targetRefsDir = path.join(skillDir, 'references');
      if (!fs.existsSync(targetRefsDir)) fs.mkdirSync(targetRefsDir, { recursive: true });
      for (const refFile of fs.readdirSync(bundledRefs)) {
        const srcRef = path.join(bundledRefs, refFile);
        const destRef = path.join(targetRefsDir, refFile);
        fs.copyFileSync(srcRef, destRef);
        createdFiles.push(destRef);
      }
    }

    if (target === 'cursor' || target === 'all' || flags.cursor) {
      const cursorDir = path.resolve(process.cwd(), '.cursor', 'rules');
      if (!fs.existsSync(cursorDir)) fs.mkdirSync(cursorDir, { recursive: true });
      const cursorRulePath = path.join(cursorDir, 'xtradevpilot.mdc');
      const bundledCursor = path.resolve(__dirname, 'templates', 'xtradevpilot.mdc');
      let cursorRuleContent = '';
      if (fs.existsSync(bundledCursor)) {
        cursorRuleContent = fs.readFileSync(bundledCursor, 'utf8');
      } else {
        cursorRuleContent = `---
description: Real-Browser automation, inspection, QA, and reverse engineering with Xtra DevPilot
globs: *
---

# Xtra DevPilot Cursor Rules

Always leverage Xtra DevPilot for browser automation, DOM inspection, form filling, and QA.
- Run CLI: \`npx xtradevpilot <command> --json\`
- Token Conservation: Always use \`npx xtradevpilot dom --clean\` (-94% tokens).
- Form Automation: Use \`npx xtradevpilot fill <json>\` for rapid form completion.
- State Inspection: Use \`npx xtradevpilot eval <javascript>\` for Redux/Zustand stores in MAIN execution context.
- QA: Use \`npx xtradevpilot assert <selector> <condition>\`.
- Reverse Engineering: Use \`npx xtradevpilot download-sources\`, \`reconstruct\`, and \`extract-endpoints\`.
`;
      }
      fs.writeFileSync(cursorRulePath, cursorRuleContent, 'utf8');
      createdFiles.push(cursorRulePath);
    }

    if (isJson) {
      fmt.printJson({ status: 'success', createdFiles, target, isGlobal });
    } else {
      console.log(fmt.success("Successfully initialized XtraDevPilot Agent Skill:"));
      for (const f of createdFiles) {
        console.log(`  ✔ ${f}`);
      }
      console.log(fmt.cyan("\nYour AI agent can now drive, inspect, automate, and test via Xtra DevPilot!"));
    }
    return 0;
  }

  // Vault: check a credential ref resolves on this machine, never printing the secret (trust pack 6.6).
  if (command === 'vault') {
    const sub = (positional[1] || '').toLowerCase();
    const ref = positional[2];
    if (sub !== 'test' || !ref) { console.error(fmt.error('Usage: xtradevpilot vault test <ref> [--json]')); return 2; }
    try {
      const value = await vault.resolveSecret(ref);
      const out = { ok: true, ref, length: value.length };
      if (flags.json) fmt.printJson(out); else console.log(fmt.success(`${ref} resolves (${value.length} characters). The value is not shown.`));
      return 0;
    } catch (e) {
      const code = e instanceof vault.VaultError ? e.code : 'CREDENTIAL_UNAVAILABLE';
      if (flags.json) fmt.printJson({ ok: false, ref, code, error: e.message }); else console.error(fmt.error(e.message));
      return e instanceof vault.VaultError ? e.exitCode : 1;
    }
  }

  // License: works without a browser or bridge.
  if (command === 'policy') {
    const sub = (positional[1] || 'show').toLowerCase();
    const isJsonOut = !!flags.json;
    if (sub === 'validate') {
      const file = positional[2];
      if (!file) { console.error(fmt.error('Usage: xtradevpilot policy validate <policy.json> [--json]')); return 2; }
      let doc;
      try { doc = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')); } catch (e) {
        if (isJsonOut) fmt.printJson({ valid: false, error: `not valid JSON: ${e.message}` });
        else console.error(fmt.error(`Not valid JSON: ${e.message}`));
        return 2;
      }
      const v = policy.validatePolicy(doc, 'user');
      if (isJsonOut) fmt.printJson(v.ok ? { valid: true, effective: policy.core.effective([policy.core.defaultLayer(), v.layer]) } : { valid: false, error: v.error });
      else if (v.ok) console.log(fmt.success(`${file} is a valid policy.`));
      else console.error(fmt.error(v.error));
      return v.ok ? 0 : 2;
    }
    if (sub === 'apply') {
      try {
        requireFeature('policy-apply');
        const machine = !!flags.machine;
        const dryRun = !!flags['dry-run'];
        if (flags.remove && positional[2]) return failNew(isJsonOut, 'BAD_INPUT', 'Use either a policy file or --remove, not both.', 2);
        const r = flags.remove ? removePolicy({ machine, dryRun }) : applyPolicy({ file: positional[2], machine, dryRun });
        if (isJsonOut) fmt.printJson(r);
        else {
          const verb = flags.remove ? (r.removed ? 'Removed' : 'Nothing to remove at') : 'Applied';
          console.log(fmt.success(`${dryRun ? '[dry run] ' : ''}${verb} ${r.scope} policy ${r.target}${r.backup ? ' (backup: ' + r.backup + ')' : ''}`));
          for (const [k, v] of Object.entries(r.diff.added)) console.log(fmt.dim(`+ ${k}: ${JSON.stringify(v)}`));
          for (const [k, v] of Object.entries(r.diff.removed)) console.log(fmt.dim(`- ${k}: ${JSON.stringify(v)}`));
          for (const [k, v] of Object.entries(r.diff.changed)) console.log(fmt.dim(`~ ${k}: ${JSON.stringify(v.before)} -> ${JSON.stringify(v.after)}`));
          for (const w of r.warnings) console.log(fmt.info(w));
          console.log(fmt.dim('Running bridges apply it within 2 seconds. Chrome managed policy (if any) is not shown here.'));
        }
        return 0;
      } catch (e) {
        return phase2Error(e, isJsonOut);
      }
    }
    if (sub === 'show') {
      // The running bridge knows the browsers' managed policies too; otherwise show local layers.
      let report = null;
      const pc = new BridgeClient(parseInt(flags.port || process.env.XTRADEVPILOT_PORT, 10) || 42819, '127.0.0.1', undefined, { token: typeof flags.token === 'string' ? flags.token : undefined });
      try { report = await pc.call('GET_POLICY', {}, 4000); } catch (e) {}
      try { if (typeof pc.close === 'function') pc.close(); else if (pc.ws) pc.ws.close(); } catch (e) {}
      if (!report) {
        const node = policy.loadNodePolicy({ force: true });
        report = { layers: node.docs, hash: node.hash, errors: node.errors.map((e) => e.error), files: policy.policyFiles(), effective: { node: policy.core.effective(node.layers) }, source: 'local files (no bridge running)' };
      }
      if (isJsonOut) fmt.printJson(report);
      else {
        console.log(fmt.info(`Policy layers: ${report.layers.length ? report.layers.map((l) => l.source).join(', ') : 'none (built-in defaults only)'}`));
        if (report.files) console.log(fmt.dim(`Machine file: ${report.files.machine}\nUser file:    ${report.files.user}`));
        for (const e of report.errors || []) console.error(fmt.error(e));
        console.log(JSON.stringify(report.effective, null, 2));
      }
      return report.errors && report.errors.length ? 2 : 0;
    }
    console.error(fmt.error('Usage: xtradevpilot policy show|validate <file> [--json]'));
    return 2;
  }

  if (command === 'audit' && String(positional[1] || '').toLowerCase() === 'export') {
    const isJsonOut = !!flags.json;
    try {
      for (const k of ['format', 'from', 'to', 'decision', 'tool', 'out', 'o', 'output']) {
        if (flags[k] === true) return failNew(isJsonOut, 'BAD_INPUT', `--${k} needs a value`, 2);
      }
      const lic = requireFeature('audit-export');
      const m = exportAudit({
        format: typeof flags.format === 'string' ? flags.format.toLowerCase() : 'jsonl',
        from: typeof flags.from === 'string' ? flags.from : undefined,
        to: typeof flags.to === 'string' ? flags.to : undefined,
        decision: typeof flags.decision === 'string' ? flags.decision : undefined,
        tool: typeof flags.tool === 'string' ? flags.tool : undefined,
        includeExtension: !!flags['include-extension'],
        out: [flags.out, flags.o, flags.output].find((v) => typeof v === 'string'),
        resolveOut: writePath,
        licenseId: lic.licenseId
      });
      if (isJsonOut) fmt.printJson(m);
      else {
        console.log(fmt.success(`Exported ${m.records} record(s) (${m.from} to ${m.to}) to ${m.file}`));
        console.log(fmt.dim(`Manifest: ${m.file}.manifest.json  sha256 ${m.sha256}`));
        for (const c of m.chains) if (c.brokenAt) console.error(fmt.error(`${c.chain}: BROKEN at ${c.brokenAt.file}${c.brokenAt.seq ? ' seq ' + c.brokenAt.seq : ''} (${c.brokenAt.reason})`));
      }
      return m.ok ? 0 : 3;
    } catch (e) {
      return phase2Error(e, isJsonOut);
    }
  }

  if (command === 'audit' && ['tail', 'verify'].includes(String(positional[1] || '').toLowerCase())) {
    const sub = String(positional[1]).toLowerCase();
    const isJsonOut = !!flags.json;
    const dir = auditDir();
    const log = createAuditLog({ dir, readOnly: true });
    if (sub === 'tail') {
      const n = Math.max(1, Math.min(10000, parseInt(flags.n || flags.lines || '20', 10) || 20));
      const records = log.tail(n, { extension: typeof flags.extension === 'string' ? flags.extension : undefined });
      if (isJsonOut) fmt.printJson(records);
      else for (const r of records) {
        const what = r.event ? `[${r.event}]` : `${r.tool || r.action || '?'} ${r.outcome || ''}${r.errorCode ? ' ' + r.errorCode : ''}`;
        console.log(`${r.ts}  #${r.seq}  ${what}${r.decision === 'deny' ? '  DENIED ' + (r.rule || '') : ''}${r.tabOrigin ? '  ' + r.tabOrigin : ''}${r.client ? '  (' + r.client.name + ')' : ''}`);
      }
      return 0;
    }
    if (sub === 'verify') {
      let names = [];
      try { names = fs.readdirSync(dir).filter((x) => x.endsWith('.jsonl')); } catch (e) {}
      if (!names.length) {
        if (isJsonOut) fmt.printJson({ ok: false, reason: 'no audit files', dir });
        else console.error(fmt.error(`No audit files in ${dir}.`));
        return 4;
      }
      const v = log.verify({ from: typeof flags.from === 'string' ? flags.from : undefined });
      if (isJsonOut) fmt.printJson({ ...v, dir });
      else for (const c of v.chains) {
        if (c.brokenAt) console.error(fmt.error(`${c.chain}: BROKEN at ${c.brokenAt.file}${c.brokenAt.seq ? ' seq ' + c.brokenAt.seq : ''} (${c.brokenAt.reason})`));
        else console.log(fmt.success(`${c.chain}: ${c.checked} records, chain intact`));
      }
      return v.ok ? 0 : 3;
    }
    console.error(fmt.error('Usage: xtradevpilot audit tail [-n 20] [--json] [--extension <id>] | audit verify [--from YYYY-MM-DD] [--json]'));
    return 2;
  }

  if (command === 'license') {
    const sub = (positional[1] || 'status').toLowerCase();
    const isJsonOut = !!flags.json;
    if (sub === 'status') {
      const st = loadLicense();
      const out = st.valid
        ? { edition: st.tier, valid: true, org: st.org, seats: st.seats, features: st.features, expiresAt: st.expiresAt, paidThrough: st.paidThrough, daysLeft: st.daysLeft, inGracePeriod: !!st.inGrace, graceDaysLeft: st.graceDaysLeft, licenseId: st.licenseId, source: st.source }
        : { edition: 'community', valid: false, reason: st.reason, tried: st.tried || [] };
      if (isJsonOut) fmt.printJson(out);
      else if (st.valid) {
        console.log(fmt.success(`XtraDevPilot ${st.tier} edition: ${st.org}, ${st.seats} seat(s)`));
        console.log(fmt.dim(`Features: ${st.features.join(', ') || '(none)'} | paid through ${st.paidThrough}${st.inGrace ? ` (expired, ${st.graceDaysLeft} grace day(s) left)` : ''} | ${st.source}`));
        if (!st.inGrace && st.daysLeft <= 14) console.log(fmt.info(`Your license ends in ${st.daysLeft} day(s); renew it to keep multi-agent mode, audit export and policy apply.`));
      } else {
        console.log(fmt.info(`Community edition (${st.reason}).`));
        console.log(fmt.dim('Multi-tab and multi-browser control are included. Multi-agent mode (agentId, tab leases) needs a Team or Enterprise license: xtradevpilot license install <file>'));
      }
      return 0;
    }
    if (sub === 'install') {
      const file = positional[2];
      if (!file) return failNew(isJsonOut, 'BAD_INPUT', 'Usage: xtradevpilot license install <license.json> [--machine]', 2);
      let lic;
      try { lic = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')); } catch (e) {
        return failNew(isJsonOut, 'ERROR', `Cannot read license: ${e.message}`, 1);
      }
      const st = verifyLicense(lic);
      if (!st.valid) return failNew(isJsonOut, 'INVALID_LICENSE', `Not installed: ${st.reason}.`, 1);
      let target = userLicensePath();
      let backup = null;
      if (flags.machine) {
        try {
          assertElevated();
          target = machineLicensePath();
          prepareMachineDir(path.dirname(target));
          backup = writeFileSecure(target, JSON.stringify(lic, null, 2) + '\n').backup;
        } catch (e) { return phase2Error(e, isJsonOut); }
      } else {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, JSON.stringify(lic, null, 2) + '\n', { mode: 0o600 });
      }
      if (isJsonOut) fmt.printJson({ installed: true, path: target, backup, edition: st.tier, org: st.org, features: st.features, expiresAt: st.expiresAt });
      else console.log(fmt.success(`Installed ${st.tier} license for ${st.org} to ${target}. Running bridges pick it up within a minute.`));
      return 0;
    }
    console.error(fmt.error('Usage: xtradevpilot license <status|install <file>>'));
    return 2;
  }

  // Standalone MCP runner
  if (command === 'mcp') {
    const mcpServerPath = path.resolve(__dirname, '..', 'mcp-server', 'index.js');
    const child = fork(mcpServerPath, [], { stdio: 'inherit' });
    return new Promise((resolve) => {
      child.on('exit', (code) => resolve(code ?? 0));
    });
  }

  const browserId = flags.browser || flags.b ? parseInt(flags.browser || flags.b, 10) : undefined;
  const port = parseInt(flags.port || process.env.XTRADEVPILOT_PORT, 10) || 42819;
  const client = new BridgeClient(port, '127.0.0.1', browserId, {
    token: typeof flags.token === 'string' ? flags.token : undefined
  });

  try {

    switch (command) {
      case 'status': {
        try {
          await client.connect(3000);
          let browsers = [];
          try {
            browsers = await client.call('LIST_BROWSERS', {}, 3000);
          } catch (e) {}
          const tabs = await client.call('LIST_TABS', { browserId }, 3000);
          const browsersCount = Array.isArray(browsers) && browsers.length > 0 ? browsers.length : 1;
          const data = {
            connected: true,
            bridgeUrl: client.url,
            browsersCount,
            browsers: Array.isArray(browsers) ? browsers : [],
            tabsCount: Array.isArray(tabs) ? tabs.length : 0
          };
          if (isJson) fmt.printJson(data);
          else console.log(fmt.success(`Connected to Chrome bridge at ${client.url} (${browsersCount} browser${browsersCount === 1 ? '' : 's'}, ${data.tabsCount} active tabs)`));
          return 0;
        } catch (err) {
          if (isJson) fmt.printJson({ connected: false, error: err.message, code: 1 });
          else console.error(fmt.error(`Bridge offline: ${err.message}`));
          return 1;
        }
      }

      case 'browsers':
      case 'list-browsers': {
        const browsers = await client.call('LIST_BROWSERS', {}, 5000);
        if (isJson) {
          fmt.printJson(browsers);
        } else {
          const rows = (browsers || []).map(b => [
            String(b.browserId),
            b.active ? '* ACTIVE' : 'Connected',
            b.title || 'Unknown',
            b.dimensions || '-',
            b.url || ''
          ]);
          fmt.printTable(['BROWSER ID', 'STATUS', 'ACTIVE TAB', 'DIMENSIONS', 'URL'], rows);
        }
        return 0;
      }

      case 'switch-browser': {
        const targetBrowserId = parseInt(args[0] || flags.browser || flags.b, 10);
        if (isNaN(targetBrowserId)) {
          if (isJson) fmt.printJson({ error: "Missing required argument: <browserId>", code: 2 });
          else console.error(fmt.error("Usage: devpilot switch-browser <browserId>"));
          return 2;
        }
        const res = await client.call('SWITCH_BROWSER', { browserId: targetBrowserId });
        if (isJson) fmt.printJson(res);
        else console.log(fmt.success(`Switched active targeted browser to Browser #${targetBrowserId}`));
        return 0;
      }

      case 'tabs':
      case 'list-tabs': {
        const tabs = await client.call('LIST_TABS', { browserId });
        if (isJson) {
          fmt.printJson(tabs);
        } else {
          const hasMultipleBrowsers = (tabs || []).some(t => t.browserId !== undefined);
          if (hasMultipleBrowsers) {
            const rows = (tabs || []).map(t => [
              String(t.browserId || '-'),
              String(t.id),
              t.active ? '* Yes' : 'No',
              t.title || 'Untitled',
              t.url || ''
            ]);
            fmt.printTable(['BROWSER', 'TAB ID', 'ACTIVE', 'TITLE', 'URL'], rows);
          } else {
            const rows = (tabs || []).map(t => [String(t.id), t.active ? '* Yes' : 'No', t.title || 'Untitled', t.url || '']);
            fmt.printTable(['TAB ID', 'ACTIVE', 'TITLE', 'URL'], rows);
          }
        }
        return 0;
      }

      case 'open': {
        const url = args[0];
        if (!url) {
          if (isJson) fmt.printJson({ error: "Missing required argument: <url>", code: 2 });
          else console.error(fmt.error("Missing required argument: <url>\nUsage: devpilot open <url>"));
          return 2;
        }
        const res = await client.call('OPEN_TAB', { url, newTab: true });
        if (isJson) fmt.printJson(res);
        else console.log(fmt.success(`Opened new tab ID ${res?.tabId || ''} (${url})`));
        return 0;
      }

      case 'goto':
      case 'navigate': {
        const url = args[0];
        if (!url) {
          if (isJson) fmt.printJson({ error: "Missing required argument: <url>", code: 2 });
          else console.error(fmt.error("Missing required argument: <url>\nUsage: devpilot goto <url>"));
          return 2;
        }
        const res = await client.call('NAVIGATE', { url, tabId });
        if (isJson) fmt.printJson(res);
        else console.log(fmt.success(`Navigated tab to ${url}`));
        return 0;
      }

      case 'tab-info': {
        const res = await client.call('GET_TAB_INFO', { tabId });
        if (isJson) {
          fmt.printJson(res);
        } else {
          fmt.printTable(
            ['PROPERTY', 'VALUE'],
            [
              ['ID', String(res?.id || '')],
              ['Title', res?.title || ''],
              ['URL', res?.url || ''],
              ['Dimensions', `${res?.width || 0}x${res?.height || 0}`],
              ['Status', res?.status || '']
            ]
          );
        }
        return 0;
      }

      case 'dom':
      case 'get-dom': {
        const selector = flags.selector || flags.s;
        const clean = Boolean(flags.clean || flags.c);
        const outputPath = flags.output || flags.o;
        const resolvedOut = outputPath ? writePath(outputPath) : null; // refuse before reading the page

        let res;
        if (clean || selector) {
          res = await client.call('GET_CLEAN_DOM', { rootSelector: selector, tabId });
        } else {
          res = await client.call('GET_DOM', { tabId });
        }

        if (outputPath) {
          const resolvedPath = resolvedOut;
          const dir = path.dirname(resolvedPath);
          if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(resolvedPath, res, 'utf8');
          if (isJson) fmt.printJson({ status: 'success', savedTo: resolvedPath, sizeBytes: Buffer.byteLength(res) });
          else console.log(fmt.success(`DOM saved to ${resolvedPath} (${Buffer.byteLength(res)} bytes)`));
        } else {
          if (isJson) fmt.printJson({ html: res, sizeBytes: Buffer.byteLength(res) });
          else console.log(res);
        }
        return 0;
      }

      case 'click': {
        const selector = args[0] || flags.selector || flags.s;
        if (!selector) {
          if (isJson) fmt.printJson({ error: "Missing required argument: <selector>", code: 2 });
          else console.error(fmt.error("Missing required argument: <selector>\nUsage: devpilot click <selector>"));
          return 2;
        }
        const timeoutMs = flags.timeout || flags.t ? parseInt(flags.timeout || flags.t, 10) : 3000;
        if (timeoutMs < 0) {
          if (isJson) fmt.printJson({ error: "Invalid --timeout: must be non-negative", code: 2 });
          else console.error(fmt.error("Invalid --timeout: must be non-negative"));
          return 2;
        }
        const res = await client.call('CLICK_ELEMENT', { selector, timeoutMs, tabId });
        if (isJson) fmt.printJson({ status: 'success', selector, result: res });
        else console.log(fmt.success(`Clicked element '${selector}'`));
        return 0;
      }

      case 'drag': {
        let startX = parseFloat(args[0]);
        let startY = parseFloat(args[1]);
        let endX = parseFloat(args[2]);
        let endY = parseFloat(args[3]);
        let selector = flags.selector || flags.from || flags.s;
        let dropSelector = flags.dropSelector || flags.to || flags.d;

        // Support selector-to-selector syntax: devpilot drag <sourceSelector> <dropSelector>
        if (isNaN(startX) && args[0] && typeof args[0] === 'string' && isNaN(parseFloat(args[0]))) {
          selector = args[0];
          dropSelector = args[1] || dropSelector;
        }

        if (isNaN(startX) && !selector) {
          if (isJson) fmt.printJson({ error: "Missing arguments: provide <startX> <startY> <endX> <endY> or <sourceSelector> <dropSelector>", code: 2 });
          else console.error(fmt.error("Usage:\n  devpilot drag <startX> <startY> <endX> <endY> [--steps <n>]\n  devpilot drag <sourceSelector> <dropSelector> [--steps <n>]"));
          return 2;
        }

        const steps = flags.steps ? parseInt(flags.steps, 10) : 15;
        const res = await client.call('MOUSE_ACTION', {
          action: 'drag',
          x: !isNaN(startX) ? startX : undefined,
          y: !isNaN(startY) ? startY : undefined,
          endX: !isNaN(endX) ? endX : undefined,
          endY: !isNaN(endY) ? endY : undefined,
          selector,
          dropSelector,
          steps,
          tabId
        });

        if (isJson) fmt.printJson({ status: 'success', selector, dropSelector, result: res });
        else {
          const verifiedMsg = res?.verified !== undefined ? ` [Verified: ${res.verified ? 'YES' : 'NO'}]` : '';
          const deltaMsg = res?.delta ? ` (delta: dx=${res.delta.x}, dy=${res.delta.y})` : '';
          console.log(fmt.success(`Dragged ${selector || `from (${startX}, ${startY})`} -> ${dropSelector || `(${endX}, ${endY})`}${verifiedMsg}${deltaMsg}`));
        }
        return 0;
      }

      case 'mouse': {
        const action = args[0] || flags.action;
        if (!action || !['click', 'dblclick', 'move', 'drag', 'scroll'].includes(action)) {
          if (isJson) fmt.printJson({ error: "Invalid action. Allowed: click, dblclick, move, drag, scroll", code: 2 });
          else console.error(fmt.error("Usage: devpilot mouse <click|dblclick|move|drag|scroll> [--x <x>] [--y <y>] [--endX <endX>] [--endY <endY>] [--selector <sel>] [--drop-selector <sel>]"));
          return 2;
        }
        const x = flags.x !== undefined ? parseFloat(flags.x) : (args[1] && !isNaN(parseFloat(args[1])) ? parseFloat(args[1]) : undefined);
        const y = flags.y !== undefined ? parseFloat(flags.y) : (args[2] && !isNaN(parseFloat(args[2])) ? parseFloat(args[2]) : undefined);
        const endX = flags.endX !== undefined ? parseFloat(flags.endX) : (flags.toX !== undefined ? parseFloat(flags.toX) : undefined);
        const endY = flags.endY !== undefined ? parseFloat(flags.endY) : (flags.toY !== undefined ? parseFloat(flags.toY) : undefined);
        const button = flags.button || 'left';
        const selector = flags.selector || flags.s || (args[1] && isNaN(parseFloat(args[1])) ? args[1] : undefined);
        const dropSelector = flags.dropSelector || flags.to || flags.d;
        const steps = flags.steps ? parseInt(flags.steps, 10) : 15;
        const deltaX = flags.deltaX ? parseFloat(flags.deltaX) : 0;
        const deltaY = flags.deltaY ? parseFloat(flags.deltaY) : 0;

        const res = await client.call('MOUSE_ACTION', {
          action,
          x,
          y,
          endX,
          endY,
          button,
          selector,
          dropSelector,
          steps,
          deltaX,
          deltaY,
          tabId
        });
        if (isJson) fmt.printJson({ status: 'success', action, result: res });
        else console.log(fmt.success(`Executed mouse action '${action}'`));
        return 0;
      }

      case 'type': {
        const selector = args[0] || flags.selector || flags.s;
        const text = args[1];
        if (!selector || text === undefined) {
          if (isJson) fmt.printJson({ error: "Missing required arguments: <selector> <text>", code: 2 });
          else console.error(fmt.error("Missing required arguments: <selector> <text>\nUsage: devpilot type <selector> <text>"));
          return 2;
        }
        const timeoutMs = flags.timeout || flags.t ? parseInt(flags.timeout || flags.t, 10) : 3000;
        if (timeoutMs < 0) {
          if (isJson) fmt.printJson({ error: "Invalid --timeout: must be non-negative", code: 2 });
          else console.error(fmt.error("Invalid --timeout: must be non-negative"));
          return 2;
        }
        if (selector !== 'body' && selector !== 'html') {
          const check = await client.call('ASSERT_ELEMENT_STATE', { selector, condition: 'is_attached', tabId });
          if (!check || !check.passed) {
            throw new Error(`Element not found: ${selector}`);
          }
        }
        const res = await client.call('TYPE_TEXT', { selector, text, timeoutMs, tabId });
        if (isJson) fmt.printJson({ status: 'success', selector, text, result: res });
        else console.log(fmt.success(`Typed into '${selector}'`));
        return 0;
      }

      case 'fill': {
        const inputArg = args[0];
        if (!inputArg) {
          if (isJson) fmt.printJson({ error: "Missing required JSON argument or file path for fill", code: 2 });
          else console.error(fmt.error("Missing JSON argument or file path: devpilot fill <jsonFile|jsonString>"));
          return 2;
        }
        let actions;
        try {
          if (/\.json$/i.test(inputArg) || fs.existsSync(inputArg)) {
            actions = JSON.parse(fs.readFileSync(readPath(inputArg), 'utf8'));
          } else {
            actions = JSON.parse(inputArg);
          }
        } catch (e) {
          if (isJson) fmt.printJson({ error: `Invalid JSON payload: ${e.message}`, code: 2 });
          else console.error(fmt.error(`Invalid JSON payload: ${e.message}`));
          return 2;
        }

        const res = await client.call('BATCH_FILL_FORM', { actions, tabId });
        if (isJson) fmt.printJson(res);
        else console.log(fmt.success(`Batch filled ${res?.total || 0} fields (${res?.succeeded || 0} succeeded, ${res?.failed || 0} failed)`));
        return 0;
      }

      case 'combobox': {
        const triggerSelector = args[0];
        const optionText = args[1];
        if (!triggerSelector || !optionText) {
          if (isJson) fmt.printJson({ error: "Missing required arguments: <triggerSelector> <optionText>", code: 2 });
          else console.error(fmt.error("Usage: devpilot combobox <triggerSelector> <optionText>"));
          return 2;
        }
        const searchQuery = flags.query || flags.q;
        const res = await client.call('SMART_SELECT_COMBOBOX', { triggerSelector, optionText, searchQuery, tabId });
        if (isJson) fmt.printJson({ status: 'success', result: res });
        else console.log(fmt.success(`Selected '${optionText}' from '${triggerSelector}'`));
        return 0;
      }

      case 'upload': {
        const inputPath = args[0];
        if (!inputPath) {
          if (isJson) fmt.printJson({ error: "Missing required argument: <filePath>", code: 2 });
          else console.error(fmt.error("Usage: devpilot upload <filePath> [--selector <sel>]"));
          return 2;
        }
        const resolvedPath = readPath(inputPath);
        if (!fs.existsSync(resolvedPath)) {
          if (isJson) fmt.printJson({ error: `File not found: ${resolvedPath}`, code: 1 });
          else console.error(fmt.error(`File not found: ${resolvedPath}`));
          return 1;
        }
        const fileBuffer = fs.readFileSync(resolvedPath);
        const base64 = fileBuffer.toString('base64');
        const fileName = path.basename(resolvedPath);
        const selector = flags.selector || flags.s || 'input[type="file"]';

        const res = await client.call('UPLOAD_FILE', { selector, base64, fileName, mimeType: 'application/octet-stream', tabId, _srcPaths: [resolvedPath] });
        if (isJson) fmt.printJson({ status: 'success', file: resolvedPath, result: res });
        else console.log(fmt.success(`Uploaded ${fileName} to '${selector}'`));
        return 0;
      }

      case 'screenshot': {
        const targetPath = writePath(flags.output || flags.o || '.devpilot-screenshot.png');
        const dir = path.dirname(targetPath);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

        const base64DataUrl = await client.call('CAPTURE_SCREENSHOT', { tabId });
        const shot = typeof base64DataUrl === 'string' ? /^data:image\/(png|jpeg|webp);base64,(.*)$/s.exec(base64DataUrl) : null;
        if (shot) {
          const base64 = shot[2];
          fs.writeFileSync(targetPath, base64, 'base64');
          if (isJson) fmt.printJson({ status: 'success', filePath: targetPath, sizeBytes: Buffer.byteLength(base64, 'base64') });
          else console.log(fmt.success(`Screenshot saved to ${targetPath}`));
          return 0;
        } else {
          throw new Error("Failed to capture screenshot. The tab must be active and focused.");
        }
      }

      case 'download-html': {
        const selector = flags.selector || flags.s;
        const clean = Boolean(flags.clean || flags.c);
        const defaultName = selector ? 'downloaded-feature.html' : 'downloaded-page.html';
        const targetPath = writePath(flags.output || flags.o || defaultName);
        const dir = path.dirname(targetPath);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

        const data = await client.call('DOWNLOAD_PAGE_HTML', { selector, clean, tabId });
        fs.writeFileSync(targetPath, data.html, 'utf8');
        const stats = fs.statSync(targetPath);

        const out = {
          status: 'success',
          filePath: targetPath,
          fileSizeKB: Math.round((stats.size / 1024) * 100) / 100,
          title: data.title,
          url: data.url,
          scopedSelector: data.selector || 'FULL_PAGE',
          characterCount: data.html.length
        };

        if (isJson) fmt.printJson(out);
        else console.log(fmt.success(`HTML saved to ${targetPath} (${out.fileSizeKB} KB, ${out.characterCount} chars)`));
        return 0;
      }

      case 'export-har': {
        const targetPath = writePath(flags.output || flags.o || 'network-traffic.har');
        const dir = path.dirname(targetPath);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

        const clearAfterExport = Boolean(flags.clear);
        const har = await client.call('EXPORT_HAR', { clearAfterExport, tabId });

        fs.writeFileSync(targetPath, JSON.stringify(redactHarHeaders(har, flags.raw ? 'off' : 'mask'), null, 2), 'utf8');
        const stats = fs.statSync(targetPath);

        const out = {
          status: 'success',
          filePath: targetPath,
          totalEntries: har.log?.entries?.length || 0,
          fileSizeKB: Math.round((stats.size / 1024) * 100) / 100,
          harVersion: har.log?.version || '1.2'
        };

        if (isJson) fmt.printJson(out);
        else console.log(fmt.success(`HAR archive saved to ${targetPath} (${out.totalEntries} requests, ${out.fileSizeKB} KB)`));
        return 0;
      }

      case 'download-sources': {
        const targetDir = writePath(flags.output || flags.o || 'downloaded-sources');

        const types = flags.types ? flags.types.split(',').map(s => s.trim()) : undefined;
        const selector = flags.selector || flags.s;
        const includeSourceMaps = flags['no-maps'] ? false : true;

        const data = await client.call('DOWNLOAD_SOURCES', { types, selector, includeSourceMaps, tabId }, 90000);

        const out = saveSources(targetDir, data);
        const breakdown = out.breakdown;
        if (out.skipped.length) console.error(fmt.dim(`Skipped ${out.skipped.length} file(s) whose path would escape the output folder.`));

        if (isJson) fmt.printJson(out);
        else {
          console.log(fmt.success(`Downloaded ${out.totalFiles} source files to ${targetDir} (${out.totalSizeKB} KB)`));
          console.log(fmt.dim(`Breakdown: ${breakdown.scripts} JS, ${breakdown.styles} CSS, ${breakdown.sourcemaps} Maps, ${breakdown.images} Images, ${breakdown.fonts} Fonts`));
        }
        return 0;
      }

      case 'eval': {
        const script = args.join(' ');
        if (!script) {
          if (isJson) fmt.printJson({ error: "Missing required JavaScript script argument", code: 2 });
          else console.error(fmt.error("Usage: devpilot eval <javascript>"));
          return 2;
        }
        const res = await client.call('EXECUTE_SCRIPT', { script, tabId });
        if (isJson) fmt.printJson({ status: 'success', result: res });
        else console.log(typeof res === 'object' ? JSON.stringify(res, null, 2) : res);
        return 0;
      }

      case 'assert': {
        const selector = args[0];
        const condition = args[1];
        const expected = args.slice(2).join(' ') || undefined;

        if (!selector || !condition) {
          if (isJson) fmt.printJson({ error: "Usage: devpilot assert <selector> <condition> [expected]", code: 2 });
          else console.error(fmt.error("Usage: devpilot assert <selector> <condition> [expected]"));
          return 2;
        }

        const validConditions = ['is_visible', 'is_hidden', 'is_enabled', 'is_disabled', 'contains_text', 'has_value', 'has_attribute'];
        if (!validConditions.includes(condition)) {
          const err = `Invalid condition '${condition}'. Allowed: ${validConditions.join(', ')}`;
          if (isJson) fmt.printJson({ error: err, code: 2 });
          else console.error(fmt.error(err));
          return 2;
        }

        if (['contains_text', 'has_value', 'has_attribute'].includes(condition) && !expected) {
          const err = `Condition '${condition}' requires an expected value argument.`;
          if (isJson) fmt.printJson({ error: err, code: 2 });
          else console.error(fmt.error(err));
          return 2;
        }

        const res = await client.call('ASSERT_ELEMENT_STATE', { selector, condition, expected, tabId });
        if (isJson) fmt.printJson(res);
        else {
          if (res?.passed) {
            console.log(fmt.success(`ASSERTION PASSED: '${selector}' satisfies '${condition}'`));
          } else {
            console.error(fmt.error(`ASSERTION FAILED: '${selector}' did not satisfy '${condition}' (actual: '${res?.actual}')`));
          }
        }
        return res?.passed ? 0 : 1;
      }

      case 'network': {
        const limit = flags.limit || flags.n ? parseInt(flags.limit || flags.n, 10) : 50;
        const logs = await client.call('GET_NETWORK_LOGS', { tabId });
        const sliced = Array.isArray(logs) ? logs.slice(-limit) : [];
        if (isJson) {
          fmt.printJson(sliced);
        } else {
          const rows = sliced.map(l => [l.method || 'GET', String(l.status || 0), l.url || '']);
          fmt.printTable(['METHOD', 'STATUS', 'URL'], rows);
        }
        return 0;
      }

      case 'console': {
        const limit = flags.limit || flags.n ? parseInt(flags.limit || flags.n, 10) : 50;
        const logs = await client.call('GET_CONSOLE_LOGS', { tabId });
        const sliced = Array.isArray(logs) ? logs.slice(-limit) : [];
        if (isJson) {
          fmt.printJson(sliced);
        } else {
          const rows = sliced.map(l => [l.level || 'info', l.text || '']);
          fmt.printTable(['LEVEL', 'MESSAGE'], rows);
        }
        return 0;
      }

      case 'storage': {
        const storageType = args[0]?.toLowerCase();
        const operation = args[1]?.toLowerCase();
        const key = args[2];
        const val = args.slice(3).join(' ');

        if (!storageType || !operation) {
          if (isJson) fmt.printJson({ error: "Usage: devpilot storage <local|session|cookie> <get|get_all|set|remove|clear> [key] [val]", code: 2 });
          else console.error(fmt.error("Usage: devpilot storage <local|session|cookie> <get|get_all|set|remove|clear> [key] [val]"));
          return 2;
        }

        let res;
        if (storageType === 'cookie') {
          res = await client.call('MANAGE_COOKIES', { operation, name: key, value: val, tabId });
        } else {
          const stType = storageType.includes('sess') ? 'session' : 'local';
          if (operation === 'get_all') {
            const allStorage = await client.call('GET_STORAGE', { tabId });
            res = stType === 'session' ? (allStorage?.sessionStorage || {}) : (allStorage?.localStorage || {});
          } else {
            res = await client.call('MANAGE_STORAGE', { operation, key, value: val, storageType: stType, tabId });
          }
        }

        if (isJson) fmt.printJson(res);
        else console.log(typeof res === 'object' ? JSON.stringify(res, null, 2) : fmt.success(String(res)));
        return 0;
      }

      case 'record': {
        const action = args[0]?.toLowerCase() || 'status';
        const recordOut = flags.output || flags.o;
        // Check the output path before stopping, so a refused path never discards the recording.
        const recordTarget = action === 'stop' && recordOut ? writePath(recordOut) : null;
        const res = await client.call('RECORD_FLOW', { subAction: action, tabId });

        if (action === 'stop' && recordTarget) {
          const target = recordTarget;
          const script = typeof res === 'string' ? res : (res && (res.testScript || res.script)) || '';
          if (!script) {
            if (isJson) fmt.printJson({ error: 'Nothing was recorded, so no file was written.', code: 1 });
            else console.error(fmt.error('Nothing was recorded, so no file was written.'));
            return 1;
          }
          fs.writeFileSync(target, script, 'utf8');
          if (isJson) fmt.printJson({ ...(res && typeof res === 'object' ? res : {}), savedTo: target });
          else console.log(fmt.success(`Playwright test script saved to ${target}`));
          return 0;
        }

        if (isJson) fmt.printJson(res);
        else console.log(typeof res === 'object' ? JSON.stringify(res, null, 2) : res);
        return 0;
      }

      case 'audit': {
        const type = args[0]?.toLowerCase() || 'security';
        let res;
        if (type === 'a11y' || type === 'accessibility') {
          res = await client.call('RUN_ACCESSIBILITY_AUDIT', { tabId });
        } else {
          res = await client.call('RUN_SECURITY_AUDIT', { tabId });
        }
        if (typeof res === 'string') {
          try { res = JSON.parse(res); } catch (e) {}
        }
        if (isJson) fmt.printJson(res);
        else console.log(JSON.stringify(res, null, 2));
        return 0;
      }

      case 'inject-css': {
        const cssString = args.join(' ');
        if (!cssString) {
          if (isJson) fmt.printJson({ error: "Missing required argument: <cssString>", code: 2 });
          else console.error(fmt.error("Usage: devpilot inject-css <cssString>"));
          return 2;
        }
        const res = await client.call('INJECT_CSS', { cssString, tabId });
        if (isJson) fmt.printJson({ status: 'success', result: res });
        else console.log(fmt.success(res));
        return 0;
      }

      case 'debug-layout': {
        const res = await client.call('TOGGLE_LAYOUT_DEBUG', { tabId });
        if (isJson) fmt.printJson({ status: 'success', result: res });
        else console.log(fmt.info(res));
        return 0;
      }

      case 'unpack-sources':
      case 'reconstruct': {
        const inputTarget = readPath(args[0] || flags.input || flags.i || 'downloaded-sources');
        const outputTarget = writePath(flags.output || flags.o || 'reconstructed-codebase');
        const res = reconstructCodebaseFromDirectory(inputTarget, outputTarget);
        if (isJson) {
          fmt.printJson(res);
        } else {
          console.log(fmt.success(`Reconstructed ${res.totalFiles} source files to ${res.outputDirectory} (${res.totalSizeKB} KB)`));
          if (res.detectedTechStack?.length > 0) {
            console.log(fmt.cyan(`Detected Technologies: ${res.detectedTechStack.join(', ')}`));
          }
          if (res.extractedModulesCount > 0) {
            console.log(fmt.dim(`Extracted ${res.extractedModulesCount} unminified bundle modules into extracted-modules/`));
          }
          console.log(fmt.dim(`Manifest saved to ${res.manifestPath}`));
        }
        return 0;
      }

      case 'trace-action': {
        const selector = args[0] || flags.selector || flags.s;
        if (!selector) {
          if (isJson) fmt.printJson({ error: "Missing required argument: <selector>", code: 2 });
          else console.error(fmt.error("Missing required argument: <selector>\nUsage: devpilot trace-action <selector> [--action click|type] [--text <str>] [--wait <ms>]"));
          return 2;
        }
        const actionType = flags.action || 'click';
        const textVal = flags.text || '';
        const waitMs = flags.wait ? parseInt(flags.wait, 10) : (flags.timeout ? parseInt(flags.timeout, 10) : 1500);

        if (selector !== 'body' && selector !== 'html') {
          const check = await client.call('ASSERT_ELEMENT_STATE', { selector, condition: 'is_attached', tabId });
          if (!check || !check.passed) {
            throw new Error(`Element not found: ${selector}`);
          }
        }

        let res;
        try {
          res = await client.call('TRACE_ACTION', { selector, action: actionType, text: textVal, waitDurationMs: waitMs, tabId });
        } catch (e) {
          // Only fall back when the extension does not know TRACE_ACTION. On any other
          // error (e.g. a timeout after the click already happened) re-running the
          // action would click or type twice.
          if (!/unknown action|UNKNOWN_ACTION/i.test(e.message || '')) throw e;
          const beforeHar = await client.call('EXPORT_HAR', { tabId });
          const initialCount = beforeHar?.log?.entries?.length || 0;

          let actionResult;
          if (actionType === 'click') {
            actionResult = await client.call('CLICK_ELEMENT', { selector, timeoutMs: 3000, tabId });
          } else {
            actionResult = await client.call('TYPE_TEXT', { selector, text: textVal, timeoutMs: 3000, tabId });
          }

          await new Promise(r => setTimeout(r, waitMs));

          const afterHar = await client.call('EXPORT_HAR', { tabId });
          const allEntries = afterHar?.log?.entries || [];
          const newEntries = allEntries.slice(initialCount);

          res = {
            selector,
            action: actionType,
            actionResult,
            waitDurationMs: waitMs,
            triggeredRequestsCount: newEntries.length,
            triggeredRequests: newEntries.map(e => ({
              url: e.request?.url,
              method: e.request?.method || 'GET',
              status: e.response?.status || 200,
              statusText: e.response?.statusText || 'OK',
              mimeType: e.response?.content?.mimeType || '-',
              sizeBytes: e.response?.content?.size || 0,
              timeMs: e.time || 0,
              startedDateTime: e.startedDateTime
            }))
          };
        }

        if (isJson) {
          fmt.printJson(res);
        } else {
          console.log(fmt.success(`Action '${actionType}' triggered on '${selector}' (${res.triggeredRequestsCount} outgoing requests detected)`));
          if (res.triggeredRequests?.length > 0) {
            const rows = res.triggeredRequests.map(r => [
              r.method,
              String(r.status || 'pending'),
              r.mimeType || '-',
              r.url
            ]);
            fmt.printTable(['METHOD', 'STATUS', 'MIME TYPE', 'URL'], rows);
          } else {
            console.log(fmt.dim("No network requests were triggered during the observation window."));
          }
        }
        return 0;
      }

      case 'extract-endpoints': {
        const inputTarget = readPath(args[0] || flags.input || flags.i || 'downloaded-sources');
        const outputPath = flags.output || flags.o ? writePath(flags.output || flags.o) : null;
        const res = scanEndpoints(inputTarget);

        if (outputPath) {
          const resolvedOut = outputPath;
          const dir = path.dirname(resolvedOut);
          if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(resolvedOut, JSON.stringify(res.openApiSpec, null, 2), 'utf8');
        }

        if (isJson) {
          fmt.printJson({ ...res, savedSpecTo: outputPath || undefined });
        } else {
          console.log(fmt.success(`Discovered ${res.totalEndpoints} API endpoints from ${inputTarget}`));
          const rows = res.endpoints.slice(0, 30).map(e => [
            e.method,
            e.path,
            String(e.occurrences),
            e.sources.slice(0, 2).join(', ')
          ]);
          fmt.printTable(['METHOD', 'PATH', 'CALLS', 'SOURCES'], rows);
          if (outputPath) {
            console.log(fmt.cyan(`OpenAPI 3.0 specification saved to ${outputPath}`));
          }
        }
        return 0;
      }

      case 'export-rea': {
        const outputPath = writePath(flags.output || flags.o || 'xtradevpilot-rea-evidence.json');
        const tabInfo = await client.call('GET_TAB_INFO', { tabId });
        const harLog = await client.call('EXPORT_HAR', { tabId });
        const domSnapshot = await client.call('GET_CLEAN_DOM', { tabId });
        let storage = {};
        try { storage = await client.call('GET_STORAGE', { tabId }); } catch (e) { if (/^\[(POLICY|CONFIRMATION|AUTOMATION)_/.test(e.message)) throw e; }
        let cookies = [];
        try { cookies = await client.call('MANAGE_COOKIES', { operation: 'get_all', tabId }); } catch (e) { if (/^\[(POLICY|CONFIRMATION|AUTOMATION)_/.test(e.message)) throw e; }

        const evidence = buildReaEvidenceBundle({
          tabInfo,
          harLog,
          domSnapshot,
          storage,
          cookies
        });

        const saveRes = exportReaEvidenceToFile(evidence, outputPath);
        if (isJson) {
          fmt.printJson({ status: 'success', evidenceId: evidence.evidence_id, savedTo: saveRes.savedTo, sizeBytes: saveRes.sizeBytes });
        } else {
          console.log(fmt.success(`REA Evidence Bundle exported to ${saveRes.savedTo} (${Math.round(saveRes.sizeBytes / 1024 * 100) / 100} KB)`));
          console.log(fmt.dim(`Evidence ID: ${evidence.evidence_id}`));
        }
        return 0;
      }

      default: {
        const errMsg = `Unknown command: '${command}'. Run 'devpilot --help' for available commands.`;
        if (isJson) fmt.printJson({ error: errMsg, code: 2 });
        else console.error(fmt.error(errMsg));
        return 2;
      }
    }
  } catch (err) {
    if (isJson) fmt.printJson({ error: err.message, code: 1 });
    else console.error(fmt.error(`Execution failed: ${err.message}`));
    return 1;
  } finally {
    client.close();
  }
}
