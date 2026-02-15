/**
 * Event history buffer for WebSocket event subscriptions.
 *
 * Maintains a circular buffer of AgentEvents per session for history replay
 * when clients subscribe to event streams.
 */

import type { AgentEvent } from '../types.js';

/**
 * Configuration options for EventBuffer.
 */
export interface EventBufferOptions {
  /** Maximum number of events to keep per session (default: 100) */
  maxEventsPerSession?: number;
}

/**
 * Circular buffer for storing AgentEvents per session.
 *
 * Features:
 * - Fixed-size circular buffer per session
 * - Automatic pruning when buffer is full
 * - Session cleanup when sessions end
 * - Type-filtered history retrieval
 */
export class EventBuffer {
  private readonly maxEventsPerSession: number;
  private readonly buffers = new Map<string, AgentEvent[]>();

  constructor(options: EventBufferOptions = {}) {
    this.maxEventsPerSession = options.maxEventsPerSession ?? 100;
  }

  /**
   * Add an event to the buffer for a session.
   *
   * If the buffer is full, the oldest event is removed.
   *
   * @param sessionId - Session identifier
   * @param event - AgentEvent to store
   */
  push(sessionId: string, event: AgentEvent): void {
    let buffer = this.buffers.get(sessionId);

    if (!buffer) {
      buffer = [];
      this.buffers.set(sessionId, buffer);
    }

    // Add new event
    buffer.push(event);

    // Trim to max size (circular buffer behavior)
    if (buffer.length > this.maxEventsPerSession) {
      buffer.shift();
    }
  }

  /**
   * Get all events for a session.
   *
   * @param sessionId - Session identifier
   * @returns Array of events in chronological order, empty if no events
   */
  getHistory(sessionId: string): AgentEvent[] {
    const buffer = this.buffers.get(sessionId);
    return buffer ? [...buffer] : [];
  }

  /**
   * Get filtered events for a session.
   *
   * @param sessionId - Session identifier
   * @param types - Optional array of event types to filter by
   * @returns Filtered array of events in chronological order
   */
  getFilteredHistory(sessionId: string, types?: string[]): AgentEvent[] {
    const buffer = this.buffers.get(sessionId);

    if (!buffer) {
      return [];
    }

    if (!types || types.length === 0) {
      return [...buffer];
    }

    const typeSet = new Set(types);
    return buffer.filter((event) => typeSet.has(event.type));
  }

  /**
   * Get the number of events stored for a session.
   *
   * @param sessionId - Session identifier
   * @returns Number of events in the buffer
   */
  getEventCount(sessionId: string): number {
    const buffer = this.buffers.get(sessionId);
    return buffer ? buffer.length : 0;
  }

  /**
   * Clear all events for a session.
   *
   * Call this when a session ends to free memory.
   *
   * @param sessionId - Session identifier
   */
  clear(sessionId: string): void {
    this.buffers.delete(sessionId);
  }

  /**
   * Clear all buffers.
   *
   * Call this when shutting down.
   */
  clearAll(): void {
    this.buffers.clear();
  }

  /**
   * Check if a session has any events buffered.
   *
   * @param sessionId - Session identifier
   * @returns True if the session has events
   */
  hasEvents(sessionId: string): boolean {
    const buffer = this.buffers.get(sessionId);
    return buffer !== undefined && buffer.length > 0;
  }

  /**
   * Get the number of sessions with buffered events.
   *
   * @returns Number of sessions with events
   */
  get sessionCount(): number {
    return this.buffers.size;
  }
}
