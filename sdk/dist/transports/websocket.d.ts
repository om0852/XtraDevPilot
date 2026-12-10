import { BaseTransport } from './base.js';
import { Logger } from '../utils/logger.js';
export declare class WebSocketTransport extends BaseTransport {
    private ws;
    private host;
    private port;
    private timeoutMs;
    private messageIdCounter;
    private pendingRequests;
    private static readonly ACTION_MAP;
    private authWaiter;
    private explicitToken?;
    private token;
    private confirmActions;
    constructor(logger: Logger, host?: string, port?: number, timeoutMs?: number, token?: string);
    private static readBridgeToken;
    connect(): Promise<void>;
    private handleMessage;
    sendRequest(action: string, payload?: Record<string, any>): Promise<any>;
    /**
     * Turn an SDK/MCP tool call into the extension's wire command. Most tools map 1:1;
     * a few are shaped differently on the wire (the MCP server does the same mapping).
     */
    private static translate;
    private static readonly MIME;
    disconnect(): Promise<void>;
}
//# sourceMappingURL=websocket.d.ts.map