/**
 * Unit tests for WebSocketHandler.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createServer } from 'http';
import type { Server as HttpServer } from 'http';
import { WebSocket } from 'ws';
import { WebSocketHandler } from './WebSocketHandler.js';
import type { WsServerMessage, AgentEvent, ThinkingEvent, ToolStartEvent, FileWriteEvent } from '../types.js';

/**
 * Helper to create a test HTTP server.
 */
function createTestServer(): HttpServer {
  return createServer();
}

/**
 * Helper to wait for WebSocket to be connected.
 */
function waitForConnection(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    if (ws.readyState === WebSocket.OPEN) {
      resolve();
      return;
    }
    ws.on('open', () => resolve());
    ws.on('error', reject);
  });
}

/**
 * Helper to wait for a message from WebSocket.
 */
function waitForMessage(ws: WebSocket, timeout = 1000): Promise<WsServerMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('Timeout waiting for message'));
    }, timeout);

    ws.once('message', (data) => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(data.toString()) as WsServerMessage);
      } catch (err) {
        reject(err);
      }
    });
  });
}

/**
 * Helper to collect multiple messages from WebSocket.
 */
function collectMessages(ws: WebSocket, count: number, timeout = 1000): Promise<WsServerMessage[]> {
  return new Promise((resolve, reject) => {
    const messages: WsServerMessage[] = [];
    const timer = setTimeout(() => {
      reject(new Error(`Timeout waiting for ${count} messages, received ${messages.length}`));
    }, timeout);

    const handler = (data: Buffer | string) => {
      try {
        messages.push(JSON.parse(data.toString()) as WsServerMessage);
        if (messages.length >= count) {
          clearTimeout(timer);
          ws.off('message', handler);
          resolve(messages);
        }
      } catch (err) {
        clearTimeout(timer);
        ws.off('message', handler);
        reject(err);
      }
    };

    ws.on('message', handler);
  });
}

describe('WebSocketHandler', () => {
  let httpServer: HttpServer;
  let handler: WebSocketHandler;
  let port: number;
  const clients: WebSocket[] = [];

  beforeEach(async () => {
    httpServer = createTestServer();

    // Start server on random available port
    await new Promise<void>((resolve) => {
      httpServer.listen(0, '127.0.0.1', () => {
        const address = httpServer.address();
        if (typeof address === 'object' && address !== null) {
          port = address.port;
        }
        resolve();
      });
    });

    handler = new WebSocketHandler(httpServer);
  });

  afterEach(async () => {
    // Close all test clients
    for (const ws of clients) {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    }
    clients.length = 0;

    // Close handler and server
    handler.close();
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
    });
  });

  /**
   * Create a test WebSocket client.
   */
  async function createClient(): Promise<WebSocket> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    clients.push(ws);
    await waitForConnection(ws);
    return ws;
  }

  describe('connection handling', () => {
    it('accepts WebSocket connections', async () => {
      const ws = await createClient();
      expect(ws.readyState).toBe(WebSocket.OPEN);
    });

    it('tracks connected clients', async () => {
      expect(handler.clientCount).toBe(0);

      await createClient();
      expect(handler.clientCount).toBe(1);

      await createClient();
      expect(handler.clientCount).toBe(2);
    });

    it('removes client on disconnect', async () => {
      const ws = await createClient();
      expect(handler.clientCount).toBe(1);

      ws.close();

      // Wait for close to be processed
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(handler.clientCount).toBe(0);
    });
  });

  describe('ping/pong heartbeat', () => {
    it('responds to ping with pong', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'ping' }));
      const response = await waitForMessage(ws);

      expect(response).toEqual({ type: 'pong' });
    });
  });

  describe('subscription management', () => {
    it('confirms subscription with subscribed message', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'subscribe', sessionId: 'session-123' }));
      const response = await waitForMessage(ws);

      expect(response).toEqual({ type: 'subscribed', sessionId: 'session-123' });
    });

    it('confirms unsubscription with unsubscribed message', async () => {
      const ws = await createClient();

      // Subscribe first
      ws.send(JSON.stringify({ type: 'subscribe', sessionId: 'session-123' }));
      await waitForMessage(ws);

      // Now unsubscribe
      ws.send(JSON.stringify({ type: 'unsubscribe', sessionId: 'session-123' }));
      const response = await waitForMessage(ws);

      expect(response).toEqual({ type: 'unsubscribed', sessionId: 'session-123' });
    });

    it('tracks subscriptions correctly', async () => {
      const ws = await createClient();

      expect(handler.hasSubscribers('session-123')).toBe(false);

      ws.send(JSON.stringify({ type: 'subscribe', sessionId: 'session-123' }));
      await waitForMessage(ws);

      expect(handler.hasSubscribers('session-123')).toBe(true);
      expect(handler.hasSubscribers('session-456')).toBe(false);
    });

    it('removes subscription on unsubscribe', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'subscribe', sessionId: 'session-123' }));
      await waitForMessage(ws);
      expect(handler.hasSubscribers('session-123')).toBe(true);

      ws.send(JSON.stringify({ type: 'unsubscribe', sessionId: 'session-123' }));
      await waitForMessage(ws);
      expect(handler.hasSubscribers('session-123')).toBe(false);
    });
  });

  describe('broadcasting', () => {
    it('broadcasts output only to subscribed clients', async () => {
      const subscribedClient = await createClient();
      const unsubscribedClient = await createClient();

      // Subscribe one client
      subscribedClient.send(JSON.stringify({ type: 'subscribe', sessionId: 'session-123' }));
      await waitForMessage(subscribedClient);

      // Broadcast output
      handler.sendOutput('session-123', 'Hello, world!');

      // Subscribed client should receive output
      const message = await waitForMessage(subscribedClient);
      expect(message).toEqual({
        type: 'output',
        sessionId: 'session-123',
        data: 'Hello, world!',
      });

      // Unsubscribed client should not receive anything
      const receivePromise = waitForMessage(unsubscribedClient, 200);
      await expect(receivePromise).rejects.toThrow('Timeout');
    });

    it('sends status updates to subscribed clients', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'subscribe', sessionId: 'session-123' }));
      await waitForMessage(ws);

      handler.sendStatus('session-123', 'running');

      const message = await waitForMessage(ws);
      expect(message).toEqual({
        type: 'status',
        sessionId: 'session-123',
        status: 'running',
      });
    });

    it('broadcasts to multiple subscribed clients', async () => {
      const client1 = await createClient();
      const client2 = await createClient();

      // Both subscribe to same session
      client1.send(JSON.stringify({ type: 'subscribe', sessionId: 'session-123' }));
      client2.send(JSON.stringify({ type: 'subscribe', sessionId: 'session-123' }));
      await waitForMessage(client1);
      await waitForMessage(client2);

      // Broadcast
      handler.sendOutput('session-123', 'Broadcast message');

      // Both should receive
      const [msg1, msg2] = await Promise.all([waitForMessage(client1), waitForMessage(client2)]);

      expect(msg1).toEqual({ type: 'output', sessionId: 'session-123', data: 'Broadcast message' });
      expect(msg2).toEqual({ type: 'output', sessionId: 'session-123', data: 'Broadcast message' });
    });

    it('does not send to clients subscribed to different sessions', async () => {
      const client1 = await createClient();
      const client2 = await createClient();

      // Subscribe to different sessions
      client1.send(JSON.stringify({ type: 'subscribe', sessionId: 'session-123' }));
      client2.send(JSON.stringify({ type: 'subscribe', sessionId: 'session-456' }));
      await waitForMessage(client1);
      await waitForMessage(client2);

      // Broadcast to session-123
      handler.sendOutput('session-123', 'Message for 123');

      // Only client1 should receive
      const msg1 = await waitForMessage(client1);
      expect(msg1.type).toBe('output');

      // Client2 should not receive
      const receivePromise = waitForMessage(client2, 200);
      await expect(receivePromise).rejects.toThrow('Timeout');
    });
  });

  describe('message validation', () => {
    it('handles invalid JSON gracefully', async () => {
      const ws = await createClient();

      ws.send('not valid json');
      const response = await waitForMessage(ws);

      expect(response.type).toBe('error');
      expect((response as { type: 'error'; message: string }).message).toBe('Invalid JSON');
    });

    it('rejects messages without type field', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ sessionId: 'session-123' }));
      const response = await waitForMessage(ws);

      expect(response.type).toBe('error');
      expect((response as { type: 'error'; message: string }).message).toBe(
        'Message must have a "type" field'
      );
    });

    it('rejects subscribe without sessionId', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'subscribe' }));
      const response = await waitForMessage(ws);

      expect(response.type).toBe('error');
      expect((response as { type: 'error'; message: string }).message).toBe(
        'subscribe requires sessionId'
      );
    });

    it('rejects input without sessionId or data', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'input', sessionId: 'session-123' }));
      const response = await waitForMessage(ws);

      expect(response.type).toBe('error');
      expect((response as { type: 'error'; message: string }).message).toBe(
        'input requires sessionId and data'
      );
    });

    it('rejects resize without required fields', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'resize', sessionId: 'session-123', cols: 80 }));
      const response = await waitForMessage(ws);

      expect(response.type).toBe('error');
      expect((response as { type: 'error'; message: string }).message).toBe(
        'resize requires sessionId, cols, and rows'
      );
    });

    it('rejects unknown message types', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'unknown' }));
      const response = await waitForMessage(ws);

      expect(response.type).toBe('error');
      expect((response as { type: 'error'; message: string }).message).toBe(
        'Unknown message type: unknown'
      );
    });
  });

  describe('clean disconnection handling', () => {
    it('cleans up subscriptions on client disconnect', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'subscribe', sessionId: 'session-123' }));
      await waitForMessage(ws);
      expect(handler.hasSubscribers('session-123')).toBe(true);

      ws.close();
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(handler.hasSubscribers('session-123')).toBe(false);
    });

    it('handles multiple subscriptions per client', async () => {
      const ws = await createClient();

      // Subscribe to multiple sessions
      ws.send(JSON.stringify({ type: 'subscribe', sessionId: 'session-1' }));
      ws.send(JSON.stringify({ type: 'subscribe', sessionId: 'session-2' }));
      await collectMessages(ws, 2);

      expect(handler.hasSubscribers('session-1')).toBe(true);
      expect(handler.hasSubscribers('session-2')).toBe(true);

      ws.close();
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(handler.hasSubscribers('session-1')).toBe(false);
      expect(handler.hasSubscribers('session-2')).toBe(false);
    });
  });

  describe('close()', () => {
    it('closes all client connections', async () => {
      const ws1 = await createClient();
      const ws2 = await createClient();

      const closePromises = [
        new Promise<void>((resolve) => ws1.on('close', () => resolve())),
        new Promise<void>((resolve) => ws2.on('close', () => resolve())),
      ];

      handler.close();

      await Promise.all(closePromises);
      expect(handler.clientCount).toBe(0);
    });
  });

  describe('sendExit()', () => {
    it('sends exit event to subscribed clients', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'subscribe', sessionId: 'session-123' }));
      await waitForMessage(ws);

      handler.sendExit('session-123', 0);

      const message = await waitForMessage(ws);
      expect(message).toEqual({
        type: 'exit',
        sessionId: 'session-123',
        exitCode: 0,
      });
    });

    it('sends exit with non-zero code', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'subscribe', sessionId: 'session-123' }));
      await waitForMessage(ws);

      handler.sendExit('session-123', 1);

      const message = await waitForMessage(ws);
      expect(message).toEqual({
        type: 'exit',
        sessionId: 'session-123',
        exitCode: 1,
      });
    });
  });

  describe('sendHistory()', () => {
    it('sends history to subscribed clients', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'subscribe', sessionId: 'session-123' }));
      await waitForMessage(ws);

      handler.sendHistory('session-123', 'previous terminal output');

      const message = await waitForMessage(ws);
      expect(message).toEqual({
        type: 'history',
        sessionId: 'session-123',
        data: 'previous terminal output',
      });
    });
  });
});

/**
 * Tests for interactive session protocol with mock SessionProvider.
 */
describe('WebSocketHandler with SessionProvider', () => {
  let httpServer: HttpServer;
  let handler: WebSocketHandler;
  let port: number;
  const clients: WebSocket[] = [];

  // Mock session handle
  let mockSessionHandle: {
    sessionId: string;
    pid: number;
    worktreePath: string;
    onExitCallback: ((exitCode: number, signal?: string) => void) | null;
    onDataCallback: ((data: string) => void) | null;
    writtenData: string[];
    resizeCalls: Array<{ cols: number; rows: number }>;
    history: string;
    onExit: (callback: (exitCode: number, signal?: string) => void) => void;
    onData: (callback: (data: string) => void) => void;
    write: (data: string) => void;
    resize: (cols: number, rows: number) => void;
    getHistory: () => string;
  };

  // Mock session provider
  let mockProvider: {
    getSessionHandle: (sessionId: string) => typeof mockSessionHandle | undefined;
  };

  beforeEach(async () => {
    httpServer = createTestServer();

    // Reset mock session handle
    mockSessionHandle = {
      sessionId: 'test-session',
      pid: 12345,
      worktreePath: '/test/worktree',
      onExitCallback: null,
      onDataCallback: null,
      writtenData: [],
      resizeCalls: [],
      history: 'previous output',
      onExit(callback) {
        this.onExitCallback = callback;
      },
      onData(callback) {
        this.onDataCallback = callback;
      },
      write(data) {
        this.writtenData.push(data);
      },
      resize(cols, rows) {
        this.resizeCalls.push({ cols, rows });
      },
      getHistory() {
        return this.history;
      },
    };

    // Mock provider that returns the handle for 'test-session'
    mockProvider = {
      getSessionHandle: (sessionId: string) => {
        if (sessionId === 'test-session') {
          return mockSessionHandle;
        }
        return undefined;
      },
    };

    // Start server on random available port
    await new Promise<void>((resolve) => {
      httpServer.listen(0, '127.0.0.1', () => {
        const address = httpServer.address();
        if (typeof address === 'object' && address !== null) {
          port = address.port;
        }
        resolve();
      });
    });

    handler = new WebSocketHandler(httpServer);
    handler.setSessionProvider(mockProvider);
  });

  afterEach(async () => {
    // Close all test clients
    for (const ws of clients) {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    }
    clients.length = 0;

    // Close handler and server
    handler.close();
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
    });
  });

  /**
   * Create a test WebSocket client.
   */
  async function createClient(): Promise<WebSocket> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    clients.push(ws);
    await waitForConnection(ws);
    return ws;
  }

  describe('history on subscribe', () => {
    it('sends history on subscribe for existing session', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'subscribe', sessionId: 'test-session' }));

      // Should receive subscribed and history messages
      const messages = await collectMessages(ws, 2);

      expect(messages[0]).toEqual({ type: 'subscribed', sessionId: 'test-session' });
      expect(messages[1]).toEqual({
        type: 'history',
        sessionId: 'test-session',
        data: 'previous output',
      });
    });

    it('does not send history for non-existent session', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'subscribe', sessionId: 'unknown-session' }));

      // Should only receive subscribed message
      const message = await waitForMessage(ws);
      expect(message).toEqual({ type: 'subscribed', sessionId: 'unknown-session' });

      // No history message should follow
      const receivePromise = waitForMessage(ws, 200);
      await expect(receivePromise).rejects.toThrow('Timeout');
    });

    it('reconnected client receives history', async () => {
      // First client connects, subscribes, and disconnects
      const ws1 = await createClient();
      ws1.send(JSON.stringify({ type: 'subscribe', sessionId: 'test-session' }));
      await collectMessages(ws1, 2); // subscribed + history
      ws1.close();
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Simulate more output being added to history
      mockSessionHandle.history = 'previous output\nnew output';

      // Second client connects (simulating reconnection)
      const ws2 = await createClient();
      ws2.send(JSON.stringify({ type: 'subscribe', sessionId: 'test-session' }));

      const messages = await collectMessages(ws2, 2);
      expect(messages[1]).toEqual({
        type: 'history',
        sessionId: 'test-session',
        data: 'previous output\nnew output',
      });
    });
  });

  describe('input forwarding', () => {
    it('forwards input to PTY', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'subscribe', sessionId: 'test-session' }));
      await collectMessages(ws, 2); // subscribed + history

      ws.send(JSON.stringify({ type: 'input', sessionId: 'test-session', data: 'ls -la\n' }));

      // Wait for message to be processed
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(mockSessionHandle.writtenData).toContain('ls -la\n');
    });

    it('does not forward input for non-existent session', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'input', sessionId: 'unknown-session', data: 'test' }));

      // Wait for message to be processed
      await new Promise((resolve) => setTimeout(resolve, 50));

      // No write should have been called
      expect(mockSessionHandle.writtenData).toHaveLength(0);
    });
  });

  describe('resize handling', () => {
    it('resizes PTY on resize message', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'subscribe', sessionId: 'test-session' }));
      await collectMessages(ws, 2); // subscribed + history

      ws.send(JSON.stringify({ type: 'resize', sessionId: 'test-session', cols: 80, rows: 24 }));

      // Wait for message to be processed
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(mockSessionHandle.resizeCalls).toContainEqual({ cols: 80, rows: 24 });
    });

    it('notifies other subscribers of resize', async () => {
      const client1 = await createClient();
      const client2 = await createClient();

      // Both subscribe
      client1.send(JSON.stringify({ type: 'subscribe', sessionId: 'test-session' }));
      client2.send(JSON.stringify({ type: 'subscribe', sessionId: 'test-session' }));
      await collectMessages(client1, 2); // subscribed + history
      await collectMessages(client2, 2); // subscribed + history

      // Client1 sends resize
      client1.send(JSON.stringify({ type: 'resize', sessionId: 'test-session', cols: 100, rows: 50 }));

      // Client2 should receive resized notification
      const message = await waitForMessage(client2);
      expect(message).toEqual({
        type: 'resized',
        sessionId: 'test-session',
        cols: 100,
        rows: 50,
      });

      // Client1 (sender) should NOT receive resized notification
      const receivePromise = waitForMessage(client1, 200);
      await expect(receivePromise).rejects.toThrow('Timeout');
    });
  });

  describe('output streaming', () => {
    it('broadcasts output to multiple subscribers', async () => {
      const client1 = await createClient();
      const client2 = await createClient();

      // Both subscribe
      client1.send(JSON.stringify({ type: 'subscribe', sessionId: 'test-session' }));
      client2.send(JSON.stringify({ type: 'subscribe', sessionId: 'test-session' }));
      await collectMessages(client1, 2);
      await collectMessages(client2, 2);

      // Simulate PTY output
      if (mockSessionHandle.onDataCallback) {
        mockSessionHandle.onDataCallback('$ hello world\n');
      }

      // Both should receive
      const [msg1, msg2] = await Promise.all([waitForMessage(client1), waitForMessage(client2)]);

      expect(msg1).toEqual({ type: 'output', sessionId: 'test-session', data: '$ hello world\n' });
      expect(msg2).toEqual({ type: 'output', sessionId: 'test-session', data: '$ hello world\n' });
    });
  });

  describe('session exit handling', () => {
    it('broadcasts exit to subscribers when session exits', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'subscribe', sessionId: 'test-session' }));
      await collectMessages(ws, 2); // subscribed + history

      // Simulate session exit
      if (mockSessionHandle.onExitCallback) {
        mockSessionHandle.onExitCallback(0);
      }

      const message = await waitForMessage(ws);
      expect(message).toEqual({
        type: 'exit',
        sessionId: 'test-session',
        exitCode: 0,
      });
    });
  });

  describe('session continues after client disconnect (detach)', () => {
    it('session continues when all clients disconnect', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'subscribe', sessionId: 'test-session' }));
      await collectMessages(ws, 2); // subscribed + history

      // Client disconnects
      ws.close();
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Session handle should still exist (session continues)
      // We verify this by checking the provider still returns the handle
      expect(mockProvider.getSessionHandle('test-session')).toBeDefined();
    });
  });
});

// ============================================================================
// Event Subscription Tests
// ============================================================================

/**
 * Helper to create a thinking event.
 */
function createThinkingEvent(sessionId: string, message?: string): ThinkingEvent {
  return {
    type: 'thinking',
    sessionId,
    timestamp: new Date(),
    message,
  };
}

/**
 * Helper to create a tool_start event.
 */
function createToolStartEvent(sessionId: string, tool: string): ToolStartEvent {
  return {
    type: 'tool_start',
    sessionId,
    timestamp: new Date(),
    tool,
  };
}

/**
 * Helper to create a file_write event.
 */
function createFileWriteEvent(sessionId: string, path: string): FileWriteEvent {
  return {
    type: 'file_write',
    sessionId,
    timestamp: new Date(),
    path,
  };
}

describe('WebSocketHandler event subscriptions', () => {
  let httpServer: HttpServer;
  let handler: WebSocketHandler;
  let port: number;
  const clients: WebSocket[] = [];

  beforeEach(async () => {
    httpServer = createTestServer();

    await new Promise<void>((resolve) => {
      httpServer.listen(0, '127.0.0.1', () => {
        const address = httpServer.address();
        if (typeof address === 'object' && address !== null) {
          port = address.port;
        }
        resolve();
      });
    });

    handler = new WebSocketHandler(httpServer);
  });

  afterEach(async () => {
    for (const ws of clients) {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    }
    clients.length = 0;

    handler.close();
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
    });
  });

  async function createClient(): Promise<WebSocket> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    clients.push(ws);
    await waitForConnection(ws);
    return ws;
  }

  describe('subscribe_events message', () => {
    it('confirms subscription with subscribed_events message', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'subscribe_events', sessionId: 'session-123' }));
      const response = await waitForMessage(ws);

      expect(response).toEqual({ type: 'subscribed_events', sessionId: 'session-123' });
    });

    it('validates sessionId is required', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'subscribe_events' }));
      const response = await waitForMessage(ws);

      expect(response.type).toBe('error');
      expect((response as { type: 'error'; message: string }).message).toBe(
        'subscribe_events requires sessionId'
      );
    });

    it('validates filter.types must be an array', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'subscribe_events', sessionId: 'session-123', filter: { types: 'thinking' } }));
      const response = await waitForMessage(ws);

      expect(response.type).toBe('error');
      expect((response as { type: 'error'; message: string }).message).toBe(
        'subscribe_events filter.types must be an array'
      );
    });

    it('validates filter.types must contain strings', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'subscribe_events', sessionId: 'session-123', filter: { types: [1, 2] } }));
      const response = await waitForMessage(ws);

      expect(response.type).toBe('error');
      expect((response as { type: 'error'; message: string }).message).toBe(
        'subscribe_events filter.types must contain only strings'
      );
    });

    it('accepts valid filter with types array', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'subscribe_events', sessionId: 'session-123', filter: { types: ['thinking', 'tool_start'] } }));
      const response = await waitForMessage(ws);

      expect(response).toEqual({ type: 'subscribed_events', sessionId: 'session-123' });
    });
  });

  describe('unsubscribe_events message', () => {
    it('confirms unsubscription with unsubscribed_events message', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'subscribe_events', sessionId: 'session-123' }));
      await waitForMessage(ws);

      ws.send(JSON.stringify({ type: 'unsubscribe_events', sessionId: 'session-123' }));
      const response = await waitForMessage(ws);

      expect(response).toEqual({ type: 'unsubscribed_events', sessionId: 'session-123' });
    });

    it('validates sessionId is required', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'unsubscribe_events' }));
      const response = await waitForMessage(ws);

      expect(response.type).toBe('error');
      expect((response as { type: 'error'; message: string }).message).toBe(
        'unsubscribe_events requires sessionId'
      );
    });
  });

  describe('hasEventSubscribers()', () => {
    it('returns false when no subscribers', () => {
      expect(handler.hasEventSubscribers('session-123')).toBe(false);
    });

    it('returns true when client subscribes to events', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'subscribe_events', sessionId: 'session-123' }));
      await waitForMessage(ws);

      expect(handler.hasEventSubscribers('session-123')).toBe(true);
    });

    it('returns false after unsubscribe', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'subscribe_events', sessionId: 'session-123' }));
      await waitForMessage(ws);
      expect(handler.hasEventSubscribers('session-123')).toBe(true);

      ws.send(JSON.stringify({ type: 'unsubscribe_events', sessionId: 'session-123' }));
      await waitForMessage(ws);
      expect(handler.hasEventSubscribers('session-123')).toBe(false);
    });

    it('returns false after client disconnect', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'subscribe_events', sessionId: 'session-123' }));
      await waitForMessage(ws);
      expect(handler.hasEventSubscribers('session-123')).toBe(true);

      ws.close();
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(handler.hasEventSubscribers('session-123')).toBe(false);
    });
  });

  describe('event broadcasting', () => {
    it('broadcasts events to subscribed clients', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'subscribe_events', sessionId: 'session-123' }));
      await waitForMessage(ws); // subscribed_events

      const event = createThinkingEvent('session-123', 'processing...');
      handler.broadcastEvent('session-123', event);

      const message = await waitForMessage(ws);
      expect(message.type).toBe('event');
      expect((message as { type: 'event'; sessionId: string; event: AgentEvent }).sessionId).toBe('session-123');
      expect((message as { type: 'event'; sessionId: string; event: AgentEvent }).event.type).toBe('thinking');
    });

    it('does not broadcast to clients not subscribed to events', async () => {
      const subscribedClient = await createClient();
      const unsubscribedClient = await createClient();

      subscribedClient.send(JSON.stringify({ type: 'subscribe_events', sessionId: 'session-123' }));
      await waitForMessage(subscribedClient);

      handler.broadcastEvent('session-123', createThinkingEvent('session-123'));

      // Subscribed client receives event
      const message = await waitForMessage(subscribedClient);
      expect(message.type).toBe('event');

      // Unsubscribed client should not receive anything
      const receivePromise = waitForMessage(unsubscribedClient, 200);
      await expect(receivePromise).rejects.toThrow('Timeout');
    });

    it('broadcasts to multiple subscribed clients', async () => {
      const client1 = await createClient();
      const client2 = await createClient();

      client1.send(JSON.stringify({ type: 'subscribe_events', sessionId: 'session-123' }));
      client2.send(JSON.stringify({ type: 'subscribe_events', sessionId: 'session-123' }));
      await waitForMessage(client1);
      await waitForMessage(client2);

      handler.broadcastEvent('session-123', createThinkingEvent('session-123'));

      const [msg1, msg2] = await Promise.all([
        waitForMessage(client1),
        waitForMessage(client2),
      ]);

      expect(msg1.type).toBe('event');
      expect(msg2.type).toBe('event');
    });
  });

  describe('event type filtering', () => {
    it('broadcasts only matching event types', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({
        type: 'subscribe_events',
        sessionId: 'session-123',
        filter: { types: ['thinking'] },
      }));
      await waitForMessage(ws); // subscribed_events

      // Broadcast a thinking event - should be received
      handler.broadcastEvent('session-123', createThinkingEvent('session-123'));
      const thinkingMsg = await waitForMessage(ws);
      expect(thinkingMsg.type).toBe('event');

      // Broadcast a tool_start event - should NOT be received
      handler.broadcastEvent('session-123', createToolStartEvent('session-123', 'Read'));
      const receivePromise = waitForMessage(ws, 200);
      await expect(receivePromise).rejects.toThrow('Timeout');
    });

    it('accepts multiple filter types', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({
        type: 'subscribe_events',
        sessionId: 'session-123',
        filter: { types: ['thinking', 'file_write'] },
      }));
      await waitForMessage(ws); // subscribed_events

      // Both should be received
      handler.broadcastEvent('session-123', createThinkingEvent('session-123'));
      const msg1 = await waitForMessage(ws);
      expect((msg1 as { type: 'event'; event: AgentEvent }).event.type).toBe('thinking');

      handler.broadcastEvent('session-123', createFileWriteEvent('session-123', 'test.ts'));
      const msg2 = await waitForMessage(ws);
      expect((msg2 as { type: 'event'; event: AgentEvent }).event.type).toBe('file_write');

      // tool_start should NOT be received
      handler.broadcastEvent('session-123', createToolStartEvent('session-123', 'Read'));
      const receivePromise = waitForMessage(ws, 200);
      await expect(receivePromise).rejects.toThrow('Timeout');
    });

    it('receives all events when no filter specified', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'subscribe_events', sessionId: 'session-123' }));
      await waitForMessage(ws); // subscribed_events

      handler.broadcastEvent('session-123', createThinkingEvent('session-123'));
      handler.broadcastEvent('session-123', createToolStartEvent('session-123', 'Read'));
      handler.broadcastEvent('session-123', createFileWriteEvent('session-123', 'test.ts'));

      const messages = await collectMessages(ws, 3);
      expect(messages).toHaveLength(3);
      expect(messages.map((m) => (m as { type: 'event'; event: AgentEvent }).event.type)).toEqual([
        'thinking',
        'tool_start',
        'file_write',
      ]);
    });
  });

  describe('PTY and event subscriptions are independent', () => {
    it('can subscribe to PTY without subscribing to events', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'subscribe', sessionId: 'session-123' }));
      const response = await waitForMessage(ws);
      expect(response).toEqual({ type: 'subscribed', sessionId: 'session-123' });

      expect(handler.hasSubscribers('session-123')).toBe(true);
      expect(handler.hasEventSubscribers('session-123')).toBe(false);
    });

    it('can subscribe to events without subscribing to PTY', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'subscribe_events', sessionId: 'session-123' }));
      const response = await waitForMessage(ws);
      expect(response).toEqual({ type: 'subscribed_events', sessionId: 'session-123' });

      expect(handler.hasSubscribers('session-123')).toBe(false);
      expect(handler.hasEventSubscribers('session-123')).toBe(true);
    });

    it('can subscribe to both PTY and events simultaneously', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'subscribe', sessionId: 'session-123' }));
      ws.send(JSON.stringify({ type: 'subscribe_events', sessionId: 'session-123' }));

      const messages = await collectMessages(ws, 2);
      expect(messages.map((m) => m.type).sort()).toEqual(['subscribed', 'subscribed_events']);

      expect(handler.hasSubscribers('session-123')).toBe(true);
      expect(handler.hasEventSubscribers('session-123')).toBe(true);
    });

    it('event subscription receives events, PTY subscription receives output', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'subscribe', sessionId: 'session-123' }));
      ws.send(JSON.stringify({ type: 'subscribe_events', sessionId: 'session-123' }));
      await collectMessages(ws, 2);

      // Send PTY output
      handler.sendOutput('session-123', 'terminal output');
      const outputMsg = await waitForMessage(ws);
      expect(outputMsg.type).toBe('output');

      // Send event
      handler.broadcastEvent('session-123', createThinkingEvent('session-123'));
      const eventMsg = await waitForMessage(ws);
      expect(eventMsg.type).toBe('event');
    });
  });

  describe('event history', () => {
    it('sends event history on subscribe', async () => {
      // Pre-populate event buffer
      const event1 = createThinkingEvent('session-123', 'first');
      const event2 = createToolStartEvent('session-123', 'Read');
      handler.pushEvent('session-123', event1);
      handler.pushEvent('session-123', event2);

      const ws = await createClient();
      ws.send(JSON.stringify({ type: 'subscribe_events', sessionId: 'session-123' }));

      // Should receive subscribed_events and event_history
      const messages = await collectMessages(ws, 2);
      expect(messages[0]).toEqual({ type: 'subscribed_events', sessionId: 'session-123' });
      expect(messages[1].type).toBe('event_history');

      const historyMsg = messages[1] as { type: 'event_history'; sessionId: string; events: AgentEvent[] };
      expect(historyMsg.events).toHaveLength(2);
      expect(historyMsg.events[0].type).toBe('thinking');
      expect(historyMsg.events[1].type).toBe('tool_start');
    });

    it('does not send event_history when no events exist', async () => {
      const ws = await createClient();
      ws.send(JSON.stringify({ type: 'subscribe_events', sessionId: 'session-123' }));

      // Should only receive subscribed_events
      const message = await waitForMessage(ws);
      expect(message).toEqual({ type: 'subscribed_events', sessionId: 'session-123' });

      // No event_history should follow
      const receivePromise = waitForMessage(ws, 200);
      await expect(receivePromise).rejects.toThrow('Timeout');
    });

    it('filters event history by type', async () => {
      handler.pushEvent('session-123', createThinkingEvent('session-123'));
      handler.pushEvent('session-123', createToolStartEvent('session-123', 'Read'));
      handler.pushEvent('session-123', createFileWriteEvent('session-123', 'test.ts'));

      const ws = await createClient();
      ws.send(JSON.stringify({
        type: 'subscribe_events',
        sessionId: 'session-123',
        filter: { types: ['thinking'] },
      }));

      const messages = await collectMessages(ws, 2);
      const historyMsg = messages[1] as { type: 'event_history'; sessionId: string; events: AgentEvent[] };
      expect(historyMsg.events).toHaveLength(1);
      expect(historyMsg.events[0].type).toBe('thinking');
    });
  });

  describe('pushEvent()', () => {
    it('stores event in buffer and broadcasts', async () => {
      const ws = await createClient();
      ws.send(JSON.stringify({ type: 'subscribe_events', sessionId: 'session-123' }));
      await waitForMessage(ws); // subscribed_events

      const event = createThinkingEvent('session-123', 'test');
      handler.pushEvent('session-123', event);

      // Should receive the event
      const message = await waitForMessage(ws);
      expect(message.type).toBe('event');

      // Event should be in buffer
      const buffer = handler.getEventBuffer();
      expect(buffer.getEventCount('session-123')).toBe(1);
    });
  });

  describe('clearEventBuffer()', () => {
    it('clears event history for session', async () => {
      handler.pushEvent('session-123', createThinkingEvent('session-123'));
      handler.pushEvent('session-123', createToolStartEvent('session-123', 'Read'));

      const buffer = handler.getEventBuffer();
      expect(buffer.getEventCount('session-123')).toBe(2);

      handler.clearEventBuffer('session-123');
      expect(buffer.getEventCount('session-123')).toBe(0);
    });
  });

  describe('cleanup on disconnect', () => {
    it('cleans up event subscriptions on client disconnect', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'subscribe_events', sessionId: 'session-123' }));
      await waitForMessage(ws);
      expect(handler.hasEventSubscribers('session-123')).toBe(true);

      ws.close();
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(handler.hasEventSubscribers('session-123')).toBe(false);
    });

    it('handles multiple event subscriptions per client', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'subscribe_events', sessionId: 'session-1' }));
      ws.send(JSON.stringify({ type: 'subscribe_events', sessionId: 'session-2' }));
      await collectMessages(ws, 2);

      expect(handler.hasEventSubscribers('session-1')).toBe(true);
      expect(handler.hasEventSubscribers('session-2')).toBe(true);

      ws.close();
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(handler.hasEventSubscribers('session-1')).toBe(false);
      expect(handler.hasEventSubscribers('session-2')).toBe(false);
    });
  });
});

/**
 * Tests for event subscriptions with SessionProvider integration.
 */
describe('WebSocketHandler event subscriptions with SessionProvider', () => {
  let httpServer: HttpServer;
  let handler: WebSocketHandler;
  let port: number;
  const clients: WebSocket[] = [];

  // Mock session handle with event support
  let mockSessionHandle: {
    sessionId: string;
    pid: number;
    worktreePath: string;
    onExitCallback: ((exitCode: number, signal?: string) => void) | null;
    onDataCallback: ((data: string) => void) | null;
    onAgentEventCallback: ((event: AgentEvent) => void) | null;
    events: AgentEvent[];
    writtenData: string[];
    resizeCalls: Array<{ cols: number; rows: number }>;
    history: string;
    onExit: (callback: (exitCode: number, signal?: string) => void) => void;
    onData: (callback: (data: string) => void) => void;
    onAgentEvent: (callback: (event: AgentEvent) => void) => void;
    getEvents: () => AgentEvent[];
    write: (data: string) => void;
    resize: (cols: number, rows: number) => void;
    getHistory: () => string;
  };

  let mockProvider: {
    getSessionHandle: (sessionId: string) => typeof mockSessionHandle | undefined;
  };

  beforeEach(async () => {
    httpServer = createTestServer();

    mockSessionHandle = {
      sessionId: 'test-session',
      pid: 12345,
      worktreePath: '/test/worktree',
      onExitCallback: null,
      onDataCallback: null,
      onAgentEventCallback: null,
      events: [],
      writtenData: [],
      resizeCalls: [],
      history: '',
      onExit(callback) {
        this.onExitCallback = callback;
      },
      onData(callback) {
        this.onDataCallback = callback;
      },
      onAgentEvent(callback) {
        this.onAgentEventCallback = callback;
      },
      getEvents() {
        return this.events;
      },
      write(data) {
        this.writtenData.push(data);
      },
      resize(cols, rows) {
        this.resizeCalls.push({ cols, rows });
      },
      getHistory() {
        return this.history;
      },
    };

    mockProvider = {
      getSessionHandle: (sessionId: string) => {
        if (sessionId === 'test-session') {
          return mockSessionHandle;
        }
        return undefined;
      },
    };

    await new Promise<void>((resolve) => {
      httpServer.listen(0, '127.0.0.1', () => {
        const address = httpServer.address();
        if (typeof address === 'object' && address !== null) {
          port = address.port;
        }
        resolve();
      });
    });

    handler = new WebSocketHandler(httpServer);
    handler.setSessionProvider(mockProvider);
  });

  afterEach(async () => {
    for (const ws of clients) {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    }
    clients.length = 0;

    handler.close();
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
    });
  });

  async function createClient(): Promise<WebSocket> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    clients.push(ws);
    await waitForConnection(ws);
    return ws;
  }

  describe('event streaming from session', () => {
    it('forwards agent events to event subscribers', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({ type: 'subscribe_events', sessionId: 'test-session' }));
      await waitForMessage(ws); // subscribed_events

      // Simulate agent event from session
      const event = createThinkingEvent('test-session', 'working...');
      if (mockSessionHandle.onAgentEventCallback) {
        mockSessionHandle.onAgentEventCallback(event);
      }

      const message = await waitForMessage(ws);
      expect(message.type).toBe('event');
      expect((message as { type: 'event'; event: AgentEvent }).event.type).toBe('thinking');
    });

    it('buffers agent events for history replay', async () => {
      // First client subscribes and receives events
      const ws1 = await createClient();
      ws1.send(JSON.stringify({ type: 'subscribe_events', sessionId: 'test-session' }));
      await waitForMessage(ws1); // subscribed_events

      // Simulate agent events
      if (mockSessionHandle.onAgentEventCallback) {
        mockSessionHandle.onAgentEventCallback(createThinkingEvent('test-session', 'event1'));
        mockSessionHandle.onAgentEventCallback(createToolStartEvent('test-session', 'Read'));
      }

      await collectMessages(ws1, 2); // Receive both events

      // Second client subscribes and should receive history
      const ws2 = await createClient();
      ws2.send(JSON.stringify({ type: 'subscribe_events', sessionId: 'test-session' }));

      const messages = await collectMessages(ws2, 2);
      expect(messages[0].type).toBe('subscribed_events');
      expect(messages[1].type).toBe('event_history');

      const historyMsg = messages[1] as { type: 'event_history'; events: AgentEvent[] };
      expect(historyMsg.events).toHaveLength(2);
    });

    it('respects type filter for live events', async () => {
      const ws = await createClient();

      ws.send(JSON.stringify({
        type: 'subscribe_events',
        sessionId: 'test-session',
        filter: { types: ['thinking'] },
      }));
      await waitForMessage(ws); // subscribed_events

      // Thinking event should be received
      if (mockSessionHandle.onAgentEventCallback) {
        mockSessionHandle.onAgentEventCallback(createThinkingEvent('test-session'));
      }
      const msg = await waitForMessage(ws);
      expect((msg as { type: 'event'; event: AgentEvent }).event.type).toBe('thinking');

      // Tool event should NOT be received
      if (mockSessionHandle.onAgentEventCallback) {
        mockSessionHandle.onAgentEventCallback(createToolStartEvent('test-session', 'Read'));
      }
      const receivePromise = waitForMessage(ws, 200);
      await expect(receivePromise).rejects.toThrow('Timeout');
    });
  });

  describe('session exit cleanup', () => {
    it('keeps event buffer after session exit for late subscribers', async () => {
      // Subscribe and trigger some events
      const ws1 = await createClient();
      ws1.send(JSON.stringify({ type: 'subscribe_events', sessionId: 'test-session' }));
      await waitForMessage(ws1);

      if (mockSessionHandle.onAgentEventCallback) {
        mockSessionHandle.onAgentEventCallback(createThinkingEvent('test-session'));
      }
      await waitForMessage(ws1); // Receive event

      // Session exits
      if (mockSessionHandle.onExitCallback) {
        mockSessionHandle.onExitCallback(0);
      }

      // Event buffer should still have events
      const buffer = handler.getEventBuffer();
      expect(buffer.getEventCount('test-session')).toBe(1);
    });
  });
});
