/**
 * WebSocket handler for Dispatch.
 *
 * Provides real-time PTY I/O streaming and event subscriptions
 * for interactive agent sessions.
 */

import { WebSocketServer, WebSocket } from 'ws';
import type { Server as HttpServer } from 'http';
import type { WsClientMessage, WsServerMessage, WorkStatus, AgentEvent } from '../types.js';
import type { ClientState, SessionProvider, ClientSender, ParsedMessage } from './types.js';
import { PtyStreamHandler } from './PtyStreamHandler.js';
import { EventStreamHandler } from './EventStreamHandler.js';
import { EventBuffer } from './EventBuffer.js';

// Re-export SessionProvider for backward compatibility
export type { SessionProvider } from './types.js';

/**
 * WebSocket handler for real-time communication.
 *
 * Features:
 * - Shares port with Express HTTP server
 * - Subscription-based session output broadcasting
 * - PTY input forwarding and resize handling
 * - History replay on subscribe for reconnection support
 * - Multi-client support (all subscribers receive output)
 * - Session detach on client disconnect (session continues)
 * - Ping/pong heartbeat for connection health
 * - Type-tagged JSON message protocol
 */
export class WebSocketHandler implements ClientSender {
  private wss: WebSocketServer;
  private clients = new Map<WebSocket, ClientState>();
  private pingInterval: ReturnType<typeof setInterval> | null = null;

  private ptyHandler: PtyStreamHandler;
  private eventHandler: EventStreamHandler;

  private static readonly PING_INTERVAL_MS = 30000; // 30 seconds
  private static readonly PONG_TIMEOUT_MS = 10000; // 10 seconds
  private static readonly MAX_EVENTS_PER_SESSION = 100;

  constructor(server: HttpServer) {
    this.wss = new WebSocketServer({ server });

    // Initialize handlers with this as the client sender
    this.ptyHandler = new PtyStreamHandler(this);
    this.eventHandler = new EventStreamHandler(this, {
      maxEventsPerSession: WebSocketHandler.MAX_EVENTS_PER_SESSION,
    });

    this.setupConnectionHandler();
    this.startPingInterval();
  }

  /**
   * Set the session provider for accessing PTY session handles.
   *
   * Must be called after WorkQueueService is initialized.
   */
  setSessionProvider(provider: SessionProvider): void {
    this.ptyHandler.setSessionProvider(provider);
    this.eventHandler.setSessionProvider(provider);
  }

  // ClientSender implementation
  sendToClient(ws: WebSocket, message: WsServerMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message));
    }
  }

  getClients(): Map<WebSocket, ClientState> {
    return this.clients;
  }

  // Connection handling
  private setupConnectionHandler(): void {
    this.wss.on('connection', (ws: WebSocket) => {
      // Initialize client state
      this.clients.set(ws, {
        subscriptions: new Set(),
        eventSubscriptions: new Map(),
        lastPing: Date.now(),
      });

      // Handle incoming messages
      ws.on('message', (data: Buffer | string) => {
        const parsed = this.parseMessage(data);
        if (!parsed.valid || !parsed.message) {
          this.sendToClient(ws, { type: 'error', message: parsed.error ?? 'Invalid message' });
          return;
        }
        this.handleMessage(ws, parsed.message);
      });

      // Handle pong responses
      ws.on('pong', () => {
        const state = this.clients.get(ws);
        if (state) {
          state.lastPing = Date.now();
        }
      });

      // Handle disconnection (detach - session continues)
      ws.on('close', () => {
        this.clients.delete(ws);
        // Session continues running - this is detach semantics
      });

      // Handle errors
      ws.on('error', () => {
        this.clients.delete(ws);
      });
    });
  }

  // Message routing
  private handleMessage(ws: WebSocket, msg: WsClientMessage): void {
    const state = this.clients.get(ws);
    if (!state) return;

    switch (msg.type) {
      // PTY operations
      case 'subscribe':
        this.ptyHandler.handleSubscribe(ws, state, msg.sessionId);
        break;

      case 'unsubscribe':
        this.ptyHandler.handleUnsubscribe(ws, state, msg.sessionId);
        break;

      case 'input':
        this.ptyHandler.handleInput(msg.sessionId, msg.data);
        break;

      case 'resize':
        this.ptyHandler.handleResize(ws, msg.sessionId, msg.cols, msg.rows);
        break;

      // Event operations
      case 'subscribe_events':
        this.eventHandler.handleSubscribeEvents(ws, state, msg.sessionId, msg.filter);
        break;

      case 'unsubscribe_events':
        this.eventHandler.handleUnsubscribeEvents(ws, state, msg.sessionId);
        break;

      // Heartbeat
      case 'ping':
        this.sendToClient(ws, { type: 'pong' });
        break;
    }
  }

  // Message parsing
  private parseMessage(data: Buffer | string): ParsedMessage {
    try {
      const str = typeof data === 'string' ? data : data.toString('utf-8');
      const parsed = JSON.parse(str) as unknown;

      if (typeof parsed !== 'object' || parsed === null) {
        return { valid: false, error: 'Message must be a JSON object' };
      }

      const msg = parsed as Record<string, unknown>;

      if (typeof msg.type !== 'string') {
        return { valid: false, error: 'Message must have a "type" field' };
      }

      return this.validateMessageType(msg);
    } catch {
      return { valid: false, error: 'Invalid JSON' };
    }
  }

  private validateMessageType(msg: Record<string, unknown>): ParsedMessage {
    switch (msg.type) {
      case 'subscribe':
      case 'unsubscribe':
        if (typeof msg.sessionId !== 'string') {
          return { valid: false, error: `${msg.type} requires sessionId` };
        }
        return { valid: true, message: { type: msg.type, sessionId: msg.sessionId } };

      case 'input':
        if (typeof msg.sessionId !== 'string' || typeof msg.data !== 'string') {
          return { valid: false, error: 'input requires sessionId and data' };
        }
        return { valid: true, message: { type: 'input', sessionId: msg.sessionId, data: msg.data } };

      case 'resize':
        if (
          typeof msg.sessionId !== 'string' ||
          typeof msg.cols !== 'number' ||
          typeof msg.rows !== 'number'
        ) {
          return { valid: false, error: 'resize requires sessionId, cols, and rows' };
        }
        return {
          valid: true,
          message: { type: 'resize', sessionId: msg.sessionId, cols: msg.cols, rows: msg.rows },
        };

      case 'ping':
        return { valid: true, message: { type: 'ping' } };

      case 'subscribe_events':
        return this.validateSubscribeEvents(msg);

      case 'unsubscribe_events':
        if (typeof msg.sessionId !== 'string') {
          return { valid: false, error: 'unsubscribe_events requires sessionId' };
        }
        return { valid: true, message: { type: 'unsubscribe_events', sessionId: msg.sessionId } };

      default:
        return { valid: false, error: `Unknown message type: ${msg.type}` };
    }
  }

  private validateSubscribeEvents(msg: Record<string, unknown>): ParsedMessage {
    if (typeof msg.sessionId !== 'string') {
      return { valid: false, error: 'subscribe_events requires sessionId' };
    }

    // Validate filter if provided
    if (msg.filter !== undefined) {
      if (typeof msg.filter !== 'object' || msg.filter === null) {
        return { valid: false, error: 'subscribe_events filter must be an object' };
      }
      const filter = msg.filter as Record<string, unknown>;
      if (filter.types !== undefined && !Array.isArray(filter.types)) {
        return { valid: false, error: 'subscribe_events filter.types must be an array' };
      }
      if (filter.types !== undefined && !filter.types.every((t: unknown) => typeof t === 'string')) {
        return { valid: false, error: 'subscribe_events filter.types must contain only strings' };
      }
    }

    return {
      valid: true,
      message: {
        type: 'subscribe_events',
        sessionId: msg.sessionId,
        filter: msg.filter as import('../types.js').EventFilter | undefined,
      },
    };
  }

  // Heartbeat
  private startPingInterval(): void {
    this.pingInterval = setInterval(() => {
      const now = Date.now();

      for (const [ws, state] of this.clients) {
        // Check if client has responded to recent pings
        if (now - state.lastPing > WebSocketHandler.PING_INTERVAL_MS + WebSocketHandler.PONG_TIMEOUT_MS) {
          // Client hasn't responded in time, terminate connection
          ws.terminate();
          this.clients.delete(ws);
          continue;
        }

        // Send ping if connection is open
        if (ws.readyState === WebSocket.OPEN) {
          ws.ping();
        }
      }
    }, WebSocketHandler.PING_INTERVAL_MS);
  }

  // Public API - delegates to handlers
  broadcastToSession(sessionId: string, message: WsServerMessage): void {
    this.ptyHandler.broadcastToSession(sessionId, message);
  }

  sendOutput(sessionId: string, data: string): void {
    this.ptyHandler.sendOutput(sessionId, data);
  }

  sendStatus(sessionId: string, status: WorkStatus): void {
    this.ptyHandler.sendStatus(sessionId, status);
  }

  sendExit(sessionId: string, exitCode: number): void {
    this.ptyHandler.sendExit(sessionId, exitCode);
  }

  sendHistory(sessionId: string, data: string): void {
    this.ptyHandler.sendHistory(sessionId, data);
  }

  hasSubscribers(sessionId: string): boolean {
    return this.ptyHandler.hasSubscribers(sessionId);
  }

  hasEventSubscribers(sessionId: string): boolean {
    return this.eventHandler.hasEventSubscribers(sessionId);
  }

  broadcastEvent(sessionId: string, event: AgentEvent): void {
    this.eventHandler.broadcastEvent(sessionId, event);
  }

  pushEvent(sessionId: string, event: AgentEvent): void {
    this.eventHandler.pushEvent(sessionId, event);
  }

  getEventBuffer(): EventBuffer {
    return this.eventHandler.getEventBuffer();
  }

  clearEventBuffer(sessionId: string): void {
    this.eventHandler.clearEventBuffer(sessionId);
  }

  get clientCount(): number {
    return this.clients.size;
  }

  close(): void {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }

    // Close all client connections
    for (const ws of this.clients.keys()) {
      ws.close();
    }
    this.clients.clear();

    // Clear handlers
    this.ptyHandler.clearListeners();
    this.eventHandler.clearListeners();
    this.eventHandler.clearAllBuffers();

    // Close the server
    this.wss.close();
  }
}
