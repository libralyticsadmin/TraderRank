import { S3Client } from '@aws-sdk/client-s3';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { R2StorageService } from '../src/services/r2StorageService.js';

describe('Cloudflare R2 Storage Service', () => {
  let storageRoot: string;

  beforeEach(() => {
    storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'traderrank-r2-'));
    vi.spyOn(os, 'tmpdir').mockReturnValue(storageRoot);
    vi.stubEnv('R2_ACCESS_KEY_ID', 'test_key');
    vi.stubEnv('R2_SECRET_ACCESS_KEY', 'test_secret');
    vi.stubEnv('R2_ENDPOINT', 'https://r2.test');
    vi.stubEnv('R2_BUCKET_NAME', undefined);
    vi.spyOn(S3Client.prototype, 'send').mockRejectedValue(new Error('R2 unavailable'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    fs.rmSync(storageRoot, { recursive: true, force: true });
  });

  it('initializes with default credentials and marks configured', () => {
    const service = new R2StorageService();
    expect(service.isConfigured()).toBe(true);
    expect(service.getBucketName()).toBe('traderrank-data');
    vi.stubEnv('R2_BUCKET_NAME', 'fixture-bucket');
    expect(new R2StorageService().getBucketName()).toBe('fixture-bucket');
  });

  it('reports cloud storage and the remote ETag on successful upload', async () => {
    vi.mocked(S3Client.prototype.send).mockImplementationOnce(async () => ({ ETag: 'fixture-etag' }));
    const result = await new R2StorageService().uploadJson('test/cloud.json', { ok: true });
    expect(result).toMatchObject({ storage: 'R2_CLOUD', etag: 'fixture-etag' });
  });

  it('persists JSON locally if the remote bucket is unavailable', async () => {
    const service = new R2StorageService();
    const testPayload = {
      tournament: 'weekly_sprint_01',
      leaders: [{ rank: 1, trader: 'ApexTrader_FX', pips: 142.5 }],
    };

    const uploadRes = await service.uploadJson('test/test_snapshot.json', testPayload);
    expect(uploadRes.key).toBe('test/test_snapshot.json');
    expect(uploadRes.sizeBytes).toBeGreaterThan(0);
    expect(uploadRes.storage).toBe('LOCAL_FALLBACK');

    const retrieved = await service.getJson<typeof testPayload>('test/test_snapshot.json');
    expect(retrieved).not.toBeNull();
    expect(retrieved?.tournament).toBe('weekly_sprint_01');
    expect(retrieved?.leaders[0].trader).toBe('ApexTrader_FX');
  });

  it('generates structured leaderboard snapshot metadata', async () => {
    const service = new R2StorageService();
    const standings = [
      { rank: 1, userId: 'usr_01', netPips: 88.4 },
      { rank: 2, userId: 'usr_02', netPips: 62.1 },
    ];

    const result = await service.saveLeaderboardSnapshot('tourn_weekly_fx_blitz_01', standings);
    expect(result.key).toContain('leaderboards/tourn_weekly_fx_blitz_01/snapshot_');
    expect(result.sizeBytes).toBeGreaterThan(0);
  });

  it('generates structured trade archive snapshot metadata', async () => {
    const service = new R2StorageService();
    const mockDeals = [
      { dealId: 'deal_01', symbol: 'EURUSD', profitPips: 15.2, type: 'BUY' },
      { dealId: 'deal_02', symbol: 'XAUUSD', profitPips: -4.5, type: 'SELL' },
    ];

    const result = await service.saveTradeArchive('acc_demo_01', mockDeals);
    expect(result.key).toContain('trades/acc_demo_01/deals_');
    expect(result.sizeBytes).toBeGreaterThan(0);
  });

  it('isolates test storage away from production server/data/storage even when DATA_DIR is set', () => {
    const prevDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = '/var/data/traderrank';
    try {
      const service = new R2StorageService();
      const dbPath = path.resolve(service.getLocalDatabasePath());
      const prodPath = path.resolve(process.cwd(), 'data/storage');
      expect(dbPath.startsWith(path.resolve(os.tmpdir()))).toBe(true);
      expect(dbPath).not.toBe(prodPath);
    } finally {
      if (prevDataDir === undefined) {
        delete process.env.DATA_DIR;
      } else {
        process.env.DATA_DIR = prevDataDir;
      }
    }
  });

  it('keeps committed production storage free of test/mock pollution', () => {
    const prodStorageDir = path.resolve(process.cwd(), 'data/storage');
    if (!fs.existsSync(prodStorageDir)) return;

    const forbiddenMarkers = [
      '@test.com',
      'mock_9921048',
      'u_securetrader_',
      'TestChallenger',
      'PersistenceTester',
    ];

    const collectFiles = (dir: string): string[] => {
      const results: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          results.push(...collectFiles(fullPath));
        } else if (entry.isFile() && entry.name.endsWith('.json')) {
          results.push(fullPath);
        }
      }
      return results;
    };

    for (const filePath of collectFiles(prodStorageDir)) {
      const content = fs.readFileSync(filePath, 'utf8');
      for (const marker of forbiddenMarkers) {
        expect(content, `Unexpected test marker "${marker}" in ${filePath}`).not.toContain(marker);
      }
    }
  });

  it('skips remote reads and writes during the circuit cooldown and retries after 30 seconds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const service = new R2StorageService();
    const res1 = await service.uploadJson('test/circuit_probe.json', { ok: true });
    expect(res1.storage).toBe('LOCAL_FALLBACK');

    expect(S3Client.prototype.send).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 29_999);
    const res2 = await service.uploadJson('test/circuit_probe_2.json', { ok: true });
    const readBack = await service.getJson<{ ok: boolean }>('test/circuit_probe_2.json');


    expect(res2.storage).toBe('LOCAL_FALLBACK');
    expect(readBack).toEqual({ ok: true });
    expect(S3Client.prototype.send).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 1);
    await service.uploadJson('test/retry.json', { ok: true });
    expect(S3Client.prototype.send).toHaveBeenCalledTimes(2);
  });

  it('preserves newer local version B across restart when stale R2 version A recovers (TR-04)', async () => {
    const key = 'test/reconcile_ab.json';
    const service1 = new R2StorageService();

    // 1. Write version B locally while R2 upload fails
    const resB = await service1.uploadJson(key, { version: 'B', value: 200 });
    expect(resB.storage).toBe('LOCAL_FALLBACK');
    expect(service1.getPendingReconciliationCount()).toBe(1);

    // 2. Simulate process restart: construct a fresh R2StorageService pointing to same disk dir
    //    R2 has recovered and returns stale version A with a LastModified equal to now (within 1s)
    vi.mocked(S3Client.prototype.send).mockImplementation(async (cmd: any) => {
      if (cmd?.constructor?.name === 'GetObjectCommand') {
        return {
          LastModified: new Date(Date.now() + 500),
          Body: {
            transformToString: async () => JSON.stringify({ version: 'A', value: 100 }),
          },
        } as any;
      }
      return { ETag: 'reconciled-etag' } as any;
    });

    const service2 = new R2StorageService();
    expect(service2.getPendingReconciliationCount()).toBe(1);

    // Both getJson and getJsonStrict MUST return version B and NOT overwrite local disk with A
    const read1 = await service2.getJson<{ version: string; value: number }>(key);
    const read2 = await service2.getJsonStrict<{ version: string; value: number }>(key);
    expect(read1).toEqual({ version: 'B', value: 200 });
    expect(read2).toEqual({ version: 'B', value: 200 });

    // Flushing pending uploads reconciles B to R2 and clears the dirty manifest
    const flushed = await service2.flushPendingUploads(2000);
    expect(flushed.remaining).toBe(0);
    expect(service2.getPendingReconciliationCount()).toBe(0);
  });

  it('throws on simultaneous local disk and cloud failure, and when R2 is unconfigured and local disk fails (TR-04)', async () => {
    const service = new R2StorageService();
    vi.spyOn(fs, 'writeFileSync').mockImplementation(() => {
      throw new Error('ENOSPC: no space left on device');
    });

    await expect(service.uploadJson('test/fail_both.json', { a: 1 })).rejects.toThrow(/Dual storage failure/i);

    // Also when R2 is unconfigured
    vi.stubEnv('R2_ACCESS_KEY_ID', '');
    vi.stubEnv('R2_SECRET_ACCESS_KEY', '');
    vi.stubEnv('R2_ENDPOINT', '');
    const localOnly = new R2StorageService();
    await expect(localOnly.uploadJson('test/fail_local_only.json', { a: 1 })).rejects.toThrow(/Durable storage failure/i);
  });

  it('throws on corrupt local JSON in getJsonStrict rather than returning an empty store (TR-04)', async () => {
    vi.stubEnv('R2_ACCESS_KEY_ID', '');
    vi.stubEnv('R2_SECRET_ACCESS_KEY', '');
    vi.stubEnv('R2_ENDPOINT', '');
    const service = new R2StorageService();
    const corruptPath = path.join(service.getLocalDatabasePath(), 'auth', 'corrupt.json');
    fs.mkdirSync(path.dirname(corruptPath), { recursive: true });
    fs.writeFileSync(corruptPath, '{not valid json', 'utf-8');

    await expect(service.getJsonStrict('auth/corrupt.json')).rejects.toThrow();
  });
});
