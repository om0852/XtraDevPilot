import WebSocket from 'ws';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { BaseTransport } from './base.js';
import { Logger } from '../utils/logger.js';
import { ConnectionError, DevPilotError, TimeoutError } from '../errors/index.js';

export class WebSocketTransport extends BaseTransport {
  private ws: WebSocket | null = null;
  private host: string;
  private port: number;
  private timeoutMs: number;
  private messageIdCounter: number = 1;
  private pendingRequests: Map<number, { resolve: (val: any) => void; reject: (err: any) => void }> = new Map();

  // Mapping SDK action names to Chrome Extension raw WebSocket action codes
  private static readonly ACTION_MAP: Record<string, string> = {
    'open_tab': 'OPEN_TAB',
    'navigate': 'NAVIGATE',
    'get_tab_info': 'GET_TAB_INFO',
    'get_dom_snapshot': 'GET_DOM',
    'get_clean_dom_snapshot': 'GET_CLEAN_DOM',
    'click_element': 'CLICK_ELEMENT',
    'type_text': 'TYPE_TEXT',
    'highlight_element': 'HIGHLIGHT_ELEMENT',
    'wait_for_user_click': 'WAIT_FOR_CLICK',
    'capture_screenshot': 'CAPTURE_SCREENSHOT',
    'mock_network_response': 'MOCK_NETWORK_RESPONSE',
    'clear_network_mocks': 'CLEAR_NETWORK_MOCKS',
    'inject_css': 'INJECT_CSS',
    'handle_dialogs': 'HANDLE_DIALOGS',
    'toggle_layout_debug_mode': 'TOGGLE_LAYOUT_DEBUG',
    'get_web_vitals': 'GET_WEB_VITALS',
    'run_security_audit': 'RUN_SECURITY_AUDIT',
    'run_accessibility_audit': 'RUN_ACCESSIBILITY_AUDIT',
    'set_viewport_size': 'SET_VIEWPORT_SIZE',
    'get_network_logs': 'GET_NETWORK_LOGS',
    'get_console_logs': 'GET_CONSOLE_LOGS',
    'get_storage': 'GET_STORAGE',
    'download_page_html': 'DOWNLOAD_PAGE_HTML',
    'export_har': 'EXPORT_HAR',
    'download_sources': 'DOWNLOAD_SOURCES',
    // Tools whose wire action is not simply the upper-cased tool name.
    'record_user_flow': 'RECORD_FLOW',
    'trace_action_network': 'TRACE_ACTION',
    'get_ax_tree': 'GET_AX_TREE',
    'list_tabs': 'LIST_TABS',
    'list_browsers': 'LIST_BROWSERS',
    'switch_browser': 'SWITCH_BROWSER',
    'batch_execute': 'BATCH_EXECUTE',
    'batch_fill_form': 'BATCH_FILL_FORM',
    'wait_for_element': 'WAIT_FOR_ELEMENT',
    'execute_script': 'EXECUTE_SCRIPT',
    'scroll_page': 'SCROLL_PAGE',
    'extract_structured_data': 'EXTRACT_STRUCTURED_DATA',
    'assert_element_state': 'ASSERT_ELEMENT_STATE'
  };

  private authWaiter: (() => void) | null = null;
  private explicitToken?: string;
  private token: string = '';
  // Wire actions that may wait for a policy confirmation (from AUTH_RESULT / POLICY_LAYERS).
  private confirmActions: Set<string> = new Set();

  constructor(logger: Logger, host: string = '127.0.0.1', port: number = 42819, timeoutMs: number = 10000, token?: string) {
    super(logger);
    this.host = host;
    this.port = port;
    this.timeoutMs = timeoutMs;
    this.explicitToken = token;
  }

  // The bridge only relays commands from clients holding its pairing token,
  // which it writes to ~/.xtradevpilot/bridge-token (or XTRADEVPILOT_HOME) and takes
  // from XTRADEVPILOT_TOKEN. Read it at connect time: an auto-started bridge creates the
  // file only just before we connect.
  private static readBridgeToken(): string {
    if (process.env.XTRADEVPILOT_TOKEN) return process.env.XTRADEVPILOT_TOKEN.trim();
    const home = process.env.XTRADEVPILOT_HOME ? path.resolve(process.env.XTRADEVPILOT_HOME) : path.join(os.homedir(), '.xtradevpilot');
    try {
      return fs.readFileSync(path.join(home, 'bridge-token'), 'utf8').trim();
    } catch {
      return '';
    }
  }

  public async connect(): Promise<void> {
    if (this.isConnected) return;
    this.token = this.explicitToken || WebSocketTransport.readBridgeToken();

    const url = `ws://${this.host}:${this.port}`;
    this.logger.debug(`Connecting directly via WebSocket to: ${url}`);
    if (!this.token) {
      this.logger.warn('No bridge pairing token found; start the xtradevpilot MCP server once or set XTRADEVPILOT_TOKEN.');
    }

    return new Promise((resolve, reject) => {
      try {
        this.ws = new WebSocket(this.token ? `${url}/?token=${encodeURIComponent(this.token)}` : url);

        const connectionTimeout = setTimeout(() => {
          if (this.ws && this.ws.readyState !== WebSocket.OPEN) {
            this.ws.terminate();
            reject(new ConnectionError(`WebSocket connection to ${url} timed out.`));
          }
        }, this.timeoutMs);

        this.ws.on('open', () => {
          clearTimeout(connectionTimeout);
          this.isConnected = true;
          this.logger.info(`Successfully connected to WebSocket bridge at ${url}`);
          // AUTH as well (design 14.10 R7): the reply carries the actions that need a
          // confirmation. Bridges older than 2.8 never answer, so don't wait for more than 1.5 s.
          let settled = false;
          const finish = () => { if (!settled) { settled = true; resolve(); } };
          this.authWaiter = finish;
          try { this.ws!.send(JSON.stringify({ type: 'AUTH', token: this.token, clientName: 'xtradevpilot-sdk', protocol: 2 })); } catch { finish(); }
          setTimeout(finish, 1500);
        });

        this.ws.on('message', (data: WebSocket.Data) => {
          this.handleMessage(data.toString());
        });

        this.ws.on('error', (err) => {
          this.logger.error(`WebSocket error: ${err.message}`);
          if (!this.isConnected) {
            clearTimeout(connectionTimeout);
            reject(new ConnectionError(`WebSocket error: ${err.message}`));
          }
        });

        this.ws.on('close', () => {
          this.logger.info('WebSocket connection closed.');
          this.isConnected = false;
          for (const [id, p] of this.pendingRequests) {
            p.reject(new ConnectionError('[BRIDGE_DISCONNECTED] The bridge connection closed before the reply arrived.'));
            this.pendingRequests.delete(id);
          }
        });

      } catch (err: any) {
        reject(new ConnectionError(`Failed to initialize WebSocket: ${err.message}`));
      }
    });
  }

  private handleMessage(rawMessage: string): void {
    try {
      const data = JSON.parse(rawMessage);
      if (data.type === 'PING') return;
      if (data.type === 'AUTH_RESULT' || data.type === 'POLICY_LAYERS') {
        if (Array.isArray(data.confirmActions)) this.confirmActions = new Set(data.confirmActions);
        if (data.type === 'AUTH_RESULT' && this.authWaiter) { const w = this.authWaiter; this.authWaiter = null; w(); }
        return;
      }

      if (data.id && this.pendingRequests.has(data.id)) {
        const { resolve, reject } = this.pendingRequests.get(data.id)!;
        this.pendingRequests.delete(data.id);

        if (data.error) {
          reject(new DevPilotError(data.error, data.errorCode || 'DEVPILOT_ERROR'));
        } else {
          resolve(data.result);
        }
      }
    } catch (e: any) {
      this.logger.warn(`Failed to parse WebSocket incoming message: ${e.message}`);
    }
  }

  public async sendRequest(action: string, payload: Record<string, any> = {}): Promise<any> {
    if (!this.isConnected || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new ConnectionError('WebSocket transport is not connected.');
    }

    const translated = WebSocketTransport.translate(action, payload);
    const rawAction = translated.action;
    payload = translated.payload;
    const id = this.messageIdCounter++;

    const waitMs = this.confirmActions.has(rawAction) ? Math.max(this.timeoutMs, 80000) : this.timeoutMs;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new TimeoutError(`Action '${action}' timed out waiting for Chrome response.`));
      }, waitMs);

      this.pendingRequests.set(id, {
        resolve: (val) => {
          clearTimeout(timeout);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timeout);
          reject(err);
        }
      });

      // A payload `action` (record start/stop, mouse click/drag) travels as `subAction`,
      // so it can never replace the command name.
      const { action: subAction, ...rest } = payload;
      const wire: Record<string, any> = subAction !== undefined ? { ...rest, subAction } : rest;
      const message = JSON.stringify({ ...wire, action: rawAction, id });
      this.ws!.send(message);
    });
  }

  /**
   * Turn an SDK/MCP tool call into the extension's wire command. Most tools map 1:1;
   * a few are shaped differently on the wire (the MCP server does the same mapping).
   */
  private static translate(action: string, payload: Record<string, any>): { action: string; payload: Record<string, any> } {
    if (action === 'click_text') {
      let selector = (payload.contains ? 'text*=' : 'text=') + String(payload.text ?? '');
      if (payload.within) selector = String(payload.within) + ' >>> ' + selector;
      if (Number.isInteger(payload.nth)) selector += ` >> nth=${payload.nth}`;
      const { text, contains, within, nth, ...rest } = payload;
      return { action: 'CLICK_ELEMENT', payload: { ...rest, selector } };
    }
    if (action === 'manage_storage_and_cookies') {
      const { type, name, ...rest } = payload;
      if (type === 'cookie') return { action: 'MANAGE_COOKIES', payload: { ...rest, name } };
      return {
        action: 'MANAGE_STORAGE',
        payload: { ...rest, key: name, storageType: type === 'session_storage' ? 'session' : 'local' }
      };
    }
    if (action === 'upload_file' && typeof payload.filePath === 'string') {
      // The extension cannot read local files; send the bytes like the MCP server does.
      const abs = path.resolve(payload.filePath);
      const buf = fs.readFileSync(abs);
      const { filePath, ...rest } = payload;
      return {
        action: 'UPLOAD_FILE',
        payload: {
          ...rest,
          selector: rest.selector || 'input[type="file"]',
          base64: buf.toString('base64'),
          fileName: path.basename(abs),
          mimeType: WebSocketTransport.MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream',
          // the bridge checks this against policy files.readRoots (14.10 R1)
          _srcPaths: [abs]
        }
      };
    }
    return { action: WebSocketTransport.ACTION_MAP[action] || action.toUpperCase(), payload };
  }

  private static readonly MIME: Record<string, string> = {
    '.pdf': 'application/pdf', '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.txt': 'text/plain', '.rtf': 'application/rtf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg'
  };

  public async disconnect(): Promise<void> {
    if (this.ws) {
      this.ws.close();
      this.ws = null;
      this.isConnected = false;
      this.logger.info('Disconnected WebSocketTransport.');
    }
  }
}
