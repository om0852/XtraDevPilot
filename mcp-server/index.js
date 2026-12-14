#!/usr/bin/env node
import fs from 'fs';
import os from 'os';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { execSync } from 'child_process';
import net from 'net';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import { WebSocketServer, WebSocket } from 'ws';
import { AsyncLocalStorage } from 'async_hooks';
import { reconstructCodebaseFromDirectory } from '../src/reconstruction/sourcemap-unpacker.js';
import { scanEndpoints } from '../src/reconstruction/endpoint-scanner.js';
import { buildReaEvidenceBundle, exportReaEvidenceToFile } from '../src/bridge/rea-exporter.js';
import { resolveWithin } from '../src/util/safe-path.js';
import { saveSources } from '../src/io/files.js';
import { loadLicense, hasFeature } from '../src/license/index.js';
import { redactHarHeaders } from '../src/redact/index.js';
import { createRequire } from 'node:module';
import * as policy from '../src/policy/index.js';
import { createAuditLog } from '../src/audit/index.js';
import { createWebhookForwarder } from '../src/audit/webhook.js';
import { redactArgs } from '../src/redact/index.js';
import * as vault from '../src/vault/index.js';
const PII = createRequire(import.meta.url)('../extension/pii-core.js');

// Agent-supplied paths: the built-in deny list (bridge token/policy, ~/.ssh, machine policy
// folder) plus every policy layer's files.readRoots / files.writeRoots (design 6.2, A.5).
const readPath = (p) => policy.checkPath(p, 'read');
const writePath = (p) => policy.checkPath(p, 'write');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Setup WebSocket Server to listen for the Chrome Extension
// Override with XTRADEVPILOT_PORT to run a second bridge (e.g. for tests); the
// extension itself only dials 42819/42820.
const WSS_PORT = parseInt(process.env.XTRADEVPILOT_PORT, 10) || 42819;

let wss = null;
let activeExtensionSocket = null;
const browserSessions = new Map(); // browserId -> { id, sessionId, ws, meta, connectedAt, lastSeen }
const sessionToBrowserId = new Map(); // sessionId -> browserId
let nextBrowserId = 1;
let currentBrowserId = 1;
let messageIdCounter = 1;
const pendingRequests = new Map();

// ---------------------------------------------------------------------------
// Bridge security
// ---------------------------------------------------------------------------
// The bridge can run arbitrary JS in the user's signed-in tabs, so it must only
// take orders from the local MCP process and authenticated local clients:
//  * it listens on loopback only (never the LAN);
//  * a browser page can open ws://127.0.0.1 too, but it always sends an http(s)
//    Origin header, so any Origin other than chrome-extension:// is refused;
//  * a Node client (SDK, tests) sends no Origin and must present the pairing token
//    (~/.xtradevpilot/bridge-token, or XTRADEVPILOT_TOKEN) before it may relay
//    commands or register as a browser;
//  * replies are only accepted from the browser socket the request was sent to.
const BRIDGE_HOST = '127.0.0.1';
const PROTOCOL_VERSION = 2;
const PRETTY_JSON = process.env.XTRADEVPILOT_PRETTY === '1';
const PKG_VERSION = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version || '0.0.0'; } catch (e) { return '0.0.0'; }
})();
const TOKEN_DIR = process.env.XTRADEVPILOT_HOME ? path.resolve(process.env.XTRADEVPILOT_HOME) : path.join(os.homedir(), '.xtradevpilot');
const TOKEN_FILE = path.join(TOKEN_DIR, 'bridge-token');

function loadOrCreateBridgeToken() {
  if (process.env.XTRADEVPILOT_TOKEN && process.env.XTRADEVPILOT_TOKEN.trim()) return process.env.XTRADEVPILOT_TOKEN.trim();
  const readExisting = () => {
    try {
      const existing = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
      if (existing.length >= 32) return existing;
    } catch (e) {}
    return null;
  };
  const found = readExisting();
  if (found) return found;
  const token = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(TOKEN_DIR, { recursive: true, mode: 0o700 });
    // 'wx' fails if another server created the file a moment ago; then use theirs, so
    // two servers starting together end up with the same token.
    fs.writeFileSync(TOKEN_FILE, token + '\n', { mode: 0o600, flag: 'wx' });
  } catch (e) {
    if (e.code === 'EEXIST') {
      const winner = readExisting();
      if (winner) return winner;
    }
    console.error(`[DevPilot Bridge] Could not persist pairing token (${e.message}); SDK clients must use XTRADEVPILOT_TOKEN.`);
  }
  return token;
}
const BRIDGE_TOKEN = loadOrCreateBridgeToken();

function tokenMatches(candidate) {
  if (typeof candidate !== 'string' || !candidate) return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(BRIDGE_TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Optional pin to one or more extension ids (comma-separated), e.g. the Web Store build.
const ALLOWED_EXTENSION_IDS = String(process.env.XTRADEVPILOT_EXTENSION_ID || '')
  .split(',').map((s) => s.trim()).filter(Boolean);

function extensionIdAllowed(id) {
  return !ALLOWED_EXTENSION_IDS.length || ALLOWED_EXTENSION_IDS.includes(id);
}

function classifyOrigin(origin) {
  if (!origin) return 'none';
  const m = /^chrome-extension:\/\/([a-p]{32})$/.exec(origin);
  if (!m) return 'web';
  if (!extensionIdAllowed(m[1])) return 'web';
  return 'extension';
}

// Fields of a relayed client command that must never be forwarded to the browser.
const RELAY_STRIP = new Set(['id', 'action', 'token', 'type', 'role', '_agent', '_client', '_srcPaths', '_confirmedCategories']);

// Multi-agent mode: every command reaching the extension carries an agent key, so each
// agent gets its own working tab and tab leases. One key per MCP server process (one
// per Claude session), refined by the optional agentId tool argument (one per
// subagent). Raw WebSocket clients are keyed by their clientName.
const AGENT_BASE = `mcp-${process.pid}`;

// Multi-agent mode is an Enterprise feature (offline signed license, see
// src/license). Without it, commands carry no agent key and behave exactly like 2.8:
// one shared working tab, no leases. Multi-tab and multi-browser control stay in
// every edition. The license is re-read every minute, so installing one needs no restart.
const LICENSE_TTL_MS = 60000;
let licenseCache = { at: 0, status: null };
function licenseStatus() {
  if (!licenseCache.status || Date.now() - licenseCache.at > LICENSE_TTL_MS) {
    const opts = {};
    // Tests sign throwaway licenses with their own key.
    if (process.env.NODE_ENV === 'test' && process.env.XTRADEVPILOT_LICENSE_TEST_PUBKEY) opts.publicKey = process.env.XTRADEVPILOT_LICENSE_TEST_PUBKEY;
    licenseCache = { at: Date.now(), status: loadLicense(opts) };
  }
  return licenseCache.status;
}
function multiAgentEnabled() {
  return hasFeature(licenseStatus(), 'multi-agent');
}
function editionOf(st) {
  return st && st.valid ? st.tier : 'community';
}
let warnedAgentIdUnlicensed = false;
const MULTI_AGENT_LICENSE_MSG = '[LICENSE_REQUIRED] Multi-agent mode (agentId, tab leases, claim_tab / release_tab / list_tab_leases) is part of XtraDevPilot Team and Enterprise. Multi-tab and multi-browser control work in every edition. See `xtradevpilot license status`.';
function cleanAgentId(v, max = 64) {
  return String(v).replace(/[^A-Za-z0-9_.:@/-]/g, '_').slice(0, max);
}

function verifyBridgeClient(info) {
  const kind = classifyOrigin(info.origin || info.req.headers.origin);
  if (kind === 'web') {
    console.error(`[DevPilot Bridge] Refused connection from origin ${info.origin}.`);
    return false;
  }
  return true;
}

function commandLineOf(pid) {
  try {
    if (process.platform === 'win32') {
      return execSync(`powershell -NoProfile -Command "(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine"`,
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    }
    return execSync(`ps -o args= -p ${pid}`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch (e) {
    return '';
  }
}

// Only ever stop an older xtradevpilot bridge; any other program holding the port is
// left alone (we just report the clash).
function isOurBridge(cmdline) {
  return /node/i.test(cmdline) &&
    (/mcp-server[\\/]index\.js/i.test(cmdline) || /devpilot\.js["']?\s+mcp\b/i.test(cmdline) || /xtradevpilot-mcp/i.test(cmdline));
}

// Is anything accepting TCP connections on 127.0.0.1:port? On Windows a socket bound to
// 127.0.0.1 can coexist with an older bridge bound to 0.0.0.0 on the same port, so a
// successful bind alone does not prove the port is ours.
function portAnswers(port, timeoutMs = 400) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: BRIDGE_HOST, port });
    const done = (v) => { try { sock.destroy(); } catch (e) {} resolve(v); };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

function killPortOccupant(port) {
  const pids = new Set();
  try {
    if (process.platform === 'win32') {
      const output = execSync('netstat -ano -p TCP', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      for (const line of output.split('\n')) {
        const parts = line.trim().split(/\s+/);
        // Proto  Local  Foreign  State  PID
        if (parts.length >= 5 && parts[3] === 'LISTENING' && parts[1].endsWith(':' + port)) {
          const pid = parseInt(parts[4], 10);
          if (pid && pid !== process.pid) pids.add(pid);
        }
      }
    } else {
      const out = execSync(`lsof -t -iTCP:${port} -sTCP:LISTEN`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      for (const s of out.split('\n')) { const pid = parseInt(s, 10); if (pid && pid !== process.pid) pids.add(pid); }
    }
  } catch (err) {
    return; // port free or tool unavailable
  }
  for (const pid of pids) {
    const cmd = commandLineOf(pid);
    if (!isOurBridge(cmd)) {
      console.error(`[DevPilot Bridge] Port ${port} is held by another program (PID ${pid}); not touching it.`);
      continue;
    }
    try {
      if (process.platform === 'win32') execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore' });
      else process.kill(pid, 'SIGKILL');
      console.error(`[DevPilot Bridge] Stopped stale xtradevpilot bridge PID ${pid} on port ${port}.`);
    } catch (e) {}
  }
}

async function startWebSocketServer(retryCount = 0) {
  if (await portAnswers(WSS_PORT)) {
    return handlePortInUse(retryCount);
  }
  try {
    if (wss) {
      try { wss.close(); } catch (e) {}
    }

    if (retryCount > 0) {
      killPortOccupant(WSS_PORT);
    }

    wss = new WebSocketServer({ port: WSS_PORT, host: BRIDGE_HOST, verifyClient: verifyBridgeClient, maxPayload: 64 * 1024 * 1024 });
    wss.on('listening', () => console.error(`[DevPilot Bridge] WebSocket Server listening on ${BRIDGE_HOST}:${WSS_PORT}`));

    wss.on('connection', (ws, req) => {
      let isExtensionSocket = false;
      const originKind = classifyOrigin(req.headers.origin);
      // The real extension is identified by its chrome-extension:// Origin, which a web
      // page cannot forge. That only lets it *register as a browser*. Relaying commands
      // always needs the pairing token, so another installed extension cannot drive the
      // browser just by connecting.
      const extensionOrigin = originKind === 'extension';
      let tokenAuthed = false;
      try {
        const q = new URL(req.url || '/', 'ws://bridge').searchParams.get('token');
        if (tokenMatches(q)) tokenAuthed = true;
      } catch (e) {}

      const refuse = (id, why) => {
        if (id != null) {
          // Text kept as "UNAUTHORIZED: ..." (XtraOS matches that prefix); the code is in errorCode.
          try { ws.send(JSON.stringify({ id, error: `UNAUTHORIZED: ${why}`, errorCode: 'UNAUTHORIZED' })); } catch (e) {}
        }
      };

      ws.on('message', async (message) => {
        try {
          const data = JSON.parse(message);

          if (!tokenAuthed && tokenMatches(data.token)) tokenAuthed = true;
          // The client's name is fixed by its first AUTH; later messages cannot rename it.
          if (data.type === 'AUTH' && ws.clientName === undefined && typeof data.clientName === 'string') ws.clientName = data.clientName.slice(0, 80);

          if (data.type === 'AUTH') {
            ws.send(JSON.stringify({ type: 'AUTH_RESULT', ok: tokenAuthed, protocol: PROTOCOL_VERSION, serverVersion: PKG_VERSION, edition: editionOf(licenseStatus()), multiAgent: multiAgentEnabled(),
              ...(tokenAuthed ? { policy: { layers: policy.layerDocs() }, confirmActions: policy.confirmActions() } : {}) }));
            if (!tokenAuthed) ws.close(4401, 'unauthorized');
            return;
          }

          if (data.role === 'extension') {
            const reportedId = data.meta && data.meta.extensionId ? String(data.meta.extensionId) : null;
            // The id Chrome put in the Origin header cannot be forged by a page or another
            // extension; a reported id must agree with it (review 2026-12-10 #1).
            const originMatch = /^chrome-extension:\/\/([a-p]{32})$/.exec(req.headers.origin || '');
            const originId = originMatch ? originMatch[1] : null;
            const claimedId = originId || reportedId;
            const idMismatch = !!(originId && reportedId && originId !== reportedId);
            const nodePol = policy.loadNodePolicy();
            const pinned = nodePol.layers.some((l) => Array.isArray(l.bridge.extensionIdPin) && l.bridge.extensionIdPin.length);
            const pinOk = !pinned || (claimedId && policy.core.pinAllows(nodePol.layers, String(claimedId)));
            if (!(extensionOrigin || tokenAuthed) || idMismatch || (claimedId && !extensionIdAllowed(String(claimedId))) || !pinOk) {
              console.error('[DevPilot Bridge] Rejected unauthenticated or unpinned browser registration.');
              ws.close(4401, 'unauthorized');
              return;
            }
            const sessionId = data.sessionId;
            // session.allowMultiBrowser:false - one browser only; the same browser may reconnect.
            if (!policy.core.sessionSettings(policy.layersFor(undefined).layers).allowMultiBrowser
                && [...browserSessions.values()].some((b) => b.ws !== ws && b.ws.readyState === 1 && b.sessionId !== sessionId)) {
              try { ws.send(JSON.stringify({ type: 'HELLO_REJECTED', code: 'POLICY_DENIED', reason: 'session.allowMultiBrowser is false and another browser is connected' })); } catch (e) {}
              ws.close(4403, 'policy');
              return;
            }
            isExtensionSocket = true;
            if (sessionId && data.managedPolicy !== undefined) {
              const m = policy.setManagedPolicy(sessionId, data.managedPolicy);
              if (!m.ok) console.error(`[DevPilot Bridge] Browser managed policy is invalid: ${m.error}`);
            }
            let browserId = ws.browserId;
            if (!browserId && sessionId && sessionToBrowserId.has(sessionId)) {
              browserId = sessionToBrowserId.get(sessionId);
            }
            if (!browserId) {
              browserId = nextBrowserId++;
              if (sessionId) sessionToBrowserId.set(sessionId, browserId);
            }
            ws.browserId = browserId;

            // If an older socket was registered under this browserId, gracefully terminate it
            const existing = browserSessions.get(browserId);
            if (existing && existing.ws !== ws) {
              try { existing.ws.close(); } catch (e) {}
            }

            ws.verifiedExtensionId = claimedId || null;
            browserSessions.set(ws.browserId, {
              id: ws.browserId,
              sessionId,
              ws,
              connectedAt: existing ? existing.connectedAt : Date.now(),
              lastSeen: Date.now(),
              meta: data.meta || {},
              protocol: Number(data.protocol) || 1,
              extVersion: data.extVersion || null
            });
            activeExtensionSocket = ws;
            if (!currentBrowserId || !browserSessions.has(currentBrowserId)) {
              currentBrowserId = ws.browserId;
            }
            const ids = new Set([...browserSessions.values()].map((s) => s.meta && s.meta.extensionId).filter(Boolean));
            if (ids.size > 1) {
              console.error(`[DevPilot Bridge] Warning: browsers registered from ${ids.size} different extension ids (${[...ids].join(', ')}). Set XTRADEVPILOT_EXTENSION_ID to pin the real one.`);
            }
            if ((Number(data.protocol) || 1) < PROTOCOL_VERSION) {
              console.error(`[DevPilot Bridge] Browser #${ws.browserId} runs an older extension (protocol ${data.protocol || 1}); reload the extension to update it.`);
            }
            const helloLog = ensureAudit();
            if (helloLog && sessionId) {
              try { helloLog.append({ event: 'ext_session', installSessionId: sessionId, browserId: ws.browserId, extensionId: claimedId || null, extVersion: data.extVersion || null }); } catch (e) {}
            }
            try { ws.send(JSON.stringify({ type: 'HELLO_ACK', protocol: PROTOCOL_VERSION, serverVersion: PKG_VERSION, nodeLayers: policy.layerDocs({ includeManaged: false }),
              auditEnabled: currentAuditSettings().enabled, lastAckedSeq: helloLog && sessionId ? helloLog.lastAckedSeq(sessionId) : null })); } catch (e) {}
            console.error(`[DevPilot Bridge] Browser #${ws.browserId} connected on port ${WSS_PORT}. Total active browsers: ${browserSessions.size}`);
            return;
          }
          
          if (data.type === 'AUDIT' && tokenAuthed && !isExtensionSocket && ws.clientName === 'xtradevpilot-mcp(client-mode)' && data.event && typeof data.event === 'object') {
            const log = ensureAudit();
            const ev = data.event;
            // Chain-maintenance records are the bridge's own; a client can't write them (review #5).
            if (log && !(typeof ev.event === 'string' && AUDIT_RESERVED_EVENTS.has(ev.event))) {
              const { ts, policyHash, seq, prev, v, src, host, osUser, ...rest } = ev;
              try { log.append({ ...rest, relayedBy: ws.clientName, clientTs: typeof ts === 'string' ? ts.slice(0, 40) : undefined, policyHash: policy.policyHashFor(undefined) }); } catch (e) {}
            }
            return;
          }

          if (data.type === 'AUDIT_SYNC' && isExtensionSocket && ws.browserId && Array.isArray(data.lines)) {
            const sess = browserSessions.get(ws.browserId);
            const log = ensureAudit();
            if (sess && sess.sessionId && log) {
              try {
                const r = log.appendExtensionLines(sess.sessionId, data.lines.slice(0, 200));
                ws.send(JSON.stringify({ type: 'AUDIT_ACK', lastAckedSeq: r.lastAckedSeq }));
              } catch (e) { console.error(`[DevPilot Bridge] extension audit sync failed: ${e.message}`); }
            }
            return;
          }

          if (data.type === 'POLICY_MANAGED' && isExtensionSocket && ws.browserId) {
            const sess = browserSessions.get(ws.browserId);
            if (sess && sess.sessionId) {
              const m = policy.setManagedPolicy(sess.sessionId, data.managedPolicy);
              if (!m.ok) console.error(`[DevPilot Bridge] Browser managed policy is invalid: ${m.error}`);
              broadcastPolicy(true);
            }
            return;
          }

          if (data.type === 'PING') {
            if (ws.browserId && browserSessions.has(ws.browserId)) {
              browserSessions.get(ws.browserId).lastSeen = Date.now();
            }
            return; // Ignore keep-alive pings
          }
          
          if (data.id && pendingRequests.has(data.id) && !data.action) {
            const pending = pendingRequests.get(data.id);
            // Only the browser the command went to may answer it; otherwise any
            // client could resolve guessable ids with fake page content.
            if (pending.socket !== ws) return;
            if (data.meta && data.meta.tabUrl && pending.ctx) pending.ctx.tabUrl = data.meta.tabUrl;
            if (data.error) {
              pending.reject(new Error(data.error));
            } else {
              pending.resolve(data.result);
            }
            pendingRequests.delete(data.id);
            return;
          }

          if (data.id && data.action) {
            if (!tokenAuthed) {
              refuse(data.id, 'send the bridge pairing token first (see ~/.xtradevpilot/bridge-token).');
              return;
            }
            if (isExtensionSocket) {
              refuse(data.id, 'browser sockets cannot issue commands.');
              return;
            }
            const relayT0 = Date.now();
            const relayCtx = { relay: true };
            const relayAudit = { decision: 'allow', rule: null, outcome: 'ok', errorCode: null, pii: null, scrubbed: 0 };
            try {
              let result;
              // The relaying client's own agent key is namespaced under this socket's
              // client name, so it can never pose as another client's agent.
              // Another xtradevpilot server in client mode relays its own MCP agents
              // (mcp-<pid>[:agentId]); keep those keys as they are, so the same agent
              // keeps its leases if that server later takes over as the primary bridge.
              // Leases coordinate cooperating agents of one OS user; they are not a
              // security boundary (any token holder may claim_tab with force).
              const relayed = typeof data._agent === 'string' ? data._agent : '';
              const wsAgent = /^mcp-\d+(:[A-Za-z0-9_.:@/-]{1,64})?$/.test(relayed)
                ? relayed
                : `ws:${cleanAgentId(ws.clientName || 'client')}` + (relayed ? `/${cleanAgentId(relayed, 140)}` : '');
              const relayManagedKey = managedKeyFor(data.browserId);
              try { broadcastPolicy(); } catch (e) {}
              try { await relayPolicyGate(data, relayManagedKey, ws.clientName === 'xtradevpilot-mcp(client-mode)'); } catch (e) { relayAudit.decision = 'deny'; relayAudit.rule = e.message.slice(0, 300); throw e; }
              if (data.action === 'GET_POLICY') {
                result = policyReport();
              } else if (data.action === 'GET_BRIDGE_STATUS') {
                result = await bridgeStatus();
              } else if (data.action === 'LIST_BROWSERS') {
                result = await listBrowsers();
              } else if (data.action === 'SWITCH_BROWSER') {
                const targetId = parseInt(data.browserId, 10);
                if (!browserSessions.has(targetId) || browserSessions.get(targetId).ws.readyState !== 1) {
                  throw new Error(`Browser #${targetId} is not connected.`);
                }
                currentBrowserId = targetId;
                result = { success: true, currentBrowserId: targetId };
              } else {
                // Forward only the command's own fields: never the token, and never the
                // client's request id/action (the old code turned the command name into a
                // bogus subAction and leaked the pairing token to the extension).
                const payload = {};
                for (const [k, v] of Object.entries(data)) if (!RELAY_STRIP.has(k)) payload[k] = v;
                // A client-mode server confirmed its composite call with the user already (review #9).
                if (ws.clientName === 'xtradevpilot-mcp(client-mode)' && Array.isArray(data._confirmedCategories)) payload._confirmedCategories = data._confirmedCategories.map(String).slice(0, 10);
                if (multiAgentEnabled()) payload._agent = wsAgent;
                result = await callContext.run(relayCtx, () => askExtension(data.action, payload));
              }
              {
                const relayTool = policy.core.ACTION_TOOL[data.action];
                const cfg = PII_EXEMPT_TOOLS.has(relayTool) ? null : piiConfig(['LIST_TABS', 'LIST_BROWSERS'].includes(data.action) ? 'all' : relayManagedKey);
                if (!PII_EXEMPT_TOOLS.has(relayTool) || vault.hasSecrets()) {
                  try { const o = outboundValue(result, cfg); result = o.value; relayAudit.pii = o.pii; relayAudit.scrubbed = o.scrubbed; }
                  catch (e) { relayAudit.decision = 'deny'; if (e.piiCounts) relayAudit.pii = e.piiCounts; throw e; }
                }
              }
              ws.send(JSON.stringify({ id: data.id, result }));
            } catch (err) {
              const { code } = classifyError(err.message);
              const safeMsg = outboundText(err.message, piiConfig(managedKeyFor(data.browserId)));
              const msg = /^\[[A-Z_]+\]/.test(safeMsg) ? safeMsg : `[${code}] ${safeMsg}`;
              relayAudit.outcome = 'error'; relayAudit.errorCode = code;
              if (code === 'CREDENTIAL_DENIED' || code === 'PII_BLOCKED') relayAudit.decision = 'deny';
              ws.send(JSON.stringify({ id: data.id, error: msg, errorCode: code }));
            } finally {
              const fromClientMode = ws.clientName === 'xtradevpilot-mcp(client-mode)';
              const tool = policy.core.ACTION_TOOL[data.action] || null;
              const relayedClient = fromClientMode && data._client && typeof data._client === 'object'
                ? { via: 'mcp', name: String(data._client.name || 'unknown').slice(0, 80), version: data._client.version ? String(data._client.version).slice(0, 40) : null }
                : { via: 'ws', name: ws.clientName || 'unknown' };
              auditCall({ client: relayedClient, relayedBy: fromClientMode ? ws.clientName : undefined, browserId: data.browserId ?? currentBrowserId ?? null,
                agent: typeof data._agent === 'string' ? data._agent : null, tool: tool === policy.core.INTERNAL ? null : tool, action: data.action,
                args: maskMerge(Object.fromEntries(Object.entries(data).filter(([k]) => !RELAY_STRIP.has(k) && k !== '_auditArgs')), fromClientMode ? data._auditArgs : null), decision: relayAudit.decision, rule: relayAudit.rule, outcome: relayAudit.outcome, errorCode: relayAudit.errorCode,
                durationMs: Date.now() - relayT0, tabUrl: relayCtx.tabUrl || null, managedKey: managedKeyFor(data.browserId),
                extra: { ...(relayAudit.pii && PII.total(relayAudit.pii) ? { pii: relayAudit.pii } : {}), ...(relayAudit.scrubbed ? { scrubbed: relayAudit.scrubbed } : {}) } });
            }
            return;
          }
        } catch (e) {
          console.error(`[DevPilot Bridge] Failed to parse WebSocket message:`, e);
        }
      });

      ws.on('close', () => {
        // Requests waiting on this browser will never be answered: fail them now
        // instead of letting each wait out its full timeout (one extension restart used
        // to turn into a string of 15 s TIMEOUTs).
        for (const [id, p] of pendingRequests) {
          if (p.socket === ws) {
            pendingRequests.delete(id);
            p.reject(new Error('[BRIDGE_DISCONNECTED] The browser disconnected before replying (the extension restarted or reloaded). Retry in a moment.'));
          }
        }
        if (ws.browserId) {
          const current = browserSessions.get(ws.browserId);
          if (current && current.ws === ws) {
            browserSessions.delete(ws.browserId);
            console.error(`[DevPilot Bridge] Browser #${ws.browserId} disconnected. Remaining active: ${browserSessions.size}`);
            if (currentBrowserId === ws.browserId) {
              const alive = Array.from(browserSessions.keys()).filter(id => browserSessions.get(id).ws.readyState === 1);
              currentBrowserId = alive.length > 0 ? alive[0] : null;
            }
          }
        }
        if (activeExtensionSocket === ws) {
          activeExtensionSocket = null;
        }
      });

      ws.on('error', (err) => {
        console.error(`[DevPilot Bridge] Extension socket error: ${err.message}`);
      });
    });

    wss.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        handlePortInUse(retryCount);
      } else {
        console.error(`[DevPilot Bridge] WebSocket Server error: ${err.message}`);
      }
    });
  } catch (err) {
    if (err.code === 'EADDRINUSE') {
      handlePortInUse(retryCount);
    } else {
      console.error(`[DevPilot Bridge] Failed to start WebSocketServer: ${err.message}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Client mode: a second MCP server (another IDE window) must not kill a live
// bridge. If the port answers our token, we relay browser commands through it.
// Only an xtradevpilot bridge that does NOT answer is treated as stale.
// ---------------------------------------------------------------------------
let clientModeSocket = null;
const clientPending = new Map(); // id -> { resolve, reject, timer }

function probeBridge(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ws) => { if (!done) { done = true; resolve(ws); } };
    let sock;
    try {
      sock = new WebSocket(`ws://${BRIDGE_HOST}:${port}`);
    } catch (e) { return finish(null); }
    const timer = setTimeout(() => { try { sock.terminate(); } catch (e) {} finish(null); }, timeoutMs);
    sock.on('open', () => {
      sock.send(JSON.stringify({ type: 'AUTH', token: BRIDGE_TOKEN, clientName: 'xtradevpilot-mcp(client-mode)', protocol: PROTOCOL_VERSION }));
    });
    sock.on('message', (raw) => {
      let msg; try { msg = JSON.parse(raw.toString()); } catch (e) { return; }
      if (msg.type === 'AUTH_RESULT') {
        clearTimeout(timer);
        // A primary from before 2.8 sends no version at all: that is the stale case to name.
        if (msg.ok) primaryServerVersion = msg.serverVersion ? String(msg.serverVersion) : 'older than 2.8';
        if (msg.ok && msg.policy && Array.isArray(msg.policy.layers)) { applyRemoteManaged(msg.policy.layers); notePrimaryLayers(msg.policy.layers); }
        if (msg.ok) finish(sock);
        else { try { sock.close(); } catch (e) {} finish(null); }
      }
    });
    sock.on('error', () => { clearTimeout(timer); finish(null); });
    sock.on('close', () => { clearTimeout(timer); finish(null); });
  });
}

// Client mode decides Node-side calls itself, so it keeps the primary's managed layers.
function applyRemoteManaged(layers) {
  const seen = new Set();
  for (const l of layers || []) {
    const m = /^managed:(.+)$/.exec(l.source || '');
    if (m) { seen.add(m[1]); policy.setManagedPolicy(m[1], l.doc); }
  }
  for (const d of policy.managedLayerDocs()) { const k = d.source.slice('managed:'.length); if (!seen.has(k)) policy.clearManagedPolicy(k); }
}

function enterClientMode(sock) {
  clientModeSocket = sock;
  console.error(`[DevPilot Bridge] Another xtradevpilot bridge already owns port ${WSS_PORT}; running in client mode and relaying through it.`);
  sock.removeAllListeners('message');
  sock.removeAllListeners('close');
  sock.on('message', (raw) => {
    let msg; try { msg = JSON.parse(raw.toString()); } catch (e) { return; }
    if (msg.type === 'POLICY_LAYERS' && Array.isArray(msg.layers)) { applyRemoteManaged(msg.layers); notePrimaryLayers(msg.layers); return; }
    if (msg.id == null || !clientPending.has(msg.id)) return;
    const p = clientPending.get(msg.id);
    clientPending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) p.reject(new Error(msg.error)); else p.resolve(msg.result);
  });
  sock.on('close', () => {
    if (clientModeSocket !== sock) return;
    clientModeSocket = null;
    for (const [id, p] of clientPending) { clearTimeout(p.timer); p.reject(new Error('[BRIDGE_DISCONNECTED] The bridge this client relays through went away.')); clientPending.delete(id); }
    console.error('[DevPilot Bridge] Lost the primary bridge; trying to take over the port in 5s...');
    setTimeout(() => startWebSocketServer(0), 5000);
  });
}

async function handlePortInUse(retryCount) {
  const live = await probeBridge(WSS_PORT);
  if (live) return enterClientMode(live);
  if (retryCount < 3) {
    console.error(`[DevPilot Bridge] Port ${WSS_PORT} is in use and does not answer as a current bridge (an older xtradevpilot, or another program). Clearing a stale xtradevpilot occupant...`);
    killPortOccupant(WSS_PORT);
    setTimeout(() => startWebSocketServer(retryCount + 1), 500);
  } else {
    console.error(`[DevPilot Bridge] Port ${WSS_PORT} remains unavailable after retries.`);
  }
}

if (!process.env.XTRADEVPILOT_NO_BRIDGE) startWebSocketServer();

// Per-call browser targeting: a tool call's browserId applies to that call only
// (it used to switch the default browser for every later call).
const callContext = new AsyncLocalStorage();

// ------------------------------------------------------------------ policy (Phase 1)
// The managed layer that applies to a command: the target browser's (A.7 #6).
function managedKeyFor(browserId) {
  const id = browserId !== undefined && browserId !== null ? parseInt(browserId, 10) : currentBrowserId;
  const s = browserSessions.get(id);
  return s && s.sessionId ? s.sessionId : undefined;
}

// Disk exports: the caller's level, but never below the policy's (or 'mask' by default, 6.2).
const LEVEL_RANK = { off: 0, mask: 1, drop: 2 };
function exportRedaction(requested) {
  const layers = policy.layersFor(undefined).layers;
  let best = requested || 'mask';
  for (const kind of ['authHeaders', 'cookies']) {
    const lv = policy.core.redactionLevel(layers, kind, { explicitOnly: true });
    if (LEVEL_RANK[lv] > LEVEL_RANK[best]) best = lv;
  }
  return best;
}

// ------------------------------------------------------------------ trust pack: outbound filter
// PII masking (policy pii) and secret scrubbing (always, once a secret was filled) for every
// result, error, audit text and written file (design 2026-12-10-enterprise-trust-pack 6.5/6.6).
function piiConfig(managedKey) {
  try { return PII.compilePii(managedKey === 'all' ? policy.layersFor(undefined).layers : policy.layersFor(managedKey).layers); } catch (e) { return null; }
}
const PII_EXEMPT_TOOLS = new Set(['get_policy', 'get_bridge_status', 'license_status', 'list_tab_leases', 'resume_automation', 'capture_screenshot']);
function piiBlocked(counts) {
  const types = Object.keys(counts);
  const e = new Error(`[PII_BLOCKED] ${PII.total(counts)} item(s) of personal data (${types.join(', ')}) in the result; policy pii.mode is block.`);
  e.piiCounts = counts;
  return e;
}
/** Filter a result value. Returns {value, pii, scrubbed}; throws PII_BLOCKED in block mode. */
function outboundValue(value, cfg) {
  const s = vault.scrubValue(value);
  if (!cfg) return { value: s.value, pii: {}, scrubbed: s.count };
  const r = PII.scanValue(s.value, cfg);
  if (cfg.mode === 'block' && PII.total(r.counts)) throw piiBlocked(r.counts);
  return { value: cfg.mode === 'block' ? s.value : r.value, pii: r.counts, scrubbed: s.count };
}
/** Filter text that must never throw (errors, audit rules): block mode withholds it. */
function outboundText(text, cfg) {
  const s = vault.scrub(String(text));
  if (!cfg) return s.text;
  const r = PII.scanText(s.text, cfg);
  if (cfg.mode === 'block' && PII.total(r.counts)) return '[PII_BLOCKED] error text withheld';
  return r.text;
}
/** File content written by a tool: masked, scrubbed; block mode refuses file tools outright. */
function fileText(text, cfg) {
  const s = vault.scrub(String(text));
  if (!cfg) return s.text;
  return PII.scanText(s.text, cfg).text;
}
function refuseFileToolsUnderBlock(cfg, tool) {
  if (cfg && cfg.mode === 'block') throw new Error(`[PII_BLOCKED] ${tool} writes raw page data to disk, which the policy blocks (pii.mode block).`);
}
function addCounts(into, from) { for (const [k, v] of Object.entries(from || {})) into[k] = (into[k] || 0) + v; return into; }

function policyError(d, tool) {
  return new Error(`[${d.code || 'POLICY_DENIED'}] ${d.rule || 'blocked by policy'}: ${tool}`);
}

// Gate for raw WS commands (14.3, 14.10 R1/R8). With no policy at all, behaviour stays as in 2.9.
async function relayPolicyGate(data, managedKey, fromClientMode = false) {
  const tool = policy.core.ACTION_TOOL[data.action];
  if (data.action === 'FILL_SECRET') {
    // Only a client-mode xtradevpilot server may relay a secret fill (6.6 item 8).
    if (!fromClientMode) throw new Error('[CREDENTIAL_DENIED] FILL_SECRET can only come from an xtradevpilot MCP server.');
    const tab = await askExtension('GET_TAB_INFO', { tabId: data.tabId, browserId: data.browserId });
    let origin = null; try { origin = new URL(tab.url).origin; } catch (e) {}
    if (tab.pendingUrl) {
      let pend = null; try { pend = new URL(tab.pendingUrl).origin; } catch (e) {}
      if (pend !== origin) throw new Error('[CREDENTIAL_DENIED] the tab is navigating to another site');
    }
    const c = policy.core.credentialAllowed(policy.layersFor(managedKey).layers, data.ref, origin);
    if (!c.allow) throw new Error(`[CREDENTIAL_DENIED] ${c.rule}`);
    const td = policy.decideTool({ tool: 'fill_credential', args: { ref: data.ref }, managedKey, urls: origin ? [origin] : [] });
    if (!td.allow) throw new Error(`[${td.code || 'POLICY_DENIED'}] ${td.rule}: fill_credential`);
    if (typeof data.value === 'string') vault.registerSecret(data.value);
    return;
  }
  const strict = policy.hasPolicy();
  if (tool === policy.core.INTERNAL) {
    // A client-mode server asks the primary's browser to confirm its Node-side work (R2).
    if (data.action === 'CONFIRM_REQUEST' && fromClientMode) return;
    if (strict || data.action === 'CONFIRM_REQUEST') throw new Error(`[UNKNOWN_ACTION] ${data.action} is internal and cannot be sent by a client.`);
    return;
  }
  if (!tool) {
    if (strict) throw new Error(`[UNKNOWN_ACTION] Unknown action ${data.action}.`);
    return;
  }
  const d = policy.decideTool({ tool, args: data, managedKey });
  if (!d.allow) throw policyError(d, tool);
  if ((data.action === 'UPLOAD_FILE' || data.action === 'DROP_FILES') && policy.readRootsSet(managedKey)) {
    const paths = Array.isArray(data._srcPaths) ? data._srcPaths : [];
    if (!paths.length) throw new Error('[POLICY_DENIED] files.readRoots: source path not declared (_srcPaths) for an upload from a client.');
    for (const sp of paths) policy.checkPath(String(sp), 'read', { managedKey });
  }
}

function policyReport() {
  const node = policy.loadNodePolicy();
  const effective = { node: policy.core.effective(node.layers) };
  for (const [id, s] of browserSessions) if (s.sessionId) effective[String(id)] = policy.effectiveFor(s.sessionId);
  return {
    layers: policy.layerDocs(),
    hash: node.hash,
    errors: node.errors.map((e) => e.error),
    files: policy.policyFiles(),
    effective
  };
}

// ---- Version mismatch
// After an update one side often still runs the old code: the extension was not
// reloaded, or another app still runs an old bridge that owns the port. Commands then
// fail in confusing ways, so say it plainly.
let primaryServerVersion = null; // client mode: the version of the bridge that owns the port
const parseVer = (v) => { const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v || '')); return m ? [+m[1], +m[2], +m[3]] : null; };
function cmpVer(a, b) { const x = parseVer(a), y = parseVer(b); if (!x || !y) return 0; for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1; return 0; }
function extVersionWarning(extVersion, browserId) {
  const c = cmpVer(extVersion, PKG_VERSION);
  if (!c) return null;
  return c < 0
    ? `Browser ${browserId} runs extension ${extVersion}, older than this bridge (${PKG_VERSION}). Reload the extension in chrome://extensions (or update it), or new features will fail.`
    : `Browser ${browserId} runs extension ${extVersion}, newer than this bridge (${PKG_VERSION}). Update the bridge (npm install -g xtradevpilot@latest) and restart your AI app.`;
}
function versionWarnings() {
  const out = [];
  if (clientModeSocket && primaryServerVersion) {
    const c = parseVer(primaryServerVersion) ? cmpVer(primaryServerVersion, PKG_VERSION) : -1;
    if (c < 0) out.push(`The bridge that owns the browser connection (port ${WSS_PORT}) is ${primaryServerVersion}, older than this one (${PKG_VERSION}); it was started by another app or an older session. Quit and restart that app so it runs the new version.`);
    else if (c > 0) out.push(`This bridge (${PKG_VERSION}) is older than the one that owns the browser connection (${primaryServerVersion}). Update it (npm install -g xtradevpilot@latest) and restart your AI app.`);
  }
  if (!clientModeSocket) for (const s of browserSessions.values()) { if (s.ws.readyState === 1) { const w = extVersionWarning(s.extVersion, s.id); if (w) out.push(w); } }
  return out;
}
// Each warning is attached once per bridge run, to the next tool result.
const versionWarningsShown = new Set();
function newVersionWarnings() {
  const fresh = versionWarnings().filter((w) => !versionWarningsShown.has(w));
  for (const w of fresh) versionWarningsShown.add(w);
  return fresh;
}

async function bridgeStatus() {
  const lic = licenseStatus();
  const browsers = await Promise.all([...browserSessions.values()].filter((s) => s.ws.readyState === 1).map(async (s) => {
    let stopped = null;
    try {
      const st = await Promise.race([askExtension('GET_AUTOMATION_STATE', { browserId: s.id }), new Promise((r) => setTimeout(() => r(null), 1500))]);
      if (st && typeof st.stopped === 'boolean') stopped = st.stopped;
    } catch (e) {}
    const vw = extVersionWarning(s.extVersion, s.id);
    return { browserId: s.id, extensionId: (s.meta && s.meta.extensionId) || null, extVersion: s.extVersion, protocol: s.protocol, stopped, policyHash: policy.policyHashFor(s.sessionId), ...(vw ? { versionWarning: vw } : {}) };
  }));
  const warnings = versionWarnings();
  return {
    serverVersion: PKG_VERSION,
    ...(warnings.length ? { warnings } : {}),
    protocol: PROTOCOL_VERSION,
    edition: editionOf(lic),
    licenseExpiresAt: lic && lic.expiresAt ? lic.expiresAt : null,
    policyHash: policy.loadNodePolicy().hash,
    browsers,
    stopped: browsers.length ? browsers.some((b) => b.stopped === true) : null,
    audit: auditStatus()
  };
}

// ------------------------------------------------------------------ audit (Phase 1, 6.3 / 14.4)
// Only the primary bridge writes (one writer per machine); a client-mode server sends its
// Node-only records to the primary as {type:'AUDIT', event}.
let auditLog = null;
const webhookForwarders = new Map(); // url -> forwarder
// Tools whose confirmation the bridge asks for up front (they write files themselves or
// run several browser commands), instead of the extension prompting per command (14.8 B4).
const BRIDGE_CONFIRMED_TOOLS = new Set(['reconstruct_source_tree', 'extract_api_endpoints', 'export_rea_evidence']);
const AUDIT_RESERVED_EVENTS = new Set(['audit_anchor', 'ext_anchor', 'audit_gap', 'audit_recovered', 'audit_dropped', 'ext_session']);
const NODE_ONLY_TOOLS = new Set(['reconstruct_source_tree', 'extract_api_endpoints', 'license_status', 'get_policy', 'get_bridge_status']);

function currentAuditSettings() { return policy.core.auditSettings(policy.layersFor(undefined).layers); }
function isPrimaryBridge() { return !!wss && !clientModeSocket; }

function forwardToWebhooks(record) { for (const f of webhookForwarders.values()) f.enqueue(record); }

function syncWebhooks(list) {
  // Keyed by the whole webhook config, so changing any field restarts its forwarder (trust pack 6.5 item 20).
  const want = new Map(list.map((w) => [w.key, w]));
  for (const [key, f] of webhookForwarders) if (!want.has(key)) { f.close(0); webhookForwarders.delete(key); }
  for (const [key, w] of want) {
    if (webhookForwarders.has(key)) continue;
    const forwarder = createWebhookForwarder({
      config: { url: w.url, format: w.format, authEnv: w.authEnv, authFile: w.authFile, sentinel: w.sentinel, datadog: w.datadog },
      onDrop: (count, reason) => { try { if (auditLog) auditLog.append({ event: 'audit_dropped', count, reason, webhook: forwarder.origin }); } catch (e) {} }
    });
    webhookForwarders.set(key, forwarder);
  }
}

function ensureAudit() {
  if (!isPrimaryBridge()) return null;
  const st = currentAuditSettings();
  if (!st.enabled) return null;
  if (!auditLog) {
    try { auditLog = createAuditLog({ retentionDays: st.retentionDays, onRecord: forwardToWebhooks, chain: WSS_PORT !== 42819 ? `bridge-p${WSS_PORT}` : 'bridge' }); }
    catch (e) { console.error(`[DevPilot Bridge] Audit log unavailable: ${e.message}`); return null; }
  }
  auditLog.setRetentionDays(st.retentionDays);
  syncWebhooks(st.webhooks);
  return auditLog;
}

function mcpClientInfo() {
  try { const v = server.getClientVersion(); if (v) return { via: 'mcp', name: v.name || 'unknown', version: v.version || null }; } catch (e) {}
  return { via: 'mcp', name: 'unknown', version: null };
}

function originOf(u) { try { const x = new URL(u); return x.origin === 'null' ? x.protocol : x.origin; } catch (e) { return null; } }

/** Write one audit record for a finished (or refused) call. */
function auditCall(c) {
  try {
    const st = currentAuditSettings();
    if (!st.enabled) return;
    const { layers } = policy.layersFor(c.managedKey);
    const event = {
      client: c.client, browserId: c.browserId ?? null, agent: c.agent || null, userLabel: policy.core.userLabelOf(layers),
      tabOrigin: c.tabUrl ? originOf(c.tabUrl) : null, tool: c.tool || null, action: c.action || null,
      category: c.tool ? (policy.core.TOOL_CATEGORY[c.tool] || null) : null,
      args: vault.scrubValue(redactArgs(c.tool, c.args || {}, st.includeArgs)).value, decision: c.decision || 'allow', rule: c.rule ? outboundText(c.rule, piiConfig(c.managedKey)) : null,
      outcome: c.outcome, errorCode: c.errorCode || null, durationMs: c.durationMs, policyHash: policy.policyHashFor(c.managedKey),
      ...(c.relayedBy ? { relayedBy: c.relayedBy } : {}), ...(c.extra || {})
    };
    if (isPrimaryBridge()) { const log = ensureAudit(); if (log) log.append(event); }
    else if (clientModeSocket && clientModeSocket.readyState === 1 && c.sendToPrimary) {
      clientModeSocket.send(JSON.stringify({ type: 'AUDIT', event }));
    }
  } catch (e) { console.error(`[DevPilot Bridge] audit write failed: ${e.message}`); }
}

let auditStatus = () => {
  const st = currentAuditSettings();
  if (!st.enabled) return { enabled: false };
  const log = ensureAudit();
  return { enabled: true, file: log ? log.currentFile : null, lastSeq: log ? log.lastSeq : null, writer: isPrimaryBridge() ? 'this bridge' : 'primary bridge',
    webhooks: [...webhookForwarders.values()].map((f) => f.status()) };
};

// Push the Node policy layers to browsers and client-mode servers when they change.
let lastPolicyHash = null;
function broadcastPolicy(force = false) {
  if (!wss) return;
  const node = policy.loadNodePolicy();
  const hash = `${node.hash}|${policy.layerDocs().length}|${node.errors.length}`;
  if (!force && hash === lastPolicyHash) return;
  lastPolicyHash = hash;
  const nodeMsg = JSON.stringify({ type: 'POLICY_NODE_LAYERS', nodeLayers: policy.layerDocs({ includeManaged: false }), auditEnabled: currentAuditSettings().enabled });
  const clientMsg = JSON.stringify({ type: 'POLICY_LAYERS', layers: policy.layerDocs(), confirmActions: policy.confirmActions() });
  const pinLayers = node.layers;
  for (const s of browserSessions.values()) {
    if (s.ws.readyState !== 1) continue;
    const id = s.ws.verifiedExtensionId;
    const pinnedNow = pinLayers.some((l) => Array.isArray(l.bridge.extensionIdPin) && l.bridge.extensionIdPin.length);
    if (pinnedNow && (!id || !policy.core.pinAllows(pinLayers, id))) { try { s.ws.close(4401, 'unauthorized'); } catch (e) {} continue; }
    try { s.ws.send(nodeMsg); } catch (e) {}
  }
  for (const c of wss.clients) {
    if (c.readyState === 1 && c.clientName === 'xtradevpilot-mcp(client-mode)') { try { c.send(clientMsg); } catch (e) {} }
  }
}
setInterval(() => { try { broadcastPolicy(); } catch (e) {} }, 2000).unref();

async function listBrowsers() {
  if (clientModeSocket) return askExtension('LIST_BROWSERS', {});
  const live = [...browserSessions.entries()].filter(([, s]) => s.ws.readyState === 1);
  const tabs = await Promise.all(live.map(([id]) =>
    askExtension('GET_TAB_INFO', { browserId: id, timeoutMs: 2000 }).catch(() => null)));
  return live.map(([id, session], i) => {
    const activeTab = tabs[i];
    return {
      browserId: id,
      active: id === currentBrowserId,
      title: activeTab?.title || 'Unknown Tab',
      url: activeTab?.url || '',
      dimensions: activeTab ? `${activeTab.width}x${activeTab.height}` : undefined,
      connectedAt: new Date(session.connectedAt).toISOString(),
      lastSeen: new Date(session.lastSeen).toISOString(),
      extensionId: session.meta?.extensionId,
      extVersion: session.extVersion || undefined,
      ...(extVersionWarning(session.extVersion, id) ? { versionWarning: extVersionWarning(session.extVersion, id) } : {}),
      protocol: session.protocol || 1,
      meta: session.meta || {}
    };
  });
}

// Every tool result is capped so one call cannot flood the agent's context (a full
// Wikipedia DOM is ~116k tokens; Claude Code refuses MCP results over 25k tokens).
// ~80k characters is ~20k tokens. XTRADEVPILOT_MAX_OUTPUT_CHARS changes it; 0 turns it off.
const OUTPUT_MAX = (() => {
  const v = process.env.XTRADEVPILOT_MAX_OUTPUT_CHARS;
  if (v === undefined || v === '') return 80000;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 80000;
})();
// How to ask for less, per tool, shown when a result is cut.
const NARROW_HINTS = {
  get_dom_snapshot: 'Use get_clean_dom_snapshot with rootSelector, or get_ax_tree.',
  get_clean_dom_snapshot: 'Pass rootSelector to read one part of the page, or use get_ax_tree.',
  get_ax_tree: 'Use get_clean_dom_snapshot with rootSelector to read one part of the page.',
  extract_structured_data: 'Pass targetSelector (and itemSelector) to extract one table or list.',
  execute_script: 'Return less (a slice, a count, specific fields).',
  get_console_logs: 'The oldest entries were dropped; the newest are kept.',
  get_network_logs: 'The oldest entries were dropped; the newest are kept. export_har writes every request to a file.',
  list_tabs: 'Close tabs you no longer need.',
  download_sources: 'Pass selector or types to download less.'
};
const KEEP_NEWEST = new Set(['get_console_logs', 'get_network_logs']);

// Cuts a result that would serialize to more than `max` characters. Lists lose whole
// entries (the oldest for logs); otherwise the longest text is cut. The result says
// what was cut and how to ask for less.
function capOutput(tool, result, max = OUTPUT_MAX) {
  if (!max) return result;
  const size = (v) => (typeof v === 'string' ? v.length : (JSON.stringify(v) || '').length);
  const total = size(result);
  if (total <= max) return result;
  const hint = NARROW_HINTS[tool] || 'Ask for less (a selector or a narrower query).';
  const budget = Math.max(1000, max - 400);
  // A list, or an object whose bulk is one list: keep as many whole entries as fit.
  let arr = null, key = null;
  if (Array.isArray(result)) arr = result;
  else if (result && typeof result === 'object') {
    for (const [k, v] of Object.entries(result)) if (Array.isArray(v) && size(v) > total / 2) { arr = v; key = k; }
  }
  if (arr && arr.length > 1) {
    const newest = KEEP_NEWEST.has(tool);
    const rest = key ? size({ ...result, [key]: [] }) : 2;
    const kept = [];
    let used = rest;
    for (let i = 0; i < arr.length; i++) {
      const item = arr[newest ? arr.length - 1 - i : i];
      const n = size(item) + 1;
      if (used + n > budget - 500) break; // room for the "truncated" note
      kept.push(item); used += n;
    }
    if (newest) kept.reverse();
    // Not even one entry fits: return that entry (the newest for logs), itself cut.
    if (!kept.length) kept.push(capOutput(tool, arr[newest ? arr.length - 1 : 0], Math.max(1000, budget - rest - 300)));
    const truncated = { shown: kept.length, total: arr.length, note: `Cut to ${kept.length} of ${arr.length} entries to stay under ${max} characters. ${hint}` };
    const out = key ? { ...result, [key]: kept, truncated } : { items: kept, truncated };
    if (size(out) <= budget) return out;
    // The rest of the object is itself too big: fall through and cut it as text.
  }
  const note = `Cut to fit ${max} of ${total} characters. ${hint}`;
  // Longest prefix of `str` whose built result still serializes within the budget.
  // Measured after JSON escaping: quotes and newlines grow when stringified.
  const fit = (str, build) => {
    let lo = 0, hi = str.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (size(build(str.slice(0, mid))) <= budget) lo = mid; else hi = mid - 1;
    }
    return build(str.slice(0, lo));
  };
  if (typeof result === 'string') return fit(result, (v) => ({ truncated: true, totalChars: total, value: v, note }));
  // Cut the longest string field (html, tree, text...) if that is enough.
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    let longKey = null;
    for (const [k, v] of Object.entries(result)) if (typeof v === 'string' && (!longKey || v.length > result[longKey].length)) longKey = k;
    if (longKey && size({ ...result, [longKey]: '', truncated: true, totalChars: total, note }) < budget) {
      return fit(result[longKey], (v) => ({ ...result, [longKey]: v, truncated: true, totalChars: total, note }));
    }
  }
  // Anything else (a nested tree, say): the start of its JSON, as text.
  return fit(JSON.stringify(result), (v) => ({ truncated: true, totalChars: total, value: v, note: note + ' value is the start of the JSON, cut off.' }));
}

// URLs for open_tab / navigate. Without a scheme Chrome resolved "127.0.0.1:47140/app" or
// "not a url" against the extension's own address and reported success.
const URL_SCHEMES = new Set(['http:', 'https:', 'file:', 'about:', 'chrome:', 'edge:', 'data:', 'view-source:', 'blob:', 'chrome-extension:']);
function normalizeUrl(raw) {
  const u = String(raw == null ? '' : raw).trim();
  if (!u) throw new Error('[INVALID_URL] The url is empty.');
  if (/^[a-z]:[\\/]/i.test(u)) return 'file:///' + u.replace(/\\/g, '/'); // C:\x or C:/x
  const hostPort = /^(localhost|\[[0-9a-f:]+\]|[a-z0-9-]+(\.[a-z0-9-]+)*):\d{1,5}(\/|\?|#|$)/i.test(u);
  const scheme = !hostPort && /^([a-z][a-z0-9+.-]*):/i.exec(u);
  if (scheme) {
    const s = scheme[1].toLowerCase() + ':';
    if (s === 'javascript:') throw new Error('[INVALID_URL] javascript: URLs are not navigations; use execute_script.');
    if (!URL_SCHEMES.has(s)) throw new Error(`[INVALID_URL] Chrome cannot open ${s} URLs: ${u.slice(0, 120)}`);
    if (s === 'http:' || s === 'https:') { try { if (!new URL(u).hostname) throw new Error(); } catch (e) { throw new Error(`[INVALID_URL] Not a valid URL: ${u.slice(0, 120)}`); } }
    return u;
  }
  if (/\s/.test(u)) throw new Error(`[INVALID_URL] Not a URL (give the full address, e.g. https://example.com): ${u.slice(0, 120)}`);
  const host = u.split(/[/?#]/)[0].replace(/:\d+$/, '').toLowerCase();
  const singleLabel = /^[a-z0-9-]+$/i.test(host) && host !== 'localhost';
  // A bare word ("grafana") is too ambiguous; with a port or a path it is an intranet host.
  if (singleLabel && !hostPort && !/[/?#]/.test(u)) throw new Error(`[INVALID_URL] Not a URL (give the full address, e.g. https://example.com or http://${u}/): ${u.slice(0, 120)}`);
  if (!host.includes('.') && !singleLabel && host !== 'localhost' && !host.startsWith('[')) throw new Error(`[INVALID_URL] Not a URL (give the full address, e.g. https://example.com): ${u.slice(0, 120)}`);
  const local = host === 'localhost' || singleLabel || host.endsWith('.localhost') || host.endsWith('.test') || host.endsWith('.local') || host.endsWith('.internal') || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith('[');
  const full = (local ? 'http://' : 'https://') + u;
  try { new URL(full); } catch (e) { throw new Error(`[INVALID_URL] Not a valid URL: ${u.slice(0, 120)}`); }
  return full;
}

// After an open_tab timeout: the calling agent's working tab, if it shows the URL asked for.
async function findOpenedTab(url) {
  let tabs;
  try { tabs = await askExtension('LIST_TABS', {}); } catch (e) { return null; }
  if (!Array.isArray(tabs)) return null;
  const want = (u) => { try { const x = new URL(u); return x.origin + x.pathname.replace(/\/$/, ''); } catch (e) { return String(u || ''); } };
  const target = want(url);
  return tabs.find((t) => t.working && t.mine !== false && (want(t.url) === target || want(t.pendingUrl) === target)) || null;
}

function computeTimeout(action, payload) {
  let timeoutMs = 15000;
  if (action === 'WAIT_FOR_CLICK') timeoutMs = 60000;
  else if (action === 'DOWNLOAD_SOURCES') timeoutMs = 90000;
  else if (action === 'EXPORT_HAR') timeoutMs = 30000;
  else if (payload.timeoutMs) timeoutMs = payload.timeoutMs + 5000;
  else if (action === 'BATCH_FILL_FORM') timeoutMs = 30000;
  else if (action === 'UPLOAD_FILE') timeoutMs = 20000;

  // Long-running input gestures (holds, paths, auto-scroll drags, typing).
  const LONG_INPUT = { MOUSE_ACTION: 30000, TOUCH_ACTION: 30000, PRESS_KEYS: 30000, DROP_FILES: 30000 };
  if (LONG_INPUT[action]) timeoutMs = Math.max(timeoutMs, LONG_INPUT[action] + (payload.timeoutMs || 0));
  // open_tab / navigate wait in the extension for the page to load (12 s by default,
  // 25 s at most). Leave room past that wait, so the extension's own answer (with
  // "still loading" when it gives up) always arrives before this timeout.
  if (action === 'OPEN_TAB' || action === 'NAVIGATE') {
    timeoutMs = Math.max(timeoutMs, Math.min(Number(payload.timeoutMs) || 12000, 25000) + 8000);
  }
  if (action === 'TYPE_TEXT' && payload.keystrokes) {
    const per = (payload.delayMs != null ? Number(payload.delayMs) : 35) + 60;
    timeoutMs = Math.max(timeoutMs, String(payload.text || '').length * per + 8000);
  }
  // A policy confirmation can keep a command waiting for the user (up to 60 s).
  if (action === 'CONFIRM_REQUEST' || confirmActionSet().has(action)) timeoutMs = Math.max(timeoutMs, (Number(payload.timeoutMs) || 0) + 5000, 75000);
  return timeoutMs;
}

let confirmCache = { at: 0, set: new Set() };
function confirmActionSet() {
  if (Date.now() - confirmCache.at > 2000) confirmCache = { at: Date.now(), set: new Set(policy.confirmActions()) };
  return confirmCache.set;
}

function sendViaClientMode(action, payload, timeoutMs) {
  const id = messageIdCounter++;
  const store = callContext.getStore();
  if (store && action !== 'CONFIRM_REQUEST') store.relayed = true;
  if (!clientModeSocket || clientModeSocket.readyState !== WebSocket.OPEN) {
    return Promise.reject(new Error('[BRIDGE_DISCONNECTED] Not connected to the primary bridge; retrying shortly.'));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      clientPending.delete(id);
      reject(new Error(`Timeout waiting for extension to respond to action: ${action}`));
    }, timeoutMs + 2000);
    clientPending.set(id, { resolve, reject, timer });
    try {
      clientModeSocket.send(JSON.stringify({ ...payload, _client: mcpClientInfo(), action, id }));
    } catch (e) {
      clearTimeout(timer);
      clientPending.delete(id);
      reject(new Error(`[BRIDGE_DISCONNECTED] ${e.message}`));
    }
  });
}

// Audit copies: where this bridge knows a value is a secret (it resolved it for
// fill_credential), the args travel with a masked copy (_auditArgs). The primary bridge
// and the extension audit with it, so a secret the agent passes back (say as has_value's
// expected value) never lands raw in their logs. It can only mask: see maskMerge.
function withAuditCopy(payload) {
  const own = {};
  for (const [k, v] of Object.entries(payload)) if (!k.startsWith('_')) own[k] = v;
  const sc = vault.scrubValue(own);
  return sc.count ? { ...payload, _auditArgs: sc.value } : payload;
}
// Takes the masked copy's value only where it replaced a secret; everything else stays
// as recorded, so a client cannot rewrite the audit, only hide secrets in it.
function maskMerge(own, masked) {
  if (!masked || typeof masked !== 'object') return own;
  if (Array.isArray(own)) return own.map((v, i) => (typeof masked[i] === 'string' && masked[i].includes('[SECRET]') ? masked[i] : maskMerge(v, masked[i])));
  if (!own || typeof own !== 'object') return own;
  const out = {};
  for (const [k, v] of Object.entries(own)) {
    const m = masked[k];
    out[k] = typeof m === 'string' && m.includes('[SECRET]') ? m : (v && typeof v === 'object' ? maskMerge(v, m) : v);
  }
  return out;
}

// Right after start (or a hand-over of port 42819) the first call came before the
// extension or the primary bridge was connected and failed with BRIDGE_DISCONNECTED.
// Wait a little for a connection instead.
async function waitForConnection(ms = 4000) {
  const ready = () => (clientModeSocket ? clientModeSocket.readyState === WebSocket.OPEN : [...browserSessions.values()].some((s) => s.ws.readyState === 1));
  for (const end = Date.now() + ms; !ready() && Date.now() < end;) await new Promise((r) => setTimeout(r, 100));
}

async function askExtension(action, payload = {}) {
  payload = withAuditCopy(payload);
  await waitForConnection();
  const ctx = callContext.getStore();
  const ctxBrowser = ctx?.browserId;
  if (payload.browserId === undefined && ctxBrowser !== undefined) payload = { ...payload, browserId: ctxBrowser };
  if (payload._agent === undefined && ctx?.agent) payload = { ...payload, _agent: ctx.agent };
  if (ctx?.confirmedCategories && ctx.confirmedCategories.length) payload = { ...payload, _confirmedCategories: ctx.confirmedCategories };

  if (clientModeSocket) {
    const { action: subAction, ...rest } = payload;
    const wire = subAction !== undefined ? { ...rest, subAction } : rest;
    return sendViaClientMode(action, wire, computeTimeout(action, payload));
  }

  // 1. Resolve target browser socket (explicit browserId or currentBrowserId)
  let targetId = payload.browserId !== undefined ? parseInt(payload.browserId, 10) : currentBrowserId;
  let targetSession = browserSessions.get(targetId);

  // 2. An explicitly requested browser must be alive; otherwise (default target gone)
  //    fall back to the first active session.
  if (!targetSession || targetSession.ws.readyState !== 1) {
    if (payload.browserId !== undefined) {
      throw new Error(`Browser #${targetId} is not connected. Call 'list_browsers' to inspect available sessions.`);
    }
    for (const [id, session] of browserSessions.entries()) {
      if (session.ws.readyState === 1) {
        targetSession = session;
        currentBrowserId = id;
        break;
      }
    }
  }

  const targetSocket = targetSession ? targetSession.ws : activeExtensionSocket;

  if (!targetSocket || targetSocket.readyState !== 1) {
    throw new Error("No Chrome browser is currently connected to the bridge. Ensure the extension is installed and loaded in your active browser.");
  }

  const id = messageIdCounter++;

  return new Promise((resolve, reject) => {
    const timeoutMs = computeTimeout(action, payload);

    const timeout = setTimeout(() => {
      pendingRequests.delete(id);
      reject(new Error(`Timeout waiting for extension to respond to action: ${action}`));
    }, timeoutMs);

    pendingRequests.set(id, {
      ctx: callContext.getStore() || null,
      socket: targetSocket,
      resolve: (result) => { clearTimeout(timeout); resolve(result); },
      reject: (err) => { clearTimeout(timeout); reject(err); }
    });

    // The wire format uses `action` for the command name, so a tool's own `action`
    // argument (mouse_action's click/drag, trace_action_network's click/type) would
    // be silently overwritten. Ship it as `subAction` instead.
    const { action: subAction, ...rest } = payload;
    const wire = subAction !== undefined ? { ...rest, subAction } : rest;
    targetSocket.send(JSON.stringify({ ...wire, action, id }));
  });
}

// Shared help text for selector / modifier parameters of the input tools.
const SEL_DOC = 'CSS or text=… (see click_element).';
const SEL_DOC_FULL = 'Selector: CSS, or text=Save / text*=Sav (visible text, aria-label, title, placeholder), iframe#id >>> inner (same-origin iframes, chainable), open shadow roots are searched automatically, and append " >> nth=N" for the Nth match.';
const MOD_PROPS = {
  shiftKey: { type: 'boolean', description: 'Hold Shift' },
  ctrlKey: { type: 'boolean', description: 'Hold Ctrl' },
  altKey: { type: 'boolean', description: 'Hold Alt/Option' },
  metaKey: { type: 'boolean', description: 'Hold Meta/Cmd' }
};
const TRUSTED_PROP = { type: 'boolean', description: 'Real input (default true); false = synthetic events.' };
// No description: the server instructions say a missing tabId means your working tab.
const TAB_PROP = { type: 'number' };
const FOCUS_PROP = { type: 'boolean', description: 'Bring a hidden tab to front (not under Do not disturb).' };
const DROP_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf', '.txt': 'text/plain', '.csv': 'text/csv', '.json': 'application/json', '.md': 'text/markdown', '.html': 'text/html',
  '.zip': 'application/zip', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
  '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
};

const server = new Server(
  {
    name: 'devpilot-bridge',
    version: PKG_VERSION,
  },
  {
    capabilities: {
      tools: {},
    },
    // Said once here instead of on every tool's parameters.
    instructions: [
      'XtraDevPilot drives the user\'s Chrome.',
      'Start with open_tab: the tab becomes your working tab, and commands without tabId act on it. A tabId from list_tabs targets another tab.',
      'With Do not disturb on (the default) you cannot act in the tab the user is using unless you pass its tabId.',
      'Read pages cheaply with get_ax_tree or get_clean_dom_snapshot (rootSelector for one part); get_dom_snapshot is large.',
      'Selectors: CSS, or text=Label / text*=part; iframe#id >>> inner for same-origin iframes; append " >> nth=N" for the Nth match; open shadow roots are searched.',
      'Close the tabs you opened when you are done. Errors carry a code and a hint.',
      // Only with a multi-agent license, when agentId is listed (with no text of its own).
      ...(multiAgentEnabled() ? ['Parallel agents sharing this server: each passes its own agentId on every call, to get its own working tab and tab leases.'] : [])
    ].join(' '),
  }
);

// Every tool accepts an optional agentId. Parallel subagents that share one MCP
// connection pass different agentIds to get separate working tabs and tab leases.
// It is only listed when the license enables multi-agent mode: without it the id is
// ignored, and listing it on every tool cost each session ~1,800 tokens.
// Explained once in the server instructions.
const AGENT_PROP = { type: 'string' };

function withAgentId(tools) {
  if (!multiAgentEnabled()) return tools;
  return tools.map((t) => {
    const schema = t.inputSchema || { type: 'object', properties: {} };
    return { ...t, inputSchema: { ...schema, properties: { ...(schema.properties || {}), agentId: AGENT_PROP } } };
  });
}

function toolDefinitions() {
  return withAgentId([
      {
        name: 'list_browsers',
        description: 'Lists connected browsers (profiles) with their ids and active tab.',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'switch_browser',
        description: 'Make later commands target this browser (id from list_browsers).',
        inputSchema: {
          type: 'object',
          properties: {
            browserId: { type: 'number', description: 'Browser id' }
          },
          required: ['browserId']
        },
      },
      {
        name: 'open_tab',
        description: 'Opens a tab at the URL. It becomes your working tab (later commands without tabId use it) and is leased to you so other agents cannot drive it. background:true opens it without focus; newWindow:true gives you your own window.',
        inputSchema: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'URL to open' },
            background: { type: 'boolean', description: 'Do not focus the tab (default false)' },
            waitUntil: { type: 'string', enum: ['load', 'none'], description: 'load (default): answer once the page has loaded (max 12 s); none: answer immediately.' },
            emulateVisible: { type: 'boolean', description: 'Make a background tab report itself visible, for sites that only render when visible. Default false (can break interactive apps).' },
            newWindow: { type: 'boolean', description: 'Open in a new window: needed for real input in parallel, since Chrome only delivers it to a visible tab.' }
          },
          required: ['url']
        },
      },
      {
        name: 'close_tab',
        description: 'Close tabs when you are done with them: close every tab you opened before you finish. Never closes a tab leased to another agent or (with Do not disturb) the tab the user is looking at, unless force:true.',
        inputSchema: {
          type: 'object',
          properties: {
            tabId: { type: 'number', description: 'Tab to close' },
            tabIds: { type: 'array', items: { type: 'number' }, description: 'Several tabs to close at once' },
            force: { type: 'boolean', description: 'Close it even if another agent holds it or the user is looking at it. Only when the user asked.' }
          }
        },
      },
      {
        name: 'navigate',
        description: 'Navigates your working tab (or tabId, which then becomes your working tab) to the URL. Never the tab the user is on unless you pass it.',
        inputSchema: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'URL' },
            waitUntil: { type: 'string', enum: ['load', 'none'], description: 'load (default): answer once the page has loaded (max 12 s); none: answer immediately.' },
            tabId: { type: 'number', description: 'Default: your working tab.' }
          },
          required: ['url']
        },
      },
      {
        name: 'list_tabs',
        description: 'Lists open tabs: id, title, url; flags (active, working = your default tab, leasedBy/mine) appear only when true.',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'get_tab_info',
        description: 'Title, URL, size and status of your working tab (or tabId).',
        inputSchema: {
          type: 'object',
          properties: {
            tabId: TAB_PROP
          }
        },
      },
      {
        name: 'get_dom_snapshot',
        description: 'Full raw HTML of the page. Large: prefer get_clean_dom_snapshot or get_ax_tree.',
        inputSchema: {
          type: 'object',
          properties: {
            tabId: TAB_PROP
          }
        },
      },
      {
        name: 'get_clean_dom_snapshot',
        description: 'Compact HTML without classes, styles, scripts and SVGs. Use rootSelector to read one part of the page.',
        inputSchema: {
          type: 'object',
          properties: {
            rootSelector: { type: 'string', description: 'CSS selector of the part to return, e.g. "form" or "main"' },
            tabId: TAB_PROP
          }
        },
      },
      {
        name: 'get_ax_tree',
        description: 'Compact accessibility tree (roles, names, values) of the page: the cheapest way to see what is on it.',
        inputSchema: {
          type: 'object',
          properties: {
            tabId: TAB_PROP
          }
        },
      },
      {
        name: 'batch_execute',
        description: 'Runs a list of steps in one round trip, in order. Step actions: click, type (text), select (value or option text), check, uncheck, scroll, wait (selector or ms). Each step waits for its element and the result lists every step with ok/error. Pass stopOnError:true to stop at the first failure.',
        inputSchema: {
          type: 'object',
          properties: {
            actions: {
              type: 'array',
              items: { type: 'object' },
              description: 'Steps, e.g. [{ action: "type", selector: "#q", text: "hello" }, { action: "click", selector: "text=Search" }]'
            },
            stopOnError: { type: 'boolean', description: 'Stop at the first failing step (default false)' },
            tabId: TAB_PROP
          },
          required: ['actions']
        },
      },
      {
        name: 'upload_file',
        description: 'Puts a local file into a file input (use drop_files for drop zones without one).',
        inputSchema: {
          type: 'object',
          properties: {
            filePath: { type: 'string', description: 'Path to the file' },
            selector: { type: 'string', description: 'CSS selector of the file input (defaults to "input[type=\'file\']")' },
            tabId: TAB_PROP
          },
          required: ['filePath']
        },
      },
      {
        name: 'batch_fill_form',
        description: 'Fills several form fields in one call: text inputs (React-safe), selects, checkboxes and radios.',
        inputSchema: {
          type: 'object',
          properties: {
            actions: {
              type: 'array',
              description: 'Array of actions to execute sequentially on the form',
              items: {
                type: 'object',
                properties: {
                  selector: { type: 'string', description: 'CSS selector or element ID (e.g. "cntryFields.legalFirstName")' },
                  value: { type: 'string', description: 'Text to type or select option value/text' },
                  action: { type: 'string', enum: ['type', 'select', 'click', 'check', 'uncheck'], description: 'Action to perform (default: type)' },
                  waitMs: { type: 'number', description: 'Optional delay in milliseconds before this field action' }
                },
                required: ['selector']
              }
            },
            tabId: TAB_PROP
          },
          required: ['actions']
        },
      },
      {
        name: 'wait_for_element',
        description: 'Waits until an element is visible, attached or detached.',
        inputSchema: {
          type: 'object',
          properties: {
            selector: { type: 'string', description: 'CSS selector of the element' },
            timeoutMs: { type: 'number', description: 'Maximum time to wait in ms (default: 5000)' },
            state: { type: 'string', enum: ['visible', 'attached', 'detached'], description: 'State to wait for (default: visible)' },
            tabId: TAB_PROP
          },
          required: ['selector']
        },
      },
      {
        name: 'smart_select_combobox',
        description: 'Picks an option in a custom searchable dropdown (ARIA combobox, Workday, Greenhouse).',
        inputSchema: {
          type: 'object',
          properties: {
            triggerSelector: { type: 'string', description: 'CSS selector for the combobox trigger button/container' },
            optionText: { type: 'string', description: 'Text of the dropdown option to select (case-insensitive)' },
            searchQuery: { type: 'string', description: 'Optional search text to type into the combobox search input' },
            tabId: TAB_PROP
          },
          required: ['triggerSelector', 'optionText']
        },
      },
      {
        name: 'extract_job_details',
        description: 'Job posting details (title, company, location, requisition id, ATS, summary, apply URL) from a job page.',
        inputSchema: {
          type: 'object',
          properties: {
            tabId: TAB_PROP
          }
        },
      },
      {
        name: 'click_element',
        description: 'Clicks an element with real input (works on canvas apps). Waits up to timeoutMs and scrolls it into view; falls back to a synthetic click if it is covered. ' + SEL_DOC_FULL,
        inputSchema: {
          type: 'object',
          properties: {
            selector: { type: 'string', description: 'Element selector. ' + SEL_DOC },
            button: { type: 'string', enum: ['left', 'middle', 'right'], description: 'Mouse button (default left)' },
            clicks: { type: 'number', description: '1 = click, 2 = double click, 3 = triple click (default 1)' },
            ...MOD_PROPS,
            timeoutMs: { type: 'number', description: 'Optional wait timeout in ms (default: 3000)' },
            trusted: TRUSTED_PROP,
            focusTab: FOCUS_PROP,
            tabId: TAB_PROP
          },
          required: ['selector']
        },
      },
      {
        name: 'click_text',
        description: 'Clicks the element showing this text (or aria-label / title / placeholder), e.g. "Sign in". Exact matches and buttons/links win. Same input as click_element.',
        inputSchema: {
          type: 'object',
          properties: {
            text: { type: 'string', description: 'Visible text to find (case and whitespace insensitive)' },
            contains: { type: 'boolean', description: 'Rank purely by "contains" instead of preferring exact matches (default false)' },
            nth: { type: 'number', description: 'Pick the Nth match, 0-based (default 0)' },
            within: { type: 'string', description: 'Optional iframe chain to search inside, e.g. "iframe#editor" (same-origin)' },
            button: { type: 'string', enum: ['left', 'middle', 'right'], description: 'Mouse button (default left)' },
            clicks: { type: 'number', description: '1 = click, 2 = double click, 3 = triple click (default 1)' },
            ...MOD_PROPS,
            timeoutMs: { type: 'number', description: 'Optional wait timeout in ms (default: 3000)' },
            trusted: TRUSTED_PROP,
            focusTab: FOCUS_PROP,
            tabId: TAB_PROP
          },
          required: ['text']
        },
      },
      {
        name: 'type_text',
        description: 'Types into an input, textarea or contenteditable. Default sets the value (React-safe, replaces it). trusted:true uses real text input; keystrokes:true types key by key, for code editors, Google Docs and autocomplete. append:true keeps existing text.',
        inputSchema: {
          type: 'object',
          properties: {
            selector: { type: 'string', description: 'Field selector (defaults to the focused element). ' + SEL_DOC },
            text: { type: 'string' },
            trusted: { type: 'boolean', description: 'Type via real browser text input instead of value setters (default false for this tool).' },
            keystrokes: { type: 'boolean', description: 'Type character by character with real key events (implies trusted).' },
            delayMs: { type: 'number', description: 'With keystrokes: average delay between keys in ms (default 35, jittered).' },
            append: { type: 'boolean', description: 'With trusted/keystrokes: keep existing text and type at the caret instead of replacing it.' },
            focusTab: FOCUS_PROP,
            timeoutMs: { type: 'number', description: 'Optional wait timeout in ms (default: 3000)' },
            tabId: TAB_PROP
          },
          required: ['text']
        },
      },
      {
        name: 'press_key',
        description: 'Presses a key or chord with real input: "Enter", "a", "Ctrl+Shift+P", "Shift+Tab", named keys (Escape, Backspace, Arrow*, Home, PageUp, F1-F12…).',
        inputSchema: {
          type: 'object',
          properties: {
            key: { type: 'string', description: 'Key or chord, e.g. "Enter", "a", "Ctrl+Shift+P"' },
            selector: { type: 'string', description: 'Optional element to focus first (defaults to the focused element). ' + SEL_DOC },
            ...MOD_PROPS,
            trusted: TRUSTED_PROP,
            focusTab: FOCUS_PROP,
            tabId: TAB_PROP
          },
          required: ['key']
        },
      },
      {
        name: 'press_keys',
        description: 'Presses keys or chords in order, e.g. ["Ctrl+A", "Delete"]. All are checked before any is pressed.',
        inputSchema: {
          type: 'object',
          properties: {
            keys: { type: 'array', items: { type: 'string' }, description: 'Keys or chords, pressed in order' },
            selector: { type: 'string', description: 'Optional element to focus first. ' + SEL_DOC },
            delayMs: { type: 'number', description: 'Pause between keys in ms (default 60)' },
            focusTab: FOCUS_PROP,
            tabId: TAB_PROP
          },
          required: ['keys']
        },
      },
      {
        name: 'mouse_action',
        description: 'Real mouse input at viewport x/y or on a selector: click, dblclick, tripleclick, move, hover (dwell), longpress, drag (canvas and HTML5 drag-and-drop; dropSelector auto-scrolls to an off-screen target), path (freehand stroke through points) and scroll (wheel).',
        inputSchema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['click', 'dblclick', 'tripleclick', 'move', 'hover', 'longpress', 'drag', 'path', 'scroll'], description: 'Action' },
            x: { type: 'number', description: 'Viewport x' },
            y: { type: 'number', description: 'Viewport y' },
            endX: { type: 'number', description: 'End X coordinate for drag' },
            endY: { type: 'number', description: 'End Y coordinate for drag' },
            selector: { type: 'string', description: 'Element instead of x/y: ' + SEL_DOC },
            dropSelector: { type: 'string', description: 'Drag target element' },
            points: { type: 'array', items: { type: 'array', items: { type: 'number' } }, description: 'For path: [[x, y], ...] viewport points, at least 2' },
            smooth: { type: 'boolean', description: 'For path: draw a smooth curve through the points (default true when 3+ points)' },
            hold: { type: 'boolean', description: 'For path: hold the button down while moving (default true); false just traces the path' },
            holdMs: { type: 'number', description: 'For longpress: how long to hold in ms (default 800)' },
            dwellMs: { type: 'number', description: 'For hover: how long to stay in ms (default 600)' },
            autoScroll: { type: 'boolean', description: 'For drag with dropSelector: auto-scroll to an off-screen target (default true)' },
            steps: { type: 'number', description: 'Interpolation steps: per drag (default 20) or per path segment (default 8)' },
            stepDelayMs: { type: 'number', description: 'Delay between steps in ms (default 16 for drag, 12 for path)' },
            button: { type: 'string', enum: ['left', 'middle', 'right'], description: 'Mouse button (default: left)' },
            deltaX: { type: 'number', description: 'Horizontal scroll delta for scroll action' },
            deltaY: { type: 'number', description: 'Vertical scroll delta for scroll action' },
            ...MOD_PROPS,
            trusted: TRUSTED_PROP,
            focusTab: FOCUS_PROP,
            tabId: TAB_PROP
          },
          required: ['action']
        },
      },
      {
        name: 'touch_action',
        description: 'Real touch gestures: tap, doubletap, longpress, swipe (x,y to endX,endY), pinch (around x,y; scale > 1 zooms in).',
        inputSchema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['tap', 'doubletap', 'longpress', 'swipe', 'pinch'], description: 'Gesture' },
            x: { type: 'number', description: 'X (viewport px); for pinch the centre' },
            y: { type: 'number', description: 'Y (viewport px); for pinch the centre' },
            selector: { type: 'string', description: 'Target element instead of x/y. ' + SEL_DOC },
            endX: { type: 'number', description: 'Swipe end X' },
            endY: { type: 'number', description: 'Swipe end Y' },
            scale: { type: 'number', description: 'Pinch scale factor (default 2)' },
            distance: { type: 'number', description: 'Pinch starting finger distance in px (default 120)' },
            holdMs: { type: 'number', description: 'Longpress duration in ms (default 800)' },
            steps: { type: 'number', description: 'Move steps for swipe/pinch (default 12)' },
            stepDelayMs: { type: 'number', description: 'Delay between steps in ms (default 16)' },
            focusTab: FOCUS_PROP,
            tabId: TAB_PROP
          },
          required: ['action']
        },
      },
      {
        name: 'drop_files',
        description: 'Drops files from disk onto a drop zone that has no file input (react-dropzone, Drive-style). result.accepted says if the page took them.',
        inputSchema: {
          type: 'object',
          properties: {
            filePaths: { type: 'array', items: { type: 'string' }, description: 'Absolute (or cwd-relative) file paths, 25 MB total max' },
            selector: { type: 'string', description: 'Drop zone element. ' + SEL_DOC },
            x: { type: 'number', description: 'Drop point X instead of a selector' },
            y: { type: 'number', description: 'Drop point Y instead of a selector' },
            timeoutMs: { type: 'number', description: 'Optional wait for the drop zone in ms (default 3000)' },
            tabId: TAB_PROP
          },
          required: ['filePaths']
        },
      },
      {
        name: 'handle_dialogs',
        description: 'How alert/confirm/prompt dialogs on a tab are answered from now on. Agent tabs dismiss them by default; every dialog and popup is reported in pageEvents of the next result.',
        inputSchema: {
          type: 'object',
          properties: {
            accept: { type: 'boolean', description: 'true accepts (confirm returns true, prompt returns promptText), false dismisses' },
            promptText: { type: 'string', description: 'Answer for prompt() when accepting' },
            tabId: TAB_PROP
          },
          required: ['accept']
        }
      },
      {
        name: 'highlight_element',
        description: 'Highlights an element and scrolls to it.',
        inputSchema: { 
          type: 'object', 
          properties: {
            selector: { type: 'string', description: 'CSS selector of the element to highlight' },
            tabId: TAB_PROP
          },
          required: ['selector']
        },
      },
      {
        name: 'wait_for_user_click',
        description: 'Waits for the user to click an element, then returns its HTML, classes and computed styles.',
        inputSchema: { type: 'object', properties: { tabId: TAB_PROP } },
      },
      {
        name: 'capture_screenshot',
        description: 'Screenshot of your working tab (or tabId), also in the background; returns the image path.',
        inputSchema: {
          type: 'object',
          properties: {
            tabId: TAB_PROP,
            fullPage: { type: 'boolean', description: 'Capture the full page beyond the viewport (default false).' },
            outputPath: { type: 'string', description: 'Optional absolute file path to save screenshot (default: .devpilot-screenshot.png in CWD)' }
          }
        },
      },
      {
        name: 'mock_network_response',
        description: 'Answers fetch requests whose URL contains urlPattern with a fake JSON response.',
        inputSchema: { 
          type: 'object', 
          properties: {
            tabId: TAB_PROP, 
            urlPattern: { type: 'string', description: 'String to match against the fetch URL (e.g. "/api/users")' },
            responseBody: { type: 'string', description: 'JSON string of the fake response body' },
            status: { type: 'number', description: 'HTTP status code (default: 200)' }
          },
          required: ['urlPattern', 'responseBody']
        },
      },
      {
        name: 'clear_network_mocks',
        description: 'Clears all active network mocks.',
        inputSchema: { type: 'object', properties: { tabId: TAB_PROP } },
      },
      {
        name: 'inject_css',
        description: 'Adds CSS to the page without reloading.',
        inputSchema: { 
          type: 'object', 
          properties: {
            tabId: TAB_PROP, cssString: { type: 'string', description: 'Raw CSS to inject (e.g. "body { background: red; }")' } },
          required: ['cssString']
        },
      },
      {
        name: 'toggle_layout_debug_mode',
        description: 'Toggles red outlines on all elements to show layout boundaries.',
        inputSchema: { type: 'object', properties: { tabId: TAB_PROP } },
      },
      {
        name: 'get_web_vitals',
        description: 'Core Web Vitals (LCP, CLS, FCP) of the page.',
        inputSchema: { type: 'object', properties: { tabId: TAB_PROP } },
      },
      {
        name: 'run_security_audit',
        description: 'Basic security checks: plain HTTP, insecure forms, tokens in storage.',
        inputSchema: { type: 'object', properties: { tabId: TAB_PROP } },
      },
      {
        name: 'run_accessibility_audit',
        description: 'Accessibility checks: missing alt text and labels, heading order.',
        inputSchema: { type: 'object', properties: { tabId: TAB_PROP } },
      },
      {
        name: 'set_viewport_size',
        description: "Resizes the window of a tab (default: your working tab) to test responsive breakpoints (e.g. mobile, tablet, desktop). With Do not disturb on (default), only windows opened by agents (open_tab newWindow:true) can be resized, never the user's window.",
        inputSchema: { 
          type: 'object', 
          properties: { 
            width: { type: 'number', description: 'Window width in pixels (e.g. 375 for mobile, 1024 for desktop)' },
            height: { type: 'number', description: 'Window height in pixels (e.g. 812)' },
            tabId: { type: 'number', description: 'Optional tab whose window to resize (default: your working tab)' }
          },
          required: ['width', 'height']
        },
      },
      {
        name: 'get_network_logs',
        description: 'Get recent network requests of the working tab (or tabId): API calls (fetch/XHR), page and frame loads, and every failed request of any type (HTTP 4xx/5xx or network error, e.g. a missing image or script). Use it to debug failed API calls and 404s; export_har has every request with headers.',
        inputSchema: { type: 'object', properties: { tabId: TAB_PROP } },
      },
      {
        name: 'get_console_logs',
        description: 'Recent console messages and JavaScript errors of the page.',
        inputSchema: { type: 'object', properties: { tabId: TAB_PROP } },
      },
      {
        name: 'get_storage',
        description: 'localStorage and sessionStorage of the page.',
        inputSchema: { type: 'object', properties: { tabId: TAB_PROP } },
      },
      {
        name: 'execute_script',
        description: 'Runs JavaScript in the page and returns the result (await works). Return only what you need.',
        inputSchema: {
          type: 'object',
          properties: {
            script: { type: 'string', description: 'Expression or statements, e.g. "document.title"' },
            tabId: TAB_PROP
          },
          required: ['script']
        },
      },
      {
        name: 'scroll_page',
        description: 'Scrolls the page or a container, by direction and pixels or to an element.',
        inputSchema: {
          type: 'object',
          properties: {
            direction: { type: 'string', enum: ['down', 'up', 'top', 'bottom'], description: 'Direction to scroll (default: down)' },
            amount: { type: 'number', description: 'Pixel distance to scroll (default: 500)' },
            scrollToSelector: { type: 'string', description: 'Optional selector to scroll into view' },
            containerSelector: { type: 'string', description: 'Optional selector of a scrollable inner container (defaults to window)' },
            smooth: { type: 'boolean', description: 'Whether to use smooth scrolling (default: true)' },
            tabId: TAB_PROP
          }
        },
      },
      {
        name: 'extract_structured_data',
        description: 'Tables, lists or card grids as JSON. On the whole page in auto mode it also returns schema.org JSON-LD (type "jsonld" returns only that).',
        inputSchema: {
          type: 'object',
          properties: {
            targetSelector: { type: 'string', description: 'CSS selector of the table, list, or container element' },
            type: { type: 'string', enum: ['auto', 'table', 'cards', 'list', 'jsonld'], description: 'Data structure type (default: auto)' },
            itemSelector: { type: 'string', description: 'Optional CSS selector for items within a card grid (e.g. ".product-card")' },
            tabId: TAB_PROP
          }
        },
      },
      {
        name: 'manage_storage_and_cookies',
        description: 'Gets, sets or clears cookies, localStorage and sessionStorage.',
        inputSchema: {
          type: 'object',
          properties: {
            type: { type: 'string', enum: ['cookie', 'local_storage', 'session_storage'], description: 'Target storage type' },
            operation: { type: 'string', enum: ['get', 'get_all', 'set', 'remove', 'clear'], description: 'Operation to perform' },
            name: { type: 'string', description: 'Cookie name or storage key' },
            value: { type: 'string', description: 'Value to set' },
            url: { type: 'string', description: 'URL for cookie operations' },
            domain: { type: 'string', description: 'Domain for cookie operations' },
            tabId: TAB_PROP
          },
          required: ['type', 'operation']
        },
      },
      {
        name: 'assert_element_state',
        description: 'Checks an element condition and reports pass/fail.',
        inputSchema: {
          type: 'object',
          properties: {
            selector: { type: 'string', description: 'CSS selector of the element to assert' },
            condition: { type: 'string', enum: ['is_visible', 'is_hidden', 'is_enabled', 'is_disabled', 'contains_text', 'has_value', 'has_attribute'], description: 'Assertion condition' },
            expected: { type: 'string', description: 'Expected text, value, or attribute name (required for contains_text, has_value, has_attribute)' },
            tabId: TAB_PROP
          },
          required: ['selector', 'condition']
        },
      },
      {
        name: 'record_user_flow',
        description: 'Records the user\'s clicks, typing and navigation as a Playwright test.',
        inputSchema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['start', 'stop', 'status'], description: 'Recording lifecycle action' },
            tabId: TAB_PROP
          },
          required: ['action']
        },
      },
      {
        name: 'reload_extension',
        description: 'Reloads the XtraDevPilot extension.',
        inputSchema: { type: 'object', properties: {} }
      },
      {
        name: 'download_page_html',
        description: 'Saves the page HTML (or one element\'s) to a file.',
        inputSchema: {
          type: 'object',
          properties: {
            outputPath: { type: 'string', description: 'Target file path to save the HTML (defaults to "./downloaded-page.html")' },
            selector: { type: 'string', description: 'Optional CSS selector to isolate and download only a specific feature/component subtree' },
            clean: { type: 'boolean', description: 'Optional boolean to strip noisy SVG paths, empty scripts, and comments for cleaner markup (defaults to false)' },
            tabId: TAB_PROP
          }
        }
      },
      {
        name: 'export_har',
        description: 'Saves the captured network requests as a HAR 1.2 file.',
        inputSchema: {
          type: 'object',
          properties: {
            outputPath: { type: 'string', description: 'Target file path to save the .har file (defaults to "./network-traffic.har")' },
            clearAfterExport: { type: 'boolean', description: 'Whether to clear the captured network logs after exporting (defaults to false)' },
            redact: { type: 'string', enum: ['mask', 'off'], description: 'Auth headers and cookies are masked in the file by default ("mask"). "off" writes them raw.' },
            tabId: TAB_PROP
          }
        }
      },
      {
        name: 'download_sources',
        description: 'Downloads the page\'s scripts, styles, source maps, images and fonts to a folder.',
        inputSchema: {
          type: 'object',
          properties: {
            outputDir: { type: 'string', description: 'Target directory path to save the downloaded source files (defaults to "./downloaded-sources")' },
            types: {
              type: 'array',
              items: { type: 'string', enum: ['scripts', 'styles', 'sourcemaps', 'images', 'fonts'] },
              description: 'Asset types to download (defaults to all: ["scripts", "styles", "sourcemaps", "images", "fonts"])'
            },
            selector: { type: 'string', description: 'Optional CSS selector to isolate source files referenced within a specific feature/component' },
            includeSourceMaps: { type: 'boolean', description: 'Whether to detect and download .map source map files (defaults to true)' },
            tabId: TAB_PROP
          }
        }
      },
      {
        name: 'reconstruct_source_tree',
        description: 'Rebuilds original source files from downloaded source maps.',
        inputSchema: {
          type: 'object',
          properties: {
            inputDir: { type: 'string', description: 'Input directory containing downloaded sources and sourcemaps (defaults to "./downloaded-sources")' },
            outputDir: { type: 'string', description: 'Output directory for reconstructed source code (defaults to "./reconstructed-codebase")' }
          }
        }
      },
      {
        name: 'trace_action_network',
        description: 'Clicks or types on an element and returns the network requests it caused.',
        inputSchema: {
          type: 'object',
          properties: {
            selector: { type: 'string', description: 'CSS selector of the element to interact with' },
            action: { type: 'string', enum: ['click', 'type'], description: 'Action type to perform (defaults to "click")' },
            text: { type: 'string', description: 'Text to type if action is "type"' },
            waitDurationMs: { type: 'number', description: 'Observation window in milliseconds after the action (default: 1500)' },
            tabId: TAB_PROP
          },
          required: ['selector']
        }
      },
      {
        name: 'extract_api_endpoints',
        description: 'Finds API routes in downloaded sources or a HAR file and writes an OpenAPI 3.0 draft.',
        inputSchema: {
          type: 'object',
          properties: {
            inputPath: { type: 'string', description: 'Path to directory or HAR file to scan (defaults to "./downloaded-sources")' },
            outputPath: { type: 'string', description: 'Optional file path to save the generated OpenAPI 3.0 JSON specification' }
          }
        }
      },
      {
        name: 'export_rea_evidence',
        description: 'Saves the page state (DOM, requests, cookies, storage, endpoints; secrets masked) as an REA evidence bundle.',
        inputSchema: {
          type: 'object',
          properties: {
            outputPath: { type: 'string', description: 'File path to save the REA Evidence bundle JSON (defaults to "./xtradevpilot-rea-evidence.json"). Cookie, storage and auth-header values are masked.' },
            tabId: TAB_PROP
          }
        }
      },
      {
        name: 'resume_automation',
        description: 'Resume automation after the user pressed Stop (extension badge or popup). Every other tool fails with AUTOMATION_STOPPED while stopped. Only call this when the user has asked you to continue; policy may reserve resuming for the user.',
        inputSchema: { type: 'object', properties: { browserId: { type: 'number', description: 'Optional browser to resume (default: current)' } } }
      },
      {
        name: 'claim_tab',
        description: '[Team/Enterprise] Lease a tab to the calling agent and make it that agent\'s working tab. Tabs an agent opens with open_tab are leased to it automatically; while leased, other agents can still read the tab but their clicks, typing, navigation and scripts fail with TAB_LEASED. Use force:true only when the user asked you to take over a tab another agent holds.',
        inputSchema: {
          type: 'object',
          properties: {
            tabId: { type: 'number', description: 'Tab to claim (from list_tabs)' },
            force: { type: 'boolean', description: 'Take the tab even if another agent holds it (default false)' }
          },
          required: ['tabId']
        }
      },
      {
        name: 'release_tab',
        description: '[Team/Enterprise] Release the calling agent\'s lease on a tab (default: its working tab) so other agents may drive it. Leases also lapse after 10 idle minutes and when the tab closes.',
        inputSchema: {
          type: 'object',
          properties: {
            tabId: { type: 'number', description: 'Tab to release (default: your working tab)' },
            force: { type: 'boolean', description: 'Release a lease held by another agent (default false)' }
          }
        }
      },
      {
        name: 'fill_credential',
        description: 'Fill a login field with a secret from the company vault (1Password op://, Bitwarden bw://, Azure Key Vault akv://, env://) without ever seeing it. Only on sites the admin policy allows for that secret. The field reads back as dots afterwards.',
        inputSchema: {
          type: 'object',
          properties: {
            selector: { type: 'string', description: 'The input or textarea to fill' },
            ref: { type: 'string', description: 'Secret reference, e.g. op://Engineering/staging-admin/password' },
            submit: { type: 'boolean', description: 'Submit the form afterwards (default false)' },
            tabId: TAB_PROP
          },
          required: ['selector', 'ref']
        }
      },
      {
        name: 'get_policy',
        description: 'Show the admin policy in force: each layer (machine, user, the browser\'s managed policy) and the effective rules. Call it after a POLICY_DENIED error.',
        inputSchema: { type: 'object', properties: {} }
      },
      {
        name: 'get_bridge_status',
        description: 'Bridge health: server and extension versions, connected browsers, whether automation is stopped, edition, policy hash and audit status.',
        inputSchema: { type: 'object', properties: {} }
      },
      {
        name: 'license_status',
        description: 'Show the XtraDevPilot edition and license (community, team or enterprise), its features and expiry. Licenses are verified offline.',
        inputSchema: { type: 'object', properties: {} }
      },
      {
        name: 'list_tab_leases',
        description: '[Team/Enterprise] Show which agent holds which tab and each agent\'s working tab, so parallel agents can coordinate. Includes your own agent key.',
        inputSchema: { type: 'object', properties: {} }
      }
  ]);
}

let toolDefCache = null;
const toolSchema = (name) => { if (!toolDefCache) toolDefCache = new Map(toolDefinitions().map((t) => [t.name, t.inputSchema || {}])); return toolDefCache.get(name); };

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: toolDefinitions() }));

// Maps a raw error message to a stable, machine-readable code + a fix hint so the
// calling agent can recover instead of parsing a stack trace.
const CODE_HINTS = {
  POLICY_DENIED: 'Blocked by policy rule shown in the message; call get_policy to see the rules (for files: the bridge folder, ~/.ssh and the machine policy folder are always protected).',
  POLICY_INVALID: 'A policy file is invalid, so automation is blocked until it is fixed; run `xtradevpilot policy validate <file>`.',
  CONFIRMATION_BUSY: 'Another confirmation is open; retry in a few seconds.',
  PII_BLOCKED: 'The policy blocks results that contain personal data (pii.mode block). Read less (a selector, get_ax_tree) or ask your admin.',
  CREDENTIAL_DENIED: 'No policy rule lets this credential be used on this site; ask your admin (credentials.allow), or check the ref.',
  CREDENTIAL_UNAVAILABLE: 'The vault CLI is missing, locked or failed; run `xtradevpilot vault test <ref>` on this machine.',
  POLICY_UNAVAILABLE: 'The policy could not be read or applied (see the message); ask your admin, reload the extension, or use the same policy file for every bridge.',
  CONFIRMATION_DENIED: 'The user declined or did not answer within 60 s.',
  AUTOMATION_STOPPED: 'The user pressed Stop; ask them to resume (or call resume_automation if allowed).',
  OUTDATED_EXTENSION: 'Reload or update the Chrome extension to match the server version.',
  UNKNOWN_ACTION: 'This extension version does not support the command; reload the extension.',
  CSP_BLOCKED: 'The page blocks eval. Read it with get_clean_dom_snapshot / extract_structured_data, or close DevTools / other debugging extensions on this tab and retry.',
  LICENSE_REQUIRED: 'This is a Team or Enterprise feature. Run `xtradevpilot license status`, or ask your admin for a license file.',
  EXTENSION_CONFLICT: 'Another extension has a frame in this page, so Chrome blocks debugger features (screenshots). Set its site access to On click.',
  TAB_LEASED: 'Another agent is driving that tab. Open your own with open_tab (pass your agentId), or check list_tab_leases.',
  UNAUTHORIZED: 'Missing or wrong pairing token (~/.xtradevpilot/bridge-token or XTRADEVPILOT_TOKEN).',
  BRIDGE_DISCONNECTED: 'Open a page in Chrome with the extension loaded, then retry. Check list_browsers.',
  INVALID_ARGS: 'Fix the arguments as the message says (see the tool schema); retrying unchanged will fail again.',
  INVALID_URL: 'Pass a full URL such as https://example.com or http://localhost:3000.',
  INVALID_SELECTOR: 'The selector is not valid CSS. Fix it, or use text=Label / text*=part.',
  NO_WORKING_TAB: 'Call open_tab (with your agentId) to get your own tab, or pass the tabId of a tab you opened.',
  ELEMENT_NOT_FOUND: 'No element matches. Check it with get_clean_dom_snapshot, or wait_for_element first if the page is still loading.',
  NAVIGATION_FAILED: 'The page did not load (see the network error). Check the URL or the server.'
};

function classifyError(message) {
  const m = String(message || '');
  // An unknown command from an outdated extension or bridge: name the versions.
  // (The bracketed [UNKNOWN_ACTION] errors are policy refusals and keep their own hint.)
  if (/^Unknown action/i.test(m)) {
    const vw = versionWarnings();
    if (vw.length) return { code: 'OUTDATED_EXTENSION', hint: vw.join(' ') };
  }
  // Errors that already carry a code ("[CODE] message") keep it.
  const pre = /^\[([A-Z_]+)\]/.exec(m);
  // A generic [TOOL_ERROR] from another (older) bridge is classified again from its text.
  if (pre && pre[1] !== 'TOOL_ERROR') return { code: pre[1], hint: CODE_HINTS[pre[1]] || 'See the error message.' };
  if (/^Unknown action/i.test(m))
    return { code: 'UNKNOWN_ACTION', hint: CODE_HINTS.UNKNOWN_ACTION };
  if (/not currently connected to the bridge|no chrome browser|not connected/i.test(m))
    return { code: 'BRIDGE_DISCONNECTED', hint: 'Open a page in Chrome with the extension loaded, then retry. Check list_browsers.' };
  if (/no active tab/i.test(m))
    return { code: 'NO_ACTIVE_TAB', hint: 'Pass an explicit tabId (from list_tabs) or focus a tab.' };
  if (/not a valid (css )?selector|failed to execute 'queryselector/i.test(m))
    return { code: 'INVALID_SELECTOR', hint: CODE_HINTS.INVALID_SELECTOR };
  if (/element not found|no element (matches|found)|could not find (an )?element/i.test(m))
    return { code: 'ELEMENT_NOT_FOUND', hint: CODE_HINTS.ELEMENT_NOT_FOUND };
  if (/tab (with )?id .* not found|no tab with id/i.test(m))
    return { code: 'TAB_NOT_FOUND', hint: 'The tabId is stale. Call list_tabs for current ids.' };
  if (/tab is hidden|not visible/i.test(m))
    return { code: 'TAB_HIDDEN', hint: 'Real input only reaches a visible tab. Pass focusTab:true to bring it to front, or ask the user to switch to it.' };
  if (/timeout/i.test(m))
    return { code: 'TIMEOUT', hint: 'The page/element was not ready. Use wait_for_element first, or raise timeoutMs.' };
  if (/cannot access chrome:\/\/|restricted/i.test(m))
    return { code: 'RESTRICTED_PAGE', hint: 'chrome:// and store pages cannot be scripted. Switch to a normal web page.' };
  if (/content security policy|unsafe-eval|trusted.?type/i.test(m))
    return { code: 'CSP_BLOCKED', hint: 'The page blocks eval. Read it with get_clean_dom_snapshot / extract_structured_data, or close DevTools / other debugging extensions on this tab and retry.' };
  return { code: 'TOOL_ERROR', hint: 'Read the message: if it names a bad input, fix that; otherwise retry once, and if it persists check list_browsers / console logs.' };
}

server.setRequestHandler(CallToolRequestSchema, (request) => {
  const a = request.params.arguments || {};
  const name = request.params.name;
  const browserId = (a.browserId !== undefined && name !== 'switch_browser') ? parseInt(a.browserId, 10) : undefined;
  const wantsAgentId = a.agentId !== undefined && a.agentId !== null && String(a.agentId).trim();
  let agent;
  if (multiAgentEnabled()) {
    agent = wantsAgentId ? `${AGENT_BASE}:${cleanAgentId(String(a.agentId).trim())}` : AGENT_BASE;
  } else if (wantsAgentId && !warnedAgentIdUnlicensed) {
    warnedAgentIdUnlicensed = true;
    console.error('[DevPilot Bridge] agentId ignored: multi-agent mode needs a Team or Enterprise license (all agents share one working tab).');
  }
  return callContext.run({ browserId: Number.isInteger(browserId) ? browserId : undefined, agent }, () => handleToolCall(request));
});

async function handleToolCall(request) {
  const __t0 = Date.now();
  const __ctx = callContext.getStore() || {};
  const __audit = { decision: 'allow', rule: null, outcome: 'ok', errorCode: null, pii: {}, scrubbed: 0 };
  try {
    return await handleToolCallInner(request, __t0, __audit);
  } finally {
    const name = request.params.name;
    const relayedToPrimary = !!clientModeSocket && !!__ctx.relayed && !NODE_ONLY_TOOLS.has(name) && name !== 'export_rea_evidence' && __audit.decision === 'allow';
    // In client mode the primary audits the relayed browser commands; this server only
    // reports what it did itself (Node-only tools, local refusals).
    if (!relayedToPrimary || isPrimaryBridge()) {
      auditCall({ client: mcpClientInfo(), browserId: __ctx.browserId ?? null, agent: __ctx.agent || null, tool: name, action: null,
        args: request.params.arguments || {}, decision: __audit.decision, rule: __audit.rule, outcome: __audit.outcome, errorCode: __audit.errorCode,
        durationMs: Date.now() - __t0, tabUrl: __ctx.tabUrl || null, managedKey: managedKeyFor(__ctx.browserId), sendToPrimary: true,
        extra: { ...(PII.total(__audit.pii) ? { pii: __audit.pii } : {}), ...(__audit.scrubbed ? { scrubbed: __audit.scrubbed } : {}), ...(__audit.piiMode ? { piiMode: __audit.piiMode } : {}) } });
    }
  }
}

// Checks a call against its tool schema before anything runs: required arguments, types
// and enums. Numeric strings ("123") and "true"/"false" are converted rather than refused.
function validateArgs(name, args) {
  const schema = toolSchema(name);
  if (!schema) return;
  const props = schema.properties || {};
  for (const r of schema.required || []) {
    if (args[r] === undefined || args[r] === null) throw new Error(`[INVALID_ARGS] ${name} needs "${r}".`);
  }
  for (const [k, v] of Object.entries(args)) {
    const p = props[k];
    if (!p || v === undefined || v === null || !p.type) continue;
    let val = v;
    if ((p.type === 'number' || p.type === 'integer') && typeof val === 'string' && val.trim() && Number.isFinite(Number(val))) val = Number(val);
    if (p.type === 'boolean' && (val === 'true' || val === 'false')) val = val === 'true';
    const ok = p.type === 'number' ? typeof val === 'number' && Number.isFinite(val)
      : p.type === 'integer' ? Number.isInteger(val)
      : p.type === 'string' ? typeof val === 'string'
      : p.type === 'boolean' ? typeof val === 'boolean'
      : p.type === 'array' ? Array.isArray(val) || typeof val === 'string' // handlers split a comma list
      : p.type === 'object' ? typeof val === 'object' && !Array.isArray(val)
      : true;
    if (!ok) throw new Error(`[INVALID_ARGS] ${name}: "${k}" must be a ${p.type}, got ${JSON.stringify(v).slice(0, 60)}.`);
    if (Array.isArray(p.enum) && !p.enum.includes(val)) throw new Error(`[INVALID_ARGS] ${name}: "${k}" must be one of ${p.enum.join(', ')}, got ${JSON.stringify(v).slice(0, 60)}.`);
    args[k] = val;
  }
  for (const k of ['tabId', 'browserId']) {
    if (args[k] != null && !(Number.isInteger(args[k]) && args[k] >= 0)) throw new Error(`[INVALID_ARGS] ${name}: "${k}" must be a whole number from list_tabs/list_browsers, got ${JSON.stringify(args[k]).slice(0, 40)}.`);
  }
  if (Array.isArray(args.tabIds) && args.tabIds.some((t) => !(Number.isInteger(t) && t >= 0))) throw new Error(`[INVALID_ARGS] ${name}: "tabIds" must hold whole numbers.`);
}

// Client mode: the browser enforces the PRIMARY bridge's policy (site and scheme rules,
// screenshot masking). If this bridge loaded a different policy file, its rules would
// silently not apply there, so refuse instead (fail closed).
const POLICY_MISMATCH_EXEMPT = new Set(['get_policy', 'get_bridge_status', 'license_status', 'list_browsers']);
let primaryNodePolicyHash = null;
function notePrimaryLayers(layers) {
  try { primaryNodePolicyHash = policy.core.policyHash((layers || []).filter((l) => !/^managed:/.test(l.source || ''))); } catch (e) {}
}
function policyMismatch() {
  if (!clientModeSocket || primaryNodePolicyHash == null) return null;
  const mine = policy.core.policyHash(policy.loadNodePolicy().docs);
  return mine === primaryNodePolicyHash ? null : { mine, primary: primaryNodePolicyHash };
}

async function handleToolCallInner(request, __t0, __audit) {
  try {
    const args = request.params.arguments || {};
    validateArgs(request.params.name, args);
    if (!POLICY_MISMATCH_EXEMPT.has(request.params.name) && policyMismatch()) {
      // Right after an edit of the shared file the primary's update can lag up to ~2 s.
      for (let i = 0; i < 12 && policyMismatch(); i++) await new Promise((r) => setTimeout(r, 250));
    }
    if (!POLICY_MISMATCH_EXEMPT.has(request.params.name) && policyMismatch()) {
      __audit.decision = 'deny'; __audit.rule = 'policy-mismatch';
      throw new Error(`[POLICY_UNAVAILABLE] This bridge runs in client mode, and its policy differs from the policy of the bridge that owns port ${WSS_PORT}; the browser enforces that bridge's policy, so this bridge's rules would not apply. Use the same policy file for both (XTRADEVPILOT_POLICY_FILE / ~/.xtradevpilot/policy.json), or stop the other bridge.`);
    }
    // Policy gate (design 14.3): tool and category rules here; domains in the extension.
    if (policy.core.TOOL_CATEGORY[request.params.name]) {
      // Browsers get a just-edited policy before this call reaches them, not on the next 2 s tick
      // (screenshot masking and credential checks run in the extension).
      try { broadcastPolicy(); } catch (e) {}
      const gate = policy.decideTool({ tool: request.params.name, args, managedKey: managedKeyFor(callContext.getStore()?.browserId) });
      if (!gate.allow) { __audit.decision = 'deny'; __audit.rule = gate.rule; throw policyError(gate, request.params.name); }
      if (gate.confirm && BRIDGE_CONFIRMED_TOOLS.has(request.params.name)) {
        // Refuse a disallowed path before bothering the user (review #9).
        if (request.params.name === 'export_rea_evidence') writePath(String(args.outputPath || 'xtradevpilot-rea-evidence.json'));
        if (request.params.name === 'reconstruct_source_tree') { readPath(String(args.inputDir || './downloaded-sources')); writePath(String(args.outputDir || './reconstructed-codebase')); }
        if (request.params.name === 'extract_api_endpoints') { readPath(String(args.inputPath || './downloaded-sources')); writePath(String(args.outputPath || 'xtradevpilot-openapi.json')); }
        const items = gate.confirmCategories.map((category) => ({ tool: request.params.name, category, origin: null }));
        let r;
        try {
          r = await askExtension('CONFIRM_REQUEST', { items, argsSummary: JSON.stringify(redactArgs(request.params.name, args, 'redacted')).slice(0, 500) });
        } catch (e) {
          __audit.decision = 'deny'; __audit.rule = 'confirmation';
          if (/^\[(CONFIRMATION_|POLICY_)/.test(e.message)) throw e;
          throw new Error(`[CONFIRMATION_DENIED] No browser could show the confirmation (${e.message.slice(0, 120)}).`);
        }
        if (!r || (r.choice !== 'once' && r.choice !== 'session')) { __audit.decision = 'deny'; __audit.rule = 'confirmation'; throw new Error('[CONFIRMATION_DENIED] The user declined or did not answer within 60 s.'); }
        const store = callContext.getStore();
        if (store) store.confirmedCategories = gate.confirmCategories;
      }
    }
    let result;
    switch (request.params.name) {
      case 'get_policy':
        result = clientModeSocket ? await askExtension('GET_POLICY', {}) : policyReport();
        if (policyMismatch()) result = { ...result, warning: 'This bridge (client mode) loaded a different policy than the primary bridge shown here. Its tool calls are refused until both use the same policy file.' };
        break;
      case 'get_bridge_status':
        result = clientModeSocket ? await askExtension('GET_BRIDGE_STATUS', {}) : await bridgeStatus();
        if (clientModeSocket && result && typeof result === 'object') {
          // The primary only knows its own versions; add this bridge's view.
          const own = versionWarnings();
          result = { ...result, clientBridgeVersion: PKG_VERSION, ...(own.length ? { warnings: [...(result.warnings || []), ...own] } : {}) };
        }
        break;
      case 'list_browsers': {
        result = await listBrowsers();
        break;
      }
      case 'switch_browser': {
        if (clientModeSocket) {
          result = await askExtension('SWITCH_BROWSER', { browserId: args.browserId });
          break;
        }
        const targetId = parseInt(args.browserId, 10);
        if (!browserSessions.has(targetId) || browserSessions.get(targetId).ws.readyState !== 1) {
          throw new Error(`Browser #${targetId} is not connected. Call 'list_browsers' to inspect available sessions.`);
        }
        currentBrowserId = targetId;
        result = {
          success: true,
          currentBrowserId: targetId,
          message: `Switched active target to Browser #${targetId}`
        };
        break;
      }
      case 'get_dom_snapshot':
        result = await askExtension('GET_DOM', { tabId: args.tabId });
        break;
      case 'get_clean_dom_snapshot':
        result = await askExtension('GET_CLEAN_DOM', { 
          rootSelector: args.rootSelector, 
          tabId: args.tabId 
        });
        break;
      case 'get_ax_tree':
        result = await askExtension('GET_AX_TREE', { tabId: args.tabId });
        break;
      case 'batch_execute':
        result = await askExtension('BATCH_EXECUTE', { actions: args.actions, stopOnError: args.stopOnError, tabId: args.tabId });
        break;
      case 'handle_dialogs':
        result = await askExtension('HANDLE_DIALOGS', { accept: args.accept, promptText: args.promptText, tabId: args.tabId });
        break;
      case 'highlight_element':
        result = await askExtension('HIGHLIGHT_ELEMENT', { 
          selector: args.selector, 
          tabId: args.tabId 
        });
        break;
      case 'wait_for_user_click':
        result = await askExtension('WAIT_FOR_CLICK', { tabId: args.tabId });
        break;
      case 'click_element':
      case 'click_text': {
        let selector = args.selector;
        if (request.params.name === 'click_text') {
          if (!args.text) throw new Error('click_text needs "text".');
          selector = (args.contains ? 'text*=' : 'text=') + String(args.text);
          if (args.within) selector = String(args.within) + ' >>> ' + selector;
          if (Number.isInteger(args.nth)) selector += ` >> nth=${args.nth}`;
        }
        result = await askExtension('CLICK_ELEMENT', {
          selector,
          button: args.button,
          clicks: args.clicks,
          shiftKey: args.shiftKey,
          ctrlKey: args.ctrlKey,
          altKey: args.altKey,
          metaKey: args.metaKey,
          timeoutMs: args.timeoutMs,
          trusted: args.trusted,
          focusTab: args.focusTab,
          tabId: args.tabId
        });
        break;
      }
      case 'type_text':
        result = await askExtension('TYPE_TEXT', {
          selector: args.selector,
          text: args.text,
          timeoutMs: args.timeoutMs,
          trusted: args.trusted,
          keystrokes: args.keystrokes,
          delayMs: args.delayMs,
          focusTab: args.focusTab,
          append: args.append,
          tabId: args.tabId
        });
        break;
      case 'press_key':
        result = await askExtension('PRESS_KEY', {
          key: args.key,
          selector: args.selector,
          shiftKey: args.shiftKey,
          ctrlKey: args.ctrlKey,
          altKey: args.altKey,
          metaKey: args.metaKey,
          trusted: args.trusted,
          focusTab: args.focusTab,
          tabId: args.tabId
        });
        break;
      case 'press_keys':
        result = await askExtension('PRESS_KEYS', {
          keys: args.keys,
          selector: args.selector,
          delayMs: args.delayMs,
          focusTab: args.focusTab,
          tabId: args.tabId
        });
        break;
      case 'mouse_action':
        result = await askExtension('MOUSE_ACTION', {
          action: args.action,
          x: args.x,
          y: args.y,
          endX: args.endX,
          endY: args.endY,
          selector: args.selector,
          dropSelector: args.dropSelector,
          points: args.points,
          smooth: args.smooth,
          hold: args.hold,
          holdMs: args.holdMs,
          dwellMs: args.dwellMs,
          autoScroll: args.autoScroll,
          steps: args.steps,
          stepDelayMs: args.stepDelayMs,
          button: args.button,
          deltaX: args.deltaX,
          deltaY: args.deltaY,
          shiftKey: args.shiftKey,
          ctrlKey: args.ctrlKey,
          altKey: args.altKey,
          metaKey: args.metaKey,
          trusted: args.trusted,
          focusTab: args.focusTab,
          tabId: args.tabId
        });
        break;
      case 'touch_action':
        result = await askExtension('TOUCH_ACTION', {
          action: args.action,
          x: args.x,
          y: args.y,
          selector: args.selector,
          endX: args.endX,
          endY: args.endY,
          scale: args.scale,
          distance: args.distance,
          holdMs: args.holdMs,
          steps: args.steps,
          stepDelayMs: args.stepDelayMs,
          focusTab: args.focusTab,
          tabId: args.tabId
        });
        break;
      case 'drop_files': {
        const list = Array.isArray(args.filePaths) ? args.filePaths : (args.filePaths ? [args.filePaths] : []);
        if (!list.length) throw new Error('drop_files needs filePaths, e.g. ["C:/Users/me/photo.png"].');
        let total = 0;
        const files = list.map((fp) => {
          const abs = readPath(String(fp));
          if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`File not found: ${abs}`);
          const buf = fs.readFileSync(abs);
          total += buf.length;
          if (total > 25 * 1024 * 1024) throw new Error('drop_files is limited to 25 MB in total.');
          return { name: path.basename(abs), mimeType: DROP_MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream', base64: buf.toString('base64') };
        });
        result = await askExtension('DROP_FILES', { files, selector: args.selector, x: args.x, y: args.y, timeoutMs: args.timeoutMs, tabId: args.tabId,
          _srcPaths: list.map((fp) => readPath(String(fp))) });
        break;
      }
      case 'upload_file': {
        const inputPath = args.filePath;
        const selector = args.selector || 'input[type="file"]';
        const tabId = args.tabId;

        if (!inputPath) throw new Error('upload_file needs filePath.');
        // Each candidate is checked on its own; refuse only when none is both allowed and present (14.8 M7).
        const rawCandidates = (path.isAbsolute(inputPath) || /^~[\\/]/.test(inputPath)) ? [inputPath] : [inputPath, path.join('..', inputPath)];
        const candidatePaths = [];
        let policyRefusal = null;
        for (const c of rawCandidates) {
          try { candidatePaths.push(readPath(c)); } catch (e) { if (!policyRefusal) policyRefusal = e; }
        }
        const resolvedPath = candidatePaths.find(p => fs.existsSync(p));
        if (!resolvedPath) {
          if (policyRefusal) throw policyRefusal;
          throw new Error(`File not found at path: ${inputPath} (checked: ${candidatePaths.join(', ')})`);
        }

        const fileBuffer = fs.readFileSync(resolvedPath);
        const base64 = fileBuffer.toString('base64');
        const fileName = path.basename(resolvedPath);
        const ext = path.extname(resolvedPath).toLowerCase();

        const mimeMap = {
          '.pdf': 'application/pdf',
          '.doc': 'application/msword',
          '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          '.txt': 'text/plain',
          '.rtf': 'application/rtf',
          '.png': 'image/png',
          '.jpg': 'image/jpeg',
          '.jpeg': 'image/jpeg'
        };
        const mimeType = mimeMap[ext] || 'application/octet-stream';

        result = await askExtension('UPLOAD_FILE', {
          _srcPaths: [resolvedPath],
          selector,
          base64,
          fileName,
          mimeType,
          tabId
        });
        break;
      }
      case 'batch_fill_form':
        result = await askExtension('BATCH_FILL_FORM', {
          actions: args.actions,
          tabId: args.tabId
        });
        break;
      case 'wait_for_element':
        result = await askExtension('WAIT_FOR_ELEMENT', {
          selector: args.selector,
          timeoutMs: args.timeoutMs,
          state: args.state,
          tabId: args.tabId
        });
        break;
      case 'smart_select_combobox':
        result = await askExtension('SMART_SELECT_COMBOBOX', {
          triggerSelector: args.triggerSelector,
          optionText: args.optionText,
          searchQuery: args.searchQuery,
          tabId: args.tabId
        });
        break;
      case 'extract_job_details':
        result = await askExtension('EXTRACT_JOB_DETAILS', {
          tabId: args.tabId
        });
        break;
      case 'list_tabs': {
        const queryAll = args.allBrowsers !== false && (browserSessions.size > 1 || args.allBrowsers === true);
        if (queryAll && browserSessions.size > 1 && args.browserId === undefined) {
          const allTabs = [];
          for (const [id, session] of browserSessions.entries()) {
            if (session.ws.readyState === 1) {
              try {
                const tabs = await askExtension('LIST_TABS', { browserId: id, timeoutMs: 3000 });
                if (Array.isArray(tabs)) {
                  allTabs.push(...tabs.map(t => ({
                    ...t,
                    browserId: id,
                    isCurrentBrowser: id === currentBrowserId
                  })));
                }
              } catch (e) {}
            }
          }
          result = allTabs;
        } else {
          result = await askExtension('LIST_TABS', { browserId: args.browserId });
        }
        break;
      }
      case 'capture_screenshot': {
        const filePath = writePath(args.outputPath ? String(args.outputPath) : '.devpilot-screenshot.png');
        const base64DataUrl = await askExtension('CAPTURE_SCREENSHOT', { tabId: args.tabId, fullPage: args.fullPage });
        const shot = typeof base64DataUrl === 'string' ? /^data:image\/(png|jpeg|webp);base64,(.*)$/s.exec(base64DataUrl) : null;
        if (shot) {
          const base64Data = shot[2];
          const dir = path.dirname(filePath);
          if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
          }
          fs.writeFileSync(filePath, base64Data, 'base64');
          result = `Screenshot saved to: ${filePath}`;
        } else {
          result = "Failed to capture screenshot. The extension must have the active tab focused.";
        }
        break;
      }
      case 'mock_network_response':
        // An empty pattern matched every request (url.includes('')).
        if (typeof args.urlPattern !== 'string' || !args.urlPattern.trim()) throw new Error('[INVALID_ARGS] mock_network_response needs a non-empty urlPattern (part of the URL to match, e.g. "/api/users").');
        result = await askExtension('MOCK_NETWORK_RESPONSE', { 
          urlPattern: args.urlPattern, 
          responseBody: args.responseBody, 
          status: args.status || 200,
          tabId: args.tabId
        });
        break;
      case 'clear_network_mocks':
        result = await askExtension('CLEAR_NETWORK_MOCKS', { tabId: args.tabId });
        break;
      case 'inject_css':
        result = await askExtension('INJECT_CSS', { cssString: args.cssString, tabId: args.tabId });
        break;
      case 'toggle_layout_debug_mode':
        result = await askExtension('TOGGLE_LAYOUT_DEBUG', { tabId: args.tabId });
        break;
      case 'get_web_vitals':
        result = await askExtension('GET_WEB_VITALS', { tabId: args.tabId });
        break;
      case 'run_security_audit':
        result = await askExtension('RUN_SECURITY_AUDIT', { tabId: args.tabId });
        break;
      case 'run_accessibility_audit':
        result = await askExtension('RUN_ACCESSIBILITY_AUDIT', { tabId: args.tabId });
        break;
      case 'set_viewport_size':
        result = await askExtension('SET_VIEWPORT_SIZE', {
          width: args.width,
          height: args.height,
          tabId: args.tabId
        });
        break;
      case 'get_network_logs':
        result = await askExtension('GET_NETWORK_LOGS', { tabId: args.tabId });
        break;
      case 'get_console_logs':
        result = await askExtension('GET_CONSOLE_LOGS', { tabId: args.tabId });
        break;
      case 'get_tab_info':
        result = await askExtension('GET_TAB_INFO', { tabId: args.tabId });
        break;
      case 'fill_credential': {
        // Policy first (ref rule + the tab's real origin), then the vault, then the browser (6.2, 6.5, 6.7).
        const ref = String(args.ref || '');
        vault.parseRef(ref);
        const mk = managedKeyFor(callContext.getStore()?.browserId);
        const tab = await askExtension('GET_TAB_INFO', { tabId: args.tabId });
        let origin = null;
        try { origin = new URL(tab.url).origin; } catch (e) {}
        if (tab.pendingUrl) {
          let pend = null; try { pend = new URL(tab.pendingUrl).origin; } catch (e) {}
          if (pend !== origin) throw new Error('[CREDENTIAL_DENIED] the tab is navigating to another site; try again once it has loaded');
        }
        const allowed = policy.core.credentialAllowed(policy.layersFor(mk).layers, ref, origin);
        if (!allowed.allow) throw new Error(`[CREDENTIAL_DENIED] ${allowed.rule}: ${ref} on ${origin || 'this page'}`);
        const forbiddenEnv = policy.core.auditSettings(policy.layersFor(undefined).layers).webhooks.map((w) => w.authEnv).filter(Boolean);
        const value = await vault.resolveSecret(ref, { forbiddenEnv });
        vault.registerSecret(value);
        result = await askExtension('FILL_SECRET', { selector: args.selector, value, ref, submit: !!args.submit, tabId: args.tabId ?? tab.id });
        break;
      }
      case 'close_tab':
        if (args.tabId == null && !(Array.isArray(args.tabIds) && args.tabIds.length)) throw new Error('close_tab needs tabId or tabIds.');
        result = await askExtension('CLOSE_TAB', { tabId: args.tabId, tabIds: args.tabIds, force: args.force });
        break;
      case 'open_tab':
        try {
          result = await askExtension('OPEN_TAB', { url: normalizeUrl(args.url), background: args.background, newWindow: args.newWindow, emulateVisible: args.emulateVisible, waitUntil: args.waitUntil, timeoutMs: args.timeoutMs });
        } catch (err) {
          // The extension opens the tab before it waits for the page, so a timeout here
          // usually means the tab exists. Return it instead of an error, or the agent
          // retries and opens a second tab.
          const found = /Timeout waiting for extension/.test(String(err && err.message)) ? await findOpenedTab(normalizeUrl(args.url)) : null;
          if (!found) throw err;
          result = { tabId: found.id, url: found.url, status: found.status, leasedTo: found.leasedBy, note: 'The browser was slow to confirm, but the tab was opened: use this tabId and do not open it again.' };
        }
        break;
      case 'claim_tab':
      case 'release_tab':
      case 'list_tab_leases': {
        if (!multiAgentEnabled()) throw new Error(MULTI_AGENT_LICENSE_MSG);
        const action = { claim_tab: 'CLAIM_TAB', release_tab: 'RELEASE_TAB', list_tab_leases: 'LIST_TAB_LEASES' }[request.params.name];
        result = await askExtension(action, request.params.name === 'list_tab_leases' ? {} : { tabId: args.tabId, force: args.force });
        break;
      }
      case 'license_status': {
        const st = licenseStatus();
        result = {
          edition: editionOf(st),
          valid: !!st.valid,
          org: st.org,
          tier: st.tier,
          seats: st.seats,
          features: st.features || [],
          expiresAt: st.expiresAt,
          inGracePeriod: !!st.inGrace,
          source: st.source,
          reason: st.valid ? undefined : st.reason,
          multiAgent: multiAgentEnabled()
        };
        break;
      }
      case 'navigate':
        result = await askExtension('NAVIGATE', { url: normalizeUrl(args.url), tabId: args.tabId, waitUntil: args.waitUntil });
        break;
      case 'get_storage':
        result = await askExtension('GET_STORAGE', { tabId: args.tabId });
        break;
      case 'execute_script': {
        let scriptToRun = (args.script || '').trim();
        if (/^\s*return\b/m.test(scriptToRun)) {
          scriptToRun = `return (() => { ${scriptToRun} })()`;
        }
        result = await askExtension('EXECUTE_SCRIPT', {
          script: scriptToRun,
          tabId: args.tabId
        });
        // A huge return value is cut by capOutput like every other result.
        break;
      }
      case 'scroll_page':
        result = await askExtension('SCROLL_PAGE', {
          direction: args.direction,
          amount: args.amount,
          scrollToSelector: args.scrollToSelector,
          containerSelector: args.containerSelector,
          smooth: args.smooth,
          tabId: args.tabId
        });
        break;
      case 'extract_structured_data':
        result = await askExtension('EXTRACT_STRUCTURED_DATA', {
          targetSelector: args.targetSelector,
          type: args.type,
          // A primary bridge drops "type" when it relays a client-mode command (the key
          // names control messages on that socket); dataType survives the relay.
          dataType: args.type,
          itemSelector: args.itemSelector,
          tabId: args.tabId
        });
        break;
      case 'manage_storage_and_cookies':
        if (args.type === 'cookie') {
          result = await askExtension('MANAGE_COOKIES', {
            operation: args.operation,
            name: args.name,
            value: args.value,
            domain: args.domain,
            url: args.url,
            tabId: args.tabId
          });
        } else {
          result = await askExtension('MANAGE_STORAGE', {
            operation: args.operation,
            key: args.name,
            value: args.value,
            storageType: args.type === 'session_storage' ? 'session' : 'local',
            tabId: args.tabId
          });
        }
        break;
      case 'assert_element_state':
        result = await askExtension('ASSERT_ELEMENT_STATE', {
          selector: args.selector,
          condition: args.condition,
          expected: args.expected,
          tabId: args.tabId
        });
        break;
      case 'record_user_flow':
        result = await askExtension('RECORD_FLOW', {
          subAction: args.action,
          tabId: args.tabId
        });
        break;
      case 'reload_extension':
        result = await askExtension('RELOAD_EXTENSION');
        break;
      case 'download_page_html': {
        refuseFileToolsUnderBlock(piiConfig(managedKeyFor(args.browserId)), 'download_page_html');
        const htmlTarget = writePath(args.outputPath ? String(args.outputPath) : (args.selector ? 'downloaded-feature.html' : 'downloaded-page.html'));
        const data = await askExtension('DOWNLOAD_PAGE_HTML', {
          selector: args.selector,
          clean: args.clean,
          tabId: args.tabId
        });
        const defaultFileName = args.selector ? 'downloaded-feature.html' : 'downloaded-page.html';
        const targetPath = htmlTarget;
        const dir = path.dirname(targetPath);
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true });
        }
        fs.writeFileSync(targetPath, fileText(data.html, piiConfig(managedKeyFor(args.browserId))), 'utf8');
        const stats = fs.statSync(targetPath);
        result = {
          status: 'success',
          filePath: targetPath,
          fileSizeKB: Math.round((stats.size / 1024) * 100) / 100,
          title: data.title,
          url: data.url,
          scopedSelector: data.selector || 'FULL_PAGE',
          characterCount: data.html.length
        };
        break;
      }
      case 'export_har': {
        const targetPath = writePath(args.outputPath ? String(args.outputPath) : 'network-traffic.har');
        const har = await askExtension('EXPORT_HAR', {
          clearAfterExport: args.clearAfterExport,
          tabId: args.tabId
        });
        const dir = path.dirname(targetPath);
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true });
        }
        // Auth headers and cookies are masked on disk; pass redact:'off' to keep them raw.
        refuseFileToolsUnderBlock(piiConfig(managedKeyFor(args.browserId)), 'export_har');
        const jsonContent = JSON.stringify(redactHarHeaders(har, exportRedaction(args.redact === 'off' ? 'off' : 'mask'), policy.core.headerPatterns(policy.layersFor(undefined).layers)), null, 2);
        fs.writeFileSync(targetPath, fileText(jsonContent, piiConfig(managedKeyFor(args.browserId))), 'utf8');
        const stats = fs.statSync(targetPath);
        result = {
          status: 'success',
          filePath: targetPath,
          totalEntries: har.log?.entries?.length || 0,
          fileSizeKB: Math.round((stats.size / 1024) * 100) / 100,
          harVersion: har.log?.version || '1.2'
        };
        break;
      }
      case 'download_sources': {
        const targetDir = writePath(args.outputDir ? String(args.outputDir) : 'downloaded-sources');
        const data = await askExtension('DOWNLOAD_SOURCES', {
          types: args.types,
          selector: args.selector,
          includeSourceMaps: args.includeSourceMaps,
          tabId: args.tabId
        });
        {
          const cfg = piiConfig(managedKeyFor(args.browserId));
          refuseFileToolsUnderBlock(cfg, 'download_sources');
          if (cfg || vault.hasSecrets()) {
            if (data && Array.isArray(data.files)) data.files = data.files.map((f) => (f && f.content !== undefined ? { ...f, content: fileText(f.content, cfg) } : f));
            if (data && data.manifest) data.manifest = outboundValue(data.manifest, cfg && { ...cfg, mode: 'mask' }).value;
          }
        }
        result = saveSources(targetDir, data);
        break;
      }
      case 'reconstruct_source_tree': {
        const inputDir = readPath(String(args.inputDir || './downloaded-sources'));
        const outputDir = writePath(String(args.outputDir || './reconstructed-codebase'));
        {
          const cfg = piiConfig(undefined);
          refuseFileToolsUnderBlock(cfg, 'reconstruct_source_tree');
          result = reconstructCodebaseFromDirectory(inputDir, outputDir, { transform: (t) => fileText(t, cfg) });
        }
        break;
      }
      case 'trace_action_network': {
        result = await askExtension('TRACE_ACTION', {
          selector: args.selector,
          action: args.action || 'click',
          text: args.text,
          waitDurationMs: args.waitDurationMs || 1500,
          tabId: args.tabId
        });
        break;
      }
      case 'extract_api_endpoints': {
        const inputPath = readPath(String(args.inputPath || './downloaded-sources'));
        const outPathEarly = writePath(String(args.outputPath || 'xtradevpilot-openapi.json'));
        const epCfg = piiConfig(undefined);
        refuseFileToolsUnderBlock(epCfg, 'extract_api_endpoints');
        const scanRes = scanEndpoints(inputPath);
        // Always persist the full spec + endpoint catalog to disk so the (potentially huge)
        // result never floods the model's context. Default next to the input if no path given.
        const outPath = outPathEarly;
        const catalogPath = outPath.replace(/\.json$/i, '') + '.endpoints.json';
        let saveError = null;
        try {
          const dir = path.dirname(outPath);
          if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(outPath, fileText(JSON.stringify(scanRes.openApiSpec, null, 2), epCfg), 'utf8');
          fs.writeFileSync(catalogPath, fileText(JSON.stringify(scanRes.endpoints, null, 2), epCfg), 'utf8');
        } catch (e) {
          saveError = e.message;
        }
        // Return a concise summary only — full data is on disk.
        result = {
          status: 'success',
          totalEndpoints: scanRes.totalEndpoints,
          summary: scanRes.summary,
          savedSpecTo: saveError ? null : outPath,
          savedEndpointsTo: saveError ? null : catalogPath,
          ...(saveError ? { saveError } : {})
        };
        break;
      }
      case 'resume_automation':
        result = await askExtension('RESUME_AUTOMATION', {});
        break;
      case 'export_rea_evidence': {
        const outputPath = writePath(String(args.outputPath || 'xtradevpilot-rea-evidence.json'));
        const tabInfo = await askExtension('GET_TAB_INFO', { tabId: args.tabId });
        const harLog = await askExtension('EXPORT_HAR', { tabId: args.tabId });
        const domSnapshot = await askExtension('GET_CLEAN_DOM', { tabId: args.tabId });
        let storage = {};
        try { storage = await askExtension('GET_STORAGE', { tabId: args.tabId }); } catch (e) { if (/^\[(POLICY|CONFIRMATION)_/.test(e.message)) throw e; }
        let cookies = [];
        try { cookies = await askExtension('MANAGE_COOKIES', { operation: 'get_all', tabId: args.tabId }); } catch (e) { if (/^\[(POLICY|CONFIRMATION)_/.test(e.message)) throw e; }

        const evidence = buildReaEvidenceBundle({
          tabInfo,
          harLog,
          domSnapshot,
          storage,
          cookies,
          redaction: exportRedaction('mask'),
          headerPatterns: policy.core.headerPatterns(policy.layersFor(undefined).layers)
        });

        const reaCfg = piiConfig(managedKeyFor(args.browserId));
        refuseFileToolsUnderBlock(reaCfg, 'export_rea_evidence');
        // Walk the object (never regex over serialized JSON, which could break its syntax).
        const saveRes = exportReaEvidenceToFile(outboundValue(evidence, reaCfg && { ...reaCfg, mode: 'mask' }).value, outputPath);
        result = {
          status: 'success',
          evidenceId: evidence.evidence_id,
          savedTo: saveRes.savedTo,
          sizeBytes: saveRes.sizeBytes
        };
        break;
      }
      default:
        throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${request.params.name}`);
    }

    const durationMs = Date.now() - __t0;
    {
      const toolName = request.params.name;
      const cfg = PII_EXEMPT_TOOLS.has(toolName) ? null : piiConfig(['list_tabs', 'list_browsers'].includes(toolName) ? 'all' : managedKeyFor(callContext.getStore()?.browserId));
      if (cfg) __audit.piiMode = cfg.mode;
      if (!PII_EXEMPT_TOOLS.has(toolName) || vault.hasSecrets()) {
        const o = outboundValue(result, cfg);
        result = o.value; addCounts(__audit.pii, o.pii); __audit.scrubbed += o.scrubbed;
      }
    }
    result = capOutput(request.params.name, result);
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      result = { ...result, durationMs };
    }
    {
      const vw = newVersionWarnings();
      if (vw.length) {
        if (result && typeof result === 'object' && !Array.isArray(result)) result = { ...result, versionWarning: vw.join(' ') };
        else if (typeof result === 'string') result = result + ' [version: ' + vw.join(' ') + ']';
      }
    }
    return {
      // Compact JSON: indentation only costs the model tokens (XTRADEVPILOT_PRETTY=1 restores it).
      content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result, null, PRETTY_JSON ? 2 : 0) }],
    };
  } catch (error) {
    const durationMs = Date.now() - __t0;
    const { code, hint } = classifyError(error.message);
    __audit.outcome = 'error'; __audit.errorCode = code;
    if (error.piiCounts) addCounts(__audit.pii, error.piiCounts);
    error.message = outboundText(error.message, piiConfig(managedKeyFor(callContext.getStore()?.browserId)));
    if (code === 'PII_BLOCKED' || code === 'CREDENTIAL_DENIED') __audit.decision = 'deny';
    if (code === 'POLICY_DENIED' || code === 'POLICY_INVALID' || code === 'CONFIRMATION_DENIED') { __audit.decision = 'deny'; if (!__audit.rule) __audit.rule = String(error.message).slice(0, 300); }
    return {
      content: [{ type: 'text', text: JSON.stringify({ error: { code, message: error.message, hint }, durationMs }, null, PRETTY_JSON ? 2 : 0) }],
      isError: true,
    };
  }
}

async function run() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[DevPilot Bridge] MCP Server connected to stdio transport.`);
  console.error(`[DevPilot Bridge] WebSocket server listening on port ${WSS_PORT}.`);

  let exiting = false;
  const cleanupAndExit = async (signal) => {
    if (exiting) return;
    exiting = true;
    console.error(`[DevPilot Bridge] Received ${signal || 'exit'}, shutting down WebSocket server...`);
    try { await Promise.race([Promise.all([...webhookForwarders.values()].map((f) => f.close(2000))), new Promise((r) => setTimeout(r, 2200))]); } catch (e) {}
    try { if (auditLog) auditLog.close(); } catch (e) {}
    if (wss) {
      try { wss.close(); } catch (e) {}
    }
    if (clientModeSocket) {
      try { clientModeSocket.close(); } catch (e) {}
    }
    process.exit(0);
  };

  process.on('SIGINT', () => cleanupAndExit('SIGINT'));
  process.on('SIGTERM', () => cleanupAndExit('SIGTERM'));
  // The MCP client went away (crashed, closed): do not linger holding the bridge port.
  // XTRADEVPILOT_KEEP_ALIVE=1 keeps a bridge started without a client (stdin closed) running.
  if (process.env.XTRADEVPILOT_KEEP_ALIVE !== '1') {
    process.stdin.on('end', () => cleanupAndExit('stdin closed'));
    process.stdin.on('close', () => cleanupAndExit('stdin closed'));
  }
}

run().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
