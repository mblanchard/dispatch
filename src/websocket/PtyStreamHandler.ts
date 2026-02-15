/**
 * PTY stream handler for WebSocket connections.
 *
 * Manages PTY subscriptions, input forwarding, resize handling,
 * and output streaming for interactive agent sessions.
 */

import type { WebSocket } from 'ws';
import type { WsServerMessage, SessionHandle } from '../types.js';
import type { ClientState, ClientSender, SessionProvider } from './types.js';

/**
 * Handles PTY-related WebSocket operations.
 *
 * Features:
 * - Subscription management for PTY output
 * - History replay on subscribe for reconnection support
 * - PTY input forwarding
 * - Terminal resize handling with peer notification
 * - Output streaming to all subscribers
 */
export class PtyStreamHandler {
  private sessionProvider: SessionProvider | null = null;

  /** Track active data listeners per session for cleanup */
  private sessionDataListeners = new Map<string, Set<() => void>>();

  constructor(private readonly clientSender: ClientSender) {}

  /**
   * Set the session provider for accessing PTY session handles.
   */
  setSessionProvider(provider: SessionProvider): void {
    this.sessionProvider = provider;
  }

  /**
   * Handle subscribe message - sets up PTY streaming and sends history.
   */
  handleSubscribe(ws: WebSocket, state: ClientState, sessionId: string): void {
    state.subscriptions.add(sessionId);
    this.clientSender.sendToClient(ws, { type: 'subscribed', sessionId });

    if (!this.sessionProvider) {
      return;
    }

    const handle = this.sessionProvider.getSessionHandle(sessionId);
    if (!handle) {
      return;
    }

    // Send history for reconnection support (if available)
    if (handle.getHistory) {
      const history = handle.getHistory();
      if (history) {
        this.clientSender.sendToClient(ws, { type: 'history', sessionId, data: history });
      }
    }

    // Set up output streaming if not already streaming
    this.setupSessionStreaming(sessionId, handle);
  }

  /**
   * Handle unsubscribe message.
   */
  handleUnsubscribe(ws: WebSocket, state: ClientState, sessionId: string): void {
    state.subscriptions.delete(sessionId);
    this.clientSender.sendToClient(ws, { type: 'unsubscribed', sessionId });
  }

  /**
   * Handle input message - forward to PTY.
   */
  handleInput(sessionId: string, data: string): void {
    if (!this.sessionProvider) {
      return;
    }

    const handle = this.sessionProvider.getSessionHandle(sessionId);
    if (!handle || !handle.write) {
      return;
    }

    handle.write(data);
  }

  /**
   * Handle resize message - resize PTY and notify other clients.
   */
  handleResize(ws: WebSocket, sessionId: string, cols: number, rows: number): void {
    if (!this.sessionProvider) {
      return;
    }

    const handle = this.sessionProvider.getSessionHandle(sessionId);
    if (!handle || !handle.resize) {
      return;
    }

    // Resize the PTY
    handle.resize(cols, rows);

    // Notify other subscribers of the resize (excluding the sender)
    const clients = this.clientSender.getClients();
    for (const [client, state] of clients) {
      if (client !== ws && state.subscriptions.has(sessionId) && client.readyState === 1) {
        // WebSocket.OPEN = 1
        client.send(JSON.stringify({ type: 'resized', sessionId, cols, rows }));
      }
    }
  }

  /**
   * Send PTY output to all clients subscribed to a session.
   */
  sendOutput(sessionId: string, data: string): void {
    this.broadcastToSession(sessionId, { type: 'output', sessionId, data });
  }

  /**
   * Send status update to all clients subscribed to a session.
   */
  sendStatus(sessionId: string, status: import('../types.js').WorkStatus): void {
    this.broadcastToSession(sessionId, { type: 'status', sessionId, status });
  }

  /**
   * Send exit event to all clients subscribed to a session.
   */
  sendExit(sessionId: string, exitCode: number): void {
    this.broadcastToSession(sessionId, { type: 'exit', sessionId, exitCode });
  }

  /**
   * Send history to all clients subscribed to a session.
   */
  sendHistory(sessionId: string, data: string): void {
    this.broadcastToSession(sessionId, { type: 'history', sessionId, data });
  }

  /**
   * Check if any clients are subscribed to a session (PTY).
   */
  hasSubscribers(sessionId: string): boolean {
    const clients = this.clientSender.getClients();
    for (const [, state] of clients) {
      if (state.subscriptions.has(sessionId)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Broadcast session output to all subscribed clients.
   */
  broadcastToSession(sessionId: string, message: WsServerMessage): void {
    const clients = this.clientSender.getClients();
    for (const [ws, state] of clients) {
      if (state.subscriptions.has(sessionId) && ws.readyState === 1) {
        // WebSocket.OPEN = 1
        ws.send(JSON.stringify(message));
      }
    }
  }

  /**
   * Clear session listeners (called on handler close).
   */
  clearListeners(): void {
    this.sessionDataListeners.clear();
  }

  /**
   * Set up PTY output streaming for a session.
   *
   * Only sets up once per session - multiple subscribers share the same stream.
   */
  private setupSessionStreaming(sessionId: string, handle: SessionHandle): void {
    // Check if already streaming
    if (this.sessionDataListeners.has(sessionId)) {
      return;
    }

    const cleanupFns = new Set<() => void>();
    this.sessionDataListeners.set(sessionId, cleanupFns);

    // Forward PTY output to subscribers
    handle.onData((data: string) => {
      this.sendOutput(sessionId, data);
    });

    // Handle session exit
    handle.onExit((exitCode: number) => {
      // Broadcast exit to all subscribers
      this.sendExit(sessionId, exitCode);

      // Clean up streaming
      this.sessionDataListeners.delete(sessionId);
    });
  }
}
