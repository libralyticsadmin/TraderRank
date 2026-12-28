import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MetaApiClient } from '../src/workers/metaApiClient.js';

const TOKEN = 'live_token_1234567890abcdef';

describe('MetaApi account list — cached, single-flight, strict on failure', () => {
  beforeEach(() => vi.unstubAllGlobals());
  afterEach(() => vi.unstubAllGlobals());

  it('serves repeated lookups from one list call within the TTL', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (u: string, init?: RequestInit) => {
      calls.push(`${init?.method || 'GET'} ${u}`);
      return new Response(JSON.stringify([{ _id: 'a1', login: '111111', server: 'S-1', state: 'DEPLOYED', connectionStatus: 'CONNECTED' }]), { status: 200 });
    }));
    const client = new MetaApiClient(TOKEN);
    await Promise.all([client.createOrGetAccount('S-1', '111111', 'pw'), client.createOrGetAccount('S-1', '111111', 'pw')]);
    await client.createOrGetAccount('S-1', '111111', 'pw');
    expect(calls.filter(c => c.startsWith('GET') && c.endsWith('/users/current/accounts'))).toHaveLength(1);
  });

  it('keeps concurrent Live2 lookups separate by platform', async () => {
    const server = 'LirunexLimited-Live2';
    const accounts = ['mt5', 'mt4'].map(platform => ({
      _id: platform, platform, login: '111111', server, state: 'DEPLOYED', connectionStatus: 'CONNECTED',
    }));
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(accounts)));
    const client = new MetaApiClient(TOKEN);
    const results = await Promise.all([
      client.createOrGetAccount(server, '111111', 'pw', 'MT4'),
      client.createOrGetAccount(server, '111111', 'pw', 'MT5'),
    ]);
    expect(results.map(r => r.id)).toEqual(['mt4', 'mt5']);
  });

  it('does not update or provision an account on a platform conflict', async () => {
    const server = 'LirunexLimited-Live2';
    const fetchMock = vi.fn(async () => Response.json([{ _id: 'a', platform: 'mt5', login: '111111', server }]));
    vi.stubGlobal('fetch', fetchMock);
    const client = new MetaApiClient(TOKEN);
    await expect(client.createOrGetAccount(server, '111111', 'pw', 'MT4')).rejects.toThrow(/different platform/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('never creates a (paid) account when the list call fails', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (u: string, init?: RequestInit) => {
      calls.push(`${init?.method || 'GET'} ${u}`);
      return new Response('{}', { status: 503 });
    }));
    const client = new MetaApiClient(TOKEN);
    await expect(client.createOrGetAccount('S-1', '222222', 'pw')).rejects.toThrow(/account list failed \(503\)/);
    expect(calls.some(c => c.startsWith('POST'))).toBe(false);
  });
});
