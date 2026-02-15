/**
 * Event stream handler for WebSocket connections.
 *
 * Manages agent event subscriptions, filtering, history replay,
 * and event broadcasting for session monitoring.
 */

import type { WebSocket } from 'ws';
import type { AgentEvent, EventFilter } from '../types.js';
import type { ClientState, ClientSender, SessionProvider } from './types.js';
import { EventBuffer } from './EventBuffer.js';

/**
 * Configuration options for EventStreamHandler.
 */
export interface EventStreamHandlerOptions {
  /** Maximum number of events to keep per session (default: 100) */
  maxEventsPerSession?: number;
}

/**
 * Handles agent event subscriptions and broadcasting.
 *
 * Features:
 * - Event subscription with optional type filtering
 * - Event history replay on subscribe
 * - Session event streaming setup
 * - Broadcast to filtered subscribers
 */
export class EventStreamHandler {
  private sessionProvider: SessionProvider | null = null;

  /** Event history buffer for replay on subscribe */
  private eventBuffer: EventBuffer;

  /** Track sessions with active event streaming */
  private sessionEventListeners = new Map<string, Set<() => void>>();

  private static readonly DEFAULT_MAX_EVENTS = 100;

  constructor(
    private readonly clientSender: ClientSender,
    options: EventStreamHandlerOptions = {}
  ) {
    this.eventBuffer = new EventBuffer({
      maxEventsPerSession: options.maxEventsPerSession ?? EventStreamHandler.DEFAULT_MAX_EVENTS,
    });
  }

  /**
   * Set the session provider for accessing session handles.
   */
  setSessionProvider(provider: SessionProvider): void {
    this.sessionProvider = provider;
  }

  /**
   * Handle subscribe_events message - sets up event streaming and sends history.
   */
  handleSubscribeEvents(
    ws: WebSocket,
    state: ClientState,
    sessionId: string,
    filter?: EventFilter
  ): void {
    // Store the subscription with filter
    state.eventSubscriptions.set(sessionId, filter ?? {});
    this.clientSender.sendToClient(ws, { type: 'subscribed_events', sessionId });

    // Send event history
    const history = this.eventBuffer.getFilteredHistory(sessionId, filter?.types);
    if (history.length > 0) {
      this.clientSender.sendToClient(ws, { type: 'event_history', sessionId, events: history });
    }

    // Set up event streaming from session if not already set up
    this.setupSessionEventStreaming(sessionId);
  }

  /**
   * Handle unsubscribe_events message.
   */
  handleUnsubscribeEvents(ws: WebSocket, state: ClientState, sessionId: string): void {
    state.eventSubscriptions.delete(sessionId);
    this.clientSender.sendToClient(ws, { type: 'unsubscribed_events', sessionId });
  }

  /**
   * Check if any clients are subscribed to events for a session.
   */
  hasEventSubscribers(sessionId: string): boolean {
    const clients = this.clientSender.getClients();
    for (const [, state] of clients) {
      if (state.eventSubscriptions.has(sessionId)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Broadcast an AgentEvent to all clients subscribed to events for a session.
   */
  broadcastEvent(sessionId: string, event: AgentEvent): void {
    const clients = this.clientSender.getClients();
    for (const [ws, state] of clients) {
      const filter = state.eventSubscriptions.get(sessionId);
      if (filter !== undefined && this.matchesFilter(event, filter) && ws.readyState === 1) {
        // WebSocket.OPEN = 1
        ws.send(JSON.stringify({ type: 'event', sessionId, event }));
      }
    }
  }

  /**
   * Push an event directly to the buffer and broadcast to subscribers.
   *
   * Use this when events come from outside the session streaming (e.g., external sources).
   */
  pushEvent(sessionId: string, event: AgentEvent): void {
    this.eventBuffer.push(sessionId, event);
    this.broadcastEvent(sessionId, event);
  }

  /**
   * Get the event buffer for testing or inspection.
   */
  getEventBuffer(): EventBuffer {
    return this.eventBuffer;
  }

  /**
   * Clear the event buffer for a session.
   *
   * Call this when a session is fully terminated and history is no longer needed.
   */
  clearEventBuffer(sessionId: string): void {
    this.eventBuffer.clear(sessionId);
  }

  /**
   * Clear all event buffers (called on handler close).
   */
  clearAllBuffers(): void {
    this.eventBuffer.clearAll();
  }

  /**
   * Clear session listeners (called on handler close).
   */
  clearListeners(): void {
    this.sessionEventListeners.clear();
  }

  /**
   * Check if an event matches a filter.
   */
  private matchesFilter(event: AgentEvent, filter: EventFilter): boolean {
    if (!filter.types || filter.types.length === 0) {
      return true;
    }
    return filter.types.includes(event.type);
  }

  /**
   * Set up AgentEvent streaming for a session.
   *
   * Only sets up once per session - multiple subscribers share the same stream.
   */
  private setupSessionEventStreaming(sessionId: string): void {
    // Check if already streaming events
    if (this.sessionEventListeners.has(sessionId)) {
      return;
    }

    // Get session handle if provider available
    if (!this.sessionProvider) {
      return;
    }

    const handle = this.sessionProvider.getSessionHandle(sessionId);
    if (!handle || !handle.onAgentEvent) {
      return;
    }

    const cleanupFns = new Set<() => void>();
    this.sessionEventListeners.set(sessionId, cleanupFns);

    // Forward agent events to subscribers and buffer
    handle.onAgentEvent((event: AgentEvent) => {
      // Store in buffer for history replay
      this.eventBuffer.push(sessionId, event);

      // Broadcast to all event subscribers
      this.broadcastEvent(sessionId, event);
    });

    // Clean up on session exit
    handle.onExit(() => {
      this.sessionEventListeners.delete(sessionId);
      // Note: We keep the event buffer for the session until explicitly cleared
      // This allows late subscribers to still see the event history
    });
  }
}
