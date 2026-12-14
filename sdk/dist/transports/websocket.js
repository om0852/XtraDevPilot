"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.WebSocketTransport = void 0;
const ws_1 = __importDefault(require("ws"));
const fs_1 = __importDefault(require("fs"));
const os_1 = __importDefault(require("os"));
const path_1 = __importDefault(require("path"));
const base_js_1 = require("./base.js");
const index_js_1 = require("../errors/index.js");
class WebSocketTransport extends base_js_1.BaseTransport {
    ws = null;
    host;
    port;
    timeoutMs;
    messageIdCounter = 1;
    pendingRequests = new Map();
    // Mapping SDK action names to Chrome Extension raw WebSocket action codes
    static ACTION_MAP = {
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
    authWaiter = null;
    explicitToken;
    token = '';
    // Wire actions that may wait for a policy confirmation (from AUTH_RESULT / POLICY_LAYERS).
    confirmActions = new Set();
    constructor(logger, host = '127.0.0.1', port = 42819, timeoutMs = 10000, token) {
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
    static readBridgeToken() {
        if (process.env.XTRADEVPILOT_TOKEN)
            return process.env.XTRADEVPILOT_TOKEN.trim();
        const home = process.env.XTRADEVPILOT_HOME ? path_1.default.resolve(process.env.XTRADEVPILOT_HOME) : path_1.default.join(os_1.default.homedir(), '.xtradevpilot');
        try {
            return fs_1.default.readFileSync(path_1.default.join(home, 'bridge-token'), 'utf8').trim();
        }
        catch {
            return '';
        }
    }
    async connect() {
        if (this.isConnected)
            return;
        this.token = this.explicitToken || WebSocketTransport.readBridgeToken();
        const url = `ws://${this.host}:${this.port}`;
        this.logger.debug(`Connecting directly via WebSocket to: ${url}`);
        if (!this.token) {
            this.logger.warn('No bridge pairing token found; start the xtradevpilot MCP server once or set XTRADEVPILOT_TOKEN.');
        }
        return new Promise((resolve, reject) => {
            try {
                this.ws = new ws_1.default(this.token ? `${url}/?token=${encodeURIComponent(this.token)}` : url);
                const connectionTimeout = setTimeout(() => {
                    if (this.ws && this.ws.readyState !== ws_1.default.OPEN) {
                        this.ws.terminate();
                        reject(new index_js_1.ConnectionError(`WebSocket connection to ${url} timed out.`));
                    }
                }, this.timeoutMs);
                this.ws.on('open', () => {
                    clearTimeout(connectionTimeout);
                    this.isConnected = true;
                    this.logger.info(`Successfully connected to WebSocket bridge at ${url}`);
                    // AUTH as well (design 14.10 R7): the reply carries the actions that need a
                    // confirmation. Bridges older than 2.8 never answer, so don't wait for more than 1.5 s.
                    let settled = false;
                    const finish = () => { if (!settled) {
                        settled = true;
                        resolve();
                    } };
                    this.authWaiter = finish;
                    try {
                        this.ws.send(JSON.stringify({ type: 'AUTH', token: this.token, clientName: 'xtradevpilot-sdk', protocol: 2 }));
                    }
                    catch {
                        finish();
                    }
                    setTimeout(finish, 1500);
                });
                this.ws.on('message', (data) => {
                    this.handleMessage(data.toString());
                });
                this.ws.on('error', (err) => {
                    this.logger.error(`WebSocket error: ${err.message}`);
                    if (!this.isConnected) {
                        clearTimeout(connectionTimeout);
                        reject(new index_js_1.ConnectionError(`WebSocket error: ${err.message}`));
                    }
                });
                this.ws.on('close', () => {
                    this.logger.info('WebSocket connection closed.');
                    this.isConnected = false;
                    for (const [id, p] of this.pendingRequests) {
                        p.reject(new index_js_1.ConnectionError('[BRIDGE_DISCONNECTED] The bridge connection closed before the reply arrived.'));
                        this.pendingRequests.delete(id);
                    }
                });
            }
            catch (err) {
                reject(new index_js_1.ConnectionError(`Failed to initialize WebSocket: ${err.message}`));
            }
        });
    }
    handleMessage(rawMessage) {
        try {
            const data = JSON.parse(rawMessage);
            if (data.type === 'PING')
                return;
            if (data.type === 'AUTH_RESULT' || data.type === 'POLICY_LAYERS') {
                if (Array.isArray(data.confirmActions))
                    this.confirmActions = new Set(data.confirmActions);
                if (data.type === 'AUTH_RESULT' && this.authWaiter) {
                    const w = this.authWaiter;
                    this.authWaiter = null;
                    w();
                }
                return;
            }
            if (data.id && this.pendingRequests.has(data.id)) {
                const { resolve, reject } = this.pendingRequests.get(data.id);
                this.pendingRequests.delete(data.id);
                if (data.error) {
                    reject(new index_js_1.DevPilotError(data.error, data.errorCode || 'DEVPILOT_ERROR'));
                }
                else {
                    resolve(data.result);
                }
            }
        }
        catch (e) {
            this.logger.warn(`Failed to parse WebSocket incoming message: ${e.message}`);
        }
    }
    async sendRequest(action, payload = {}) {
        if (!this.isConnected || !this.ws || this.ws.readyState !== ws_1.default.OPEN) {
            throw new index_js_1.ConnectionError('WebSocket transport is not connected.');
        }
        const translated = WebSocketTransport.translate(action, payload);
        const rawAction = translated.action;
        payload = translated.payload;
        const id = this.messageIdCounter++;
        const waitMs = this.confirmActions.has(rawAction) ? Math.max(this.timeoutMs, 80000) : this.timeoutMs;
        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                this.pendingRequests.delete(id);
                reject(new index_js_1.TimeoutError(`Action '${action}' timed out waiting for Chrome response.`));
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
            const wire = subAction !== undefined ? { ...rest, subAction } : rest;
            const message = JSON.stringify({ ...wire, action: rawAction, id });
            this.ws.send(message);
        });
    }
    /**
     * Turn an SDK/MCP tool call into the extension's wire command. Most tools map 1:1;
     * a few are shaped differently on the wire (the MCP server does the same mapping).
     */
    static translate(action, payload) {
        if (action === 'click_text') {
            let selector = (payload.contains ? 'text*=' : 'text=') + String(payload.text ?? '');
            if (payload.within)
                selector = String(payload.within) + ' >>> ' + selector;
            if (Number.isInteger(payload.nth))
                selector += ` >> nth=${payload.nth}`;
            const { text, contains, within, nth, ...rest } = payload;
            return { action: 'CLICK_ELEMENT', payload: { ...rest, selector } };
        }
        if (action === 'manage_storage_and_cookies') {
            const { type, name, ...rest } = payload;
            if (type === 'cookie')
                return { action: 'MANAGE_COOKIES', payload: { ...rest, name } };
            return {
                action: 'MANAGE_STORAGE',
                payload: { ...rest, key: name, storageType: type === 'session_storage' ? 'session' : 'local' }
            };
        }
        if (action === 'upload_file' && typeof payload.filePath === 'string') {
            // The extension cannot read local files; send the bytes like the MCP server does.
            const abs = path_1.default.resolve(payload.filePath);
            const buf = fs_1.default.readFileSync(abs);
            const { filePath, ...rest } = payload;
            return {
                action: 'UPLOAD_FILE',
                payload: {
                    ...rest,
                    selector: rest.selector || 'input[type="file"]',
                    base64: buf.toString('base64'),
                    fileName: path_1.default.basename(abs),
                    mimeType: WebSocketTransport.MIME[path_1.default.extname(abs).toLowerCase()] || 'application/octet-stream',
                    // the bridge checks this against policy files.readRoots (14.10 R1)
                    _srcPaths: [abs]
                }
            };
        }
        return { action: WebSocketTransport.ACTION_MAP[action] || action.toUpperCase(), payload };
    }
    static MIME = {
        '.pdf': 'application/pdf', '.doc': 'application/msword',
        '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        '.txt': 'text/plain', '.rtf': 'application/rtf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg'
    };
    async disconnect() {
        if (this.ws) {
            this.ws.close();
            this.ws = null;
            this.isConnected = false;
            this.logger.info('Disconnected WebSocketTransport.');
        }
    }
}
exports.WebSocketTransport = WebSocketTransport;
//# sourceMappingURL=websocket.js.map