import fs from 'fs';
import os from 'os';
import path from 'path';

// Use native globalThis.WebSocket (Node 22+) or fall back to the ws package.
let WS = globalThis.WebSocket;
if (!WS) {
  try {
    const wsModule = await import('ws');
    WS = wsModule.WebSocket || wsModule.default;
  } catch (e) { }
}

export const PROTOCOL_VERSION = 2;

// The bridge only takes commands from clients that hold the pairing token it writes to
// ~/.xtradevpilot/bridge-token (or XTRADEVPILOT_HOME). XTRADEVPILOT_TOKEN overrides it.
export function readBridgeToken() {
  if (process.env.XTRADEVPILOT_TOKEN) return process.env.XTRADEVPILOT_TOKEN.trim();
  const home = process.env.XTRADEVPILOT_HOME ? path.resolve(process.env.XTRADEVPILOT_HOME) : path.join(os.homedir(), '.xtradevpilot');
  try {
    return fs.readFileSync(path.join(home, 'bridge-token'), 'utf8').trim();
  } catch (e) {
    return '';
  }
}

// Text of a message event from either the browser-style WebSocket ({data}) or the ws
// package (a Buffer / ArrayBuffer / string).
function messageText(data) {
  if (typeof data === 'string') return data;
  if (data == null) return '';
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return String(data);
}

export class BridgeClient {
  constructor(port = 42819, host = '127.0.0.1', defaultBrowserId = undefined, options = {}) {
    this.url = `ws://${host}:${port}`;
    this.ws = null;
    this.messageIdCounter = 1;
    this.pendingRequests = new Map();
    this.defaultBrowserId = defaultBrowserId;
    this.token = options.token !== undefined ? options.token : null;
    this.clientName = options.clientName || 'xtradevpilot-cli';
  }

  async connect(timeoutMs = 5000) {
    if (this.ws && (this.ws.readyState === 1 || this.ws.readyState === WS?.OPEN)) return;
    if (!WS) throw new Error('No WebSocket implementation found. Use Node 18+ with the ws package installed.');
    const token = this.token != null ? this.token : readBridgeToken();

    return new Promise((resolve, reject) => {
      let settled = false;
      let legacyTimer = null;
      const done = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (legacyTimer) clearTimeout(legacyTimer);
        if (err) {
          try { this.ws && this.ws.close(); } catch (e) { }
          this.ws = null;
          reject(err);
        } else {
          resolve();
        }
      };
      const timer = setTimeout(() => {
        done(new Error(`Could not connect to XtraDevPilot bridge at ${this.url}. Ensure the bridge is running (npx xtradevpilot mcp) and the Chrome extension is active.`));
      }, timeoutMs);

      try {
        const ws = new WS(this.url);
        this.ws = ws;

        const onOpen = () => {
          ws.send(JSON.stringify({ type: 'AUTH', token, clientName: this.clientName, protocol: PROTOCOL_VERSION }));
          // A bridge older than 2.8 has no AUTH step and never answers; if the socket is
          // still open after a moment, carry on without the handshake.
          legacyTimer = setTimeout(() => { if (!settled && this.ws === ws && ws.readyState === 1) done(); }, 1500);
        };

        const onMessage = (data) => {
          let msg;
          try { msg = JSON.parse(messageText(data)); } catch (e) { return; }
          if (msg.type === 'AUTH_RESULT' || msg.type === 'POLICY_LAYERS') {
            // Actions that may wait for a policy confirmation get 80 s (14.10 R7).
            if (Array.isArray(msg.confirmActions)) this.confirmActions = new Set(msg.confirmActions);
            if (msg.type === 'POLICY_LAYERS') return;
          }
          if (msg.type === 'AUTH_RESULT') {
            if (msg.ok) done();
            else done(new Error(`[UNAUTHORIZED] The bridge rejected the pairing token. Set XTRADEVPILOT_TOKEN or check ~/.xtradevpilot/bridge-token.`));
            return;
          }
          if (msg.id && this.pendingRequests.has(msg.id)) {
            const { resolve: reqResolve, reject: reqReject, timer: reqTimer } = this.pendingRequests.get(msg.id);
            clearTimeout(reqTimer);
            this.pendingRequests.delete(msg.id);
            if (msg.error) {
              const err = new Error(msg.error);
              if (msg.errorCode) err.code = msg.errorCode;
              reqReject(err);
            } else {
              reqResolve(msg.result);
            }
          }
        };

        const onError = (err) => {
          done(new Error(`Bridge connection error: ${(err && err.message) || 'connection failed'}`));
        };

        const onClose = () => {
          if (this.ws === ws) this.ws = null;
          done(new Error(`[UNAUTHORIZED] The bridge closed the connection (missing or wrong pairing token?).`));
          for (const [id, p] of this.pendingRequests) {
            clearTimeout(p.timer);
            p.reject(new Error('[BRIDGE_DISCONNECTED] The bridge connection closed before the reply arrived.'));
            this.pendingRequests.delete(id);
          }
        };

        if (typeof ws.on === 'function') {
          ws.on('open', onOpen);
          ws.on('message', (data) => onMessage(data));
          ws.on('error', onError);
          ws.on('close', onClose);
        } else {
          ws.onopen = onOpen;
          ws.onmessage = (event) => onMessage(event.data);
          ws.onerror = onError;
          ws.onclose = onClose;
        }
      } catch (err) {
        done(err);
      }
    });
  }

  async call(action, payload = {}, timeoutMs = 15000) {
    await this.connect();

    const id = this.messageIdCounter++;
    let effTimeout = payload.timeoutMs ? Math.max(timeoutMs, payload.timeoutMs + 5000) : timeoutMs;
    if (this.confirmActions && this.confirmActions.has(action)) effTimeout = Math.max(effTimeout, 80000);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`Timeout (${effTimeout}ms) waiting for response to action: ${action}`));
      }, effTimeout);

      this.pendingRequests.set(id, { resolve, reject, timer });
      const finalPayload = { ...payload };
      if (finalPayload.browserId === undefined && this.defaultBrowserId !== undefined) {
        finalPayload.browserId = this.defaultBrowserId;
      }
      // Ship a payload `action` (e.g. mouse click/drag) as `subAction` so it isn't
      // overwritten by the command name on the wire.
      const { action: subAction, ...rest } = finalPayload;
      const wire = subAction !== undefined ? { ...rest, subAction } : rest;
      this.ws.send(JSON.stringify({ ...wire, action, id }));
    });
  }

  close() {
    if (this.ws) {
      try { this.ws.close(); } catch (e) { }
      this.ws = null;
    }
  }
}
