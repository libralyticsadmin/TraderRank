import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MetaApiConnectionManager, ConnectionState } from '../src/connector/metaApiConnectionManager.js';

describe('Piece 1: MetaApiConnectionManager Lifecycle & State Machine', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('starts in DISCONNECTED state and transitions to SYNCHRONIZED upon successful connect and sync', async () => {
    const manager = new MetaApiConnectionManager({ initialBackoffMs: 50 });
    const states: ConnectionState[] = [];
    manager.onStateChange(st => states.push(st));

    expect(manager.getState()).toBe('DISCONNECTED');

    const connectPromise = manager.connect(
      async () => {},
      async () => {}
    );
    await connectPromise;

    expect(manager.getState()).toBe('SYNCHRONIZED');
    expect(states).toEqual(['CONNECTING', 'SYNCHRONIZING', 'SYNCHRONIZED']);

    const metrics = manager.getMetrics();
    expect(metrics.state).toBe('SYNCHRONIZED');
    expect(metrics.reconnectAttempts).toBe(0);
    expect(metrics.lastConnectedAt).not.toBeNull();
  });

  it('handles unexpected disconnect by entering RECONNECTING and backoff loop', async () => {
    const manager = new MetaApiConnectionManager({
      autoReconnect: true,
      maxReconnectAttempts: 3,
      initialBackoffMs: 100,
      backoffMultiplier: 2,
    });

    let connectCount = 0;
    const connectFn = vi.fn().mockImplementation(async () => {
      connectCount++;
    });

    await manager.connect(connectFn);
    expect(manager.getState()).toBe('SYNCHRONIZED');

    // Simulate unexpected socket drop
    manager.handleUnexpectedDisconnect('Network socket dropped', connectFn);
    expect(manager.getState()).toBe('RECONNECTING');

    // Fast forward timer to trigger backoff
    await vi.advanceTimersByTimeAsync(200);

    expect(connectFn).toHaveBeenCalledTimes(2);
    expect(manager.getState()).toBe('SYNCHRONIZED');
  });

  it('marks state as FAILED if max reconnect attempts are exceeded', async () => {
    const manager = new MetaApiConnectionManager({
      autoReconnect: true,
      maxReconnectAttempts: 2,
      initialBackoffMs: 50,
      backoffMultiplier: 1.5,
    });

    const failingConnect = vi.fn().mockRejectedValue(new Error('Connection refused'));

    const connectPromise = manager.connect(failingConnect);
    // Should catch in retry
    await vi.advanceTimersByTimeAsync(1000);
    try {
      await connectPromise;
    } catch {}

    expect(manager.getState()).toBe('FAILED');
    expect(manager.getMetrics().lastError).toContain('Max reconnect attempts');
  });

  it('never fabricates ping latency when unmeasured, and records real measured latency when pingFn is provided (TR-07)', async () => {
    const unmeasured = new MetaApiConnectionManager({ heartbeatIntervalMs: 1000 });
    await unmeasured.connect(async () => {});

    await vi.advanceTimersByTimeAsync(2500);
    expect(unmeasured.getMetrics().lastPingLatencyMs).toBeNull();
    await unmeasured.disconnect();

    const measured = new MetaApiConnectionManager({
      heartbeatIntervalMs: 1000,
      pingFn: async () => {
        await new Promise(resolve => setTimeout(resolve, 25));
      },
    });
    await measured.connect(async () => {});
    await vi.advanceTimersByTimeAsync(1100);
    const metrics = measured.getMetrics();
    expect(metrics.lastPingLatencyMs).not.toBeNull();
    expect(metrics.lastPingLatencyMs).toBeGreaterThanOrEqual(20);

    await measured.disconnect();
    expect(measured.getState()).toBe('DISCONNECTED');
  });

  it('keeps disconnect final even when an in-flight connectFn or syncFn resolves later (TR-07)', async () => {
    const manager = new MetaApiConnectionManager({ autoReconnect: true, syncTimeoutMs: 5000 });
    let resolveConnect!: () => void;
    const connectPromise = manager.connect(
      () => new Promise<void>(resolve => { resolveConnect = resolve; }),
      async () => {}
    );

    expect(manager.getState()).toBe('CONNECTING');
    await manager.disconnect();
    expect(manager.getState()).toBe('DISCONNECTED');

    // Late resolution of the superseded connectFn must NOT transition back to SYNCHRONIZED
    resolveConnect();
    await connectPromise;
    expect(manager.getState()).toBe('DISCONNECTED');
  });

  it('clears sync timeout when synchronization succeeds and avoids overlapping reconnects on duplicate disconnects (TR-07)', async () => {
    const manager = new MetaApiConnectionManager({
      autoReconnect: true,
      maxReconnectAttempts: 3,
      initialBackoffMs: 200,
      syncTimeoutMs: 5000,
    });

    const connectFn = vi.fn().mockResolvedValue(undefined);
    await manager.connect(connectFn, async () => {});
    expect(manager.getState()).toBe('SYNCHRONIZED');
    expect(vi.getTimerCount()).toBe(0);

    // Duplicate disconnect notifications while already RECONNECTING must not spawn overlapping timers
    manager.handleUnexpectedDisconnect('drop-1', connectFn);
    manager.handleUnexpectedDisconnect('drop-2', connectFn);
    expect(manager.getState()).toBe('RECONNECTING');
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(400);
    expect(connectFn).toHaveBeenCalledTimes(2);
    expect(manager.getState()).toBe('SYNCHRONIZED');
    await manager.disconnect();
  });
});
