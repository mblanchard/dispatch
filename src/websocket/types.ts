/**
 * Shared types for WebSocket module.
 */

import type { WebSocket } from 'ws';
import type { EventFilter, SessionHandle } from '../types.js';

/**
 * Parsed WebSocket message with validation result.
 */
export interface ParsedMessage {
  valid: boolean;
  message?: import('../types.js').WsClientMessage;
  error?: string;
}

/**
 * Client connection state tracking subscriptions.
 */
export interface ClientState {
  /** PTY subscriptions (sessionId -> true) */
  subscriptions: Set<string>;
  /** Event subscriptions (sessionId -> filter) */
  eventSubscriptions: Map<string, EventFilter>;
  /** Timestamp of last successful ping/pong */
  lastPing: number;
}

/**
 * Session provider interface for accessing session handles.
 *
 * This allows handlers to be decoupled from WorkQueueService
 * while still having access to session PTY functionality.
 */
export interface SessionProvider {
  /**
   * Get a session handle by ID for PTY operations.
   * Returns undefined if session doesn't exist or isn't interactive.
   */
  getSessionHandle(sessionId: string): SessionHandle | undefined;
}

/**
 * Interface for sending messages to WebSocket clients.
 */
export interface ClientSender {
  /**
   * Send a message to a specific client.
   */
  sendToClient(ws: WebSocket, message: import('../types.js').WsServerMessage): void;

  /**
   * Get all connected clients with their states.
   */
  getClients(): Map<WebSocket, ClientState>;
}
