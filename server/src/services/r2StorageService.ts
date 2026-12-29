import { S3Client, PutObjectCommand, GetObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import fs from 'fs';
import os from 'os';
import path from 'path';

export interface R2Config {
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucketName: string;
}

export interface R2UploadResult {
  key: string;
  sizeBytes: number;
  etag?: string;
  uploadedAt: string;
  storage: 'R2_CLOUD' | 'LOCAL_FALLBACK';
}

export class R2StorageService {
  private client: S3Client | null = null;
  private config: R2Config;
  private inMemoryFallback = new Map<string, string>();
  private writeQueues = new Map<string, Promise<unknown>>();
  private dirtyKeys = new Set<string>();
  private dirtyMetadata = new Map<string, Record<string, string> | undefined>();
  private r2UnhealthyUntil = 0;
  private flushingDirty = false;
  private localBaseDir: string;

  private static readonly R2_REQUEST_TIMEOUT_MS = 8000;
  private static readonly R2_CIRCUIT_COOLDOWN_MS = 30_000;
  private static readonly DIRTY_MANIFEST_FILE = '.dirty_keys.json';

  private loadDirtyManifest(): void {
    try {
      const manifestPath = path.join(this.localBaseDir, R2StorageService.DIRTY_MANIFEST_FILE);
      if (!fs.existsSync(manifestPath)) return;
      const raw = fs.readFileSync(manifestPath, 'utf-8');
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        for (const k of parsed) {
          if (typeof k === 'string' && k.trim()) this.dirtyKeys.add(k);
        }
      }
    } catch {
      // Ignore corrupt/missing dirty manifest on startup
    }
  }

  private persistDirtyManifest(): void {
    try {
      const manifestPath = path.join(this.localBaseDir, R2StorageService.DIRTY_MANIFEST_FILE);
      if (!fs.existsSync(this.localBaseDir)) {
        fs.mkdirSync(this.localBaseDir, { recursive: true });
      }
      if (this.dirtyKeys.size === 0) {
        if (fs.existsSync(manifestPath)) fs.unlinkSync(manifestPath);
        return;
      }
      const tmpPath = `${manifestPath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(Array.from(this.dirtyKeys)), 'utf-8');
      fs.renameSync(tmpPath, manifestPath);
    } catch {
      // Best-effort manifest persistence; in-memory dirtyKeys still guards the active process
    }
  }

  private markKeyDirty(key: string, metadata?: Record<string, string>): void {
    this.dirtyKeys.add(key);
    this.dirtyMetadata.set(key, metadata);
    this.persistDirtyManifest();
  }

  private clearKeyDirty(key: string): void {
    const had = this.dirtyKeys.delete(key);
    this.dirtyMetadata.delete(key);
    if (had) this.persistDirtyManifest();
  }

  public getPendingReconciliationCount(): number {
    return this.dirtyKeys.size;
  }

  public async flushPendingUploads(timeoutMs = 4000): Promise<{ flushed: number; remaining: number }> {
    const deadline = Date.now() + timeoutMs;
    const activeQueues = Array.from(this.writeQueues.values());
    if (activeQueues.length > 0) {
      await Promise.race([
        Promise.allSettled(activeQueues),
        new Promise<void>(resolve => setTimeout(resolve, Math.max(50, deadline - Date.now()))),
      ]);
    }
    const before = this.dirtyKeys.size;
    if (this.client && before > 0 && Date.now() < deadline) {
      // Allow an explicit flush attempt even if cooldown just elapsed
      if (!this.isR2CircuitOpen()) {
        await Promise.race([
          this.flushDirtyKeysToCloud(),
          new Promise<void>(resolve => setTimeout(resolve, Math.max(50, deadline - Date.now()))),
        ]);
      }
    }
    const remaining = this.dirtyKeys.size;
    return { flushed: Math.max(0, before - remaining), remaining };
  }

  private isR2CircuitOpen(): boolean {
    return Date.now() < this.r2UnhealthyUntil;
  }

  private markR2Failure(key: string, err: unknown): void {
    const wasOpen = this.isR2CircuitOpen();
    this.r2UnhealthyUntil = Date.now() + R2StorageService.R2_CIRCUIT_COOLDOWN_MS;
    if (!wasOpen) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[R2StorageService] R2 unreachable on ${key} (${msg}); failing over to local disk for 30s`);
    }
  }

  private markR2Healthy(): void {
    const wasUnhealthy = this.r2UnhealthyUntil > 0;
    this.r2UnhealthyUntil = 0;
    if (wasUnhealthy && this.dirtyKeys.size > 0 && !this.flushingDirty) {
      this.flushDirtyKeysToCloud().catch(() => {});
    }
  }

  private async flushDirtyKeysToCloud(): Promise<void> {
    if (!this.client || this.flushingDirty || this.dirtyKeys.size === 0) return;
    this.flushingDirty = true;
    try {
      for (const key of Array.from(this.dirtyKeys)) {
        if (this.isR2CircuitOpen()) break;
        const bodyStr = this.inMemoryFallback.get(key) || this.readFromLocalDisk(key);
        if (!bodyStr) {
          this.clearKeyDirty(key);
          continue;
        }
        try {
          await this.performCloudUpload(key, bodyStr, this.dirtyMetadata.get(key));
          this.clearKeyDirty(key);
        } catch {
          break;
        }
      }
    } finally {
      this.flushingDirty = false;
    }
  }

  private guardBodyStream(body: unknown): void {
    const stream = body as { on?: (event: string, listener: (...args: unknown[]) => void) => void } | null | undefined;
    if (stream && typeof stream.on === 'function') {
      stream.on('error', () => {
        // Prevent unhandled stream 'error' events (e.g. aborted ChecksumStream) from crashing Node
      });
    }
  }

  private destroyBodyStream(body: unknown): void {
    this.guardBodyStream(body);
    const stream = body as { destroy?: () => void } | null | undefined;
    try {
      stream?.destroy?.();
    } catch {
      // ignore
    }
  }

  private async readBodyWithTimeout(body: { transformToString: () => Promise<string> }): Promise<string> {
    this.guardBodyStream(body);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        body.transformToString(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            this.destroyBodyStream(body);
            reject(new Error(`R2 body read timed out after ${R2StorageService.R2_REQUEST_TIMEOUT_MS}ms`));
          }, R2StorageService.R2_REQUEST_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  constructor(customConfig?: Partial<R2Config>) {
    const endpoint = customConfig?.endpoint || process.env.R2_ENDPOINT || '';
    const accessKeyId = customConfig?.accessKeyId || process.env.R2_ACCESS_KEY_ID || '';
    const secretAccessKey = customConfig?.secretAccessKey || process.env.R2_SECRET_ACCESS_KEY || '';
    const bucketName = customConfig?.bucketName || process.env.R2_BUCKET_NAME || 'traderrank-data';

    this.config = {
      endpoint,
      accessKeyId,
      secretAccessKey,
      bucketName,
    };

    // Isolate test runs in /tmp so tests never pollute production server/data/storage
    const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === 'test');
    const rootServerData = path.resolve(process.cwd(), 'server/data/storage');
    const cwdData = path.resolve(process.cwd(), 'data/storage');
    this.localBaseDir = isTestEnv
      ? path.resolve(os.tmpdir(), 'traderrank-test-storage')
      : process.env.DATA_DIR ||
        (fs.existsSync(rootServerData) ? rootServerData : cwdData);
    try {
      if (!fs.existsSync(this.localBaseDir)) {
        fs.mkdirSync(this.localBaseDir, { recursive: true });
      }
      const seedSourceDir = fs.existsSync(rootServerData)
        ? rootServerData
        : fs.existsSync(cwdData)
        ? cwdData
        : null;
      if (
        !isTestEnv &&
        process.env.DATA_DIR &&
        seedSourceDir &&
        path.resolve(this.localBaseDir) !== path.resolve(seedSourceDir)
      ) {
        this.seedMissingFromRepo(seedSourceDir, this.localBaseDir);
      }
      this.loadDirtyManifest();
    } catch {
      // ignore
    }

    if (this.config.accessKeyId && this.config.secretAccessKey && this.config.endpoint) {
      this.client = new S3Client({
        region: 'auto',
        endpoint: this.config.endpoint,
        credentials: {
          accessKeyId: this.config.accessKeyId,
          secretAccessKey: this.config.secretAccessKey,
        },
        maxAttempts: 1,
        // Cloudflare R2 compatibility: disable AWS SDK v3.729+ automatic CRC32 ChecksumStream
        // which emits unhandled 'error' events when streams are aborted or skipped.
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
      });
    }
  }

  public isConfigured(): boolean {
    return Boolean(this.client && this.config.accessKeyId && this.config.secretAccessKey);
  }

  /**
   * Seed initial repo-tracked JSON files onto a freshly mounted persistent disk
   * without overwriting any existing runtime files.
   */
  private seedMissingFromRepo(srcDir: string, destDir: string): void {
    const entries = fs.readdirSync(srcDir, { withFileTypes: true });
    for (const entry of entries) {
      const srcPath = path.join(srcDir, entry.name);
      const destPath = path.join(destDir, entry.name);
      if (entry.isDirectory()) {
        if (!fs.existsSync(destPath)) {
          fs.mkdirSync(destPath, { recursive: true });
        }
        this.seedMissingFromRepo(srcPath, destPath);
      } else if (entry.isFile() && !fs.existsSync(destPath)) {
        fs.copyFileSync(srcPath, destPath);
      }
    }
  }

  public getBucketName(): string {
    return this.config.bucketName;
  }

  public getLocalDatabasePath(): string {
    return this.localBaseDir;
  }

  public isLocalDiskWritable(): boolean {
    try {
      if (!fs.existsSync(this.localBaseDir)) {
        fs.mkdirSync(this.localBaseDir, { recursive: true });
      }
      const testFile = path.join(this.localBaseDir, `.health_probe_${process.pid}`);
      fs.writeFileSync(testFile, 'ok', 'utf-8');
      fs.unlinkSync(testFile);
      return true;
    } catch {
      return false;
    }
  }

  private getLocalFilePath(key: string): string {
    const safeKey = key.replace(/\.\./g, '').replace(/^\/+/, '');
    return path.join(this.localBaseDir, safeKey);
  }

  private saveToLocalDisk(key: string, dataStr: string): void {
    const filePath = this.getLocalFilePath(key);
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, dataStr, 'utf-8');
    fs.renameSync(tmpPath, filePath);
  }

  private readFromLocalDisk(key: string): string | null {
    try {
      const filePath = this.getLocalFilePath(key);
      if (fs.existsSync(filePath)) {
        return fs.readFileSync(filePath, 'utf-8');
      }
    } catch (err) {
      console.warn(`[R2StorageService] Local disk read warning for ${key}:`, err);
    }
    return null;
  }

  public async testConnection(): Promise<{ ok: boolean; message: string; latencyMs: number; storage: string; localDatabaseDir: string }> {
    const start = Date.now();
    const localDatabaseDir = this.localBaseDir;

    if (!this.client) {
      return {
        ok: false,
        message: 'R2 credentials not configured, operating on persistent local disk database',
        latencyMs: 0,
        storage: 'LOCAL_FALLBACK',
        localDatabaseDir,
      };
    }

    try {
      const cmd = new ListObjectsV2Command({
        Bucket: this.config.bucketName,
        MaxKeys: 1,
      });
      await this.client.send(cmd, { abortSignal: AbortSignal.timeout(R2StorageService.R2_REQUEST_TIMEOUT_MS) });
      this.markR2Healthy();
      return {
        ok: true,
        message: `Connected to Cloudflare R2 bucket: ${this.config.bucketName}`,
        latencyMs: Date.now() - start,
        storage: 'R2_CLOUD',
        localDatabaseDir,
      };
    } catch (err: unknown) {
      this.markR2Failure('testConnection', err);
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        message: `R2 Ping Result: ${msg} (Persisting safely to local disk database)`,
        latencyMs: Date.now() - start,
        storage: 'LOCAL_FALLBACK',
        localDatabaseDir,
      };
    }
  }

  public async uploadJson(
    key: string,
    data: unknown,
    metadata?: Record<string, string>
  ): Promise<R2UploadResult> {
    const bodyStr = JSON.stringify(data, null, 2);
    let localSaved = false;
    let localError: Error | null = null;
    try {
      this.saveToLocalDisk(key, bodyStr);
      this.inMemoryFallback.set(key, bodyStr);
      localSaved = true;
      if (this.client) {
        this.markKeyDirty(key, metadata);
      }
    } catch (err) {
      localError = err instanceof Error ? err : new Error(String(err));
      console.warn(`[R2StorageService] Local disk write failed for ${key}:`, err);
    }

    if (!this.client && !localSaved) {
      throw new Error(
        `Durable storage failure for ${key}: R2 is not configured and local disk write failed (${localError?.message || 'unknown error'})`
      );
    }

    // 2. Serialize async R2 cloud uploads per key
    const prev = this.writeQueues.get(key) || Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        try {
          const res = await this.performCloudUpload(key, bodyStr, metadata);
          if (res.storage === 'R2_CLOUD') {
            this.clearKeyDirty(key);
          }
          return res;
        } catch (cloudErr) {
          if (!localSaved) {
            throw new Error(`Dual storage failure for ${key}: cloud upload failed (${cloudErr instanceof Error ? cloudErr.message : String(cloudErr)}) and local write failed (${localError?.message || 'unknown error'})`);
          }
          return {
            key,
            sizeBytes: Buffer.byteLength(bodyStr, 'utf-8'),
            uploadedAt: new Date().toISOString(),
            storage: 'LOCAL_FALLBACK' as const,
          };
        }
      });
    this.writeQueues.set(key, next);
    return next;
  }

  private async performCloudUpload(
    key: string,
    bodyStr: string,
    metadata?: Record<string, string>
  ): Promise<R2UploadResult> {
    const sizeBytes = Buffer.byteLength(bodyStr, 'utf-8');
    const uploadedAt = new Date().toISOString();

    // Sync to Cloudflare R2 Cloud (strict 5s timeout + circuit breaker so auth never hangs)
    if (this.client) {
      if (this.isR2CircuitOpen()) {
        throw new Error('R2 circuit open (cooling down after timeout)');
      }
      const cmd = new PutObjectCommand({
        Bucket: this.config.bucketName,
        Key: key,
        Body: bodyStr,
        ContentType: 'application/json',
        Metadata: metadata,
      });
      try {
        const res = await this.client.send(cmd, {
          abortSignal: AbortSignal.timeout(R2StorageService.R2_REQUEST_TIMEOUT_MS),
        });
        this.markR2Healthy();
        return {
          key,
          sizeBytes,
          etag: res.ETag,
          uploadedAt,
          storage: 'R2_CLOUD',
        };
      } catch (err) {
        this.markR2Failure(key, err);
        throw err;
      }
    }

    return {
      key,
      sizeBytes,
      uploadedAt,
      storage: 'LOCAL_FALLBACK',
    };
  }

  public async getJson<T>(key: string): Promise<T | null> {
    const localFilePath = this.getLocalFilePath(key);
    let localMtime = 0;
    try {
      if (fs.existsSync(localFilePath)) {
        localMtime = fs.statSync(localFilePath).mtimeMs;
      }
    } catch {}

    // 1. Try Cloudflare R2 first (strict 5s timeout; skip immediately if circuit is open)
    if (this.client && !this.isR2CircuitOpen()) {
      try {
        const cmd = new GetObjectCommand({
          Bucket: this.config.bucketName,
          Key: key,
        });
        const res = await this.client.send(cmd, {
          abortSignal: AbortSignal.timeout(R2StorageService.R2_REQUEST_TIMEOUT_MS),
        });
        if (res.Body) {
          this.guardBodyStream(res.Body);
          const remoteMtime = res.LastModified ? res.LastModified.getTime() : 0;
          const isLocalNewer = (localMtime > 0 && remoteMtime > 0 && localMtime > remoteMtime + 1000) || this.dirtyKeys.has(key);
          if (isLocalNewer) {
            this.destroyBodyStream(res.Body);
            this.markR2Healthy();
            const diskStr = this.readFromLocalDisk(key);
            if (diskStr) {
              try {
                const parsed = JSON.parse(diskStr) as T;
                this.inMemoryFallback.set(key, diskStr);
                return parsed;
              } catch {}
            }
          }
          const bodyStr = await this.readBodyWithTimeout(res.Body);
          this.markR2Healthy();
          this.saveToLocalDisk(key, bodyStr);
          this.inMemoryFallback.set(key, bodyStr);
          return JSON.parse(bodyStr) as T;
        }
      } catch (err) {
        const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
        const notFound = e?.name === 'NoSuchKey' || e?.Code === 'NoSuchKey' || e?.$metadata?.httpStatusCode === 404;
        if (!notFound) {
          this.markR2Failure(key, err);
        }
        // Fallback to local persistent disk
      }
    }

    // 2. Read from local persistent disk database
    const diskStr = this.readFromLocalDisk(key);
    if (diskStr) {
      this.inMemoryFallback.set(key, diskStr);
      try {
        return JSON.parse(diskStr) as T;
      } catch {
        // Ignore JSON error
      }
    }

    // 3. Fallback to in-memory store
    const fallbackStr = this.inMemoryFallback.get(key);
    if (fallbackStr) {
      try {
        return JSON.parse(fallbackStr) as T;
      } catch {
        return null;
      }
    }
    return null;
  }

  /**
   * Like getJson, but distinguishes "does not exist" (null) from "could not be read" (throws).
   * Use before any read-modify-write of a whole store, so a transient R2/disk failure is never
   * mistaken for an empty store and overwritten.
   */
  public async getJsonStrict<T>(key: string): Promise<T | null> {
    const localFilePath = this.getLocalFilePath(key);
    let localMtime = 0;
    try {
      if (fs.existsSync(localFilePath)) {
        localMtime = fs.statSync(localFilePath).mtimeMs;
      }
    } catch {}

    if (this.client && !this.isR2CircuitOpen()) {
      try {
        const res = await this.client.send(
          new GetObjectCommand({ Bucket: this.config.bucketName, Key: key }),
          { abortSignal: AbortSignal.timeout(R2StorageService.R2_REQUEST_TIMEOUT_MS) }
        );
        if (!res.Body) throw new Error(`R2 returned no body for ${key}`);
        this.guardBodyStream(res.Body);
        const remoteMtime = res.LastModified ? res.LastModified.getTime() : 0;
        const isLocalNewer = (localMtime > 0 && remoteMtime > 0 && localMtime > remoteMtime + 1000) || this.dirtyKeys.has(key);
        if (isLocalNewer && fs.existsSync(localFilePath)) {
          this.destroyBodyStream(res.Body);
          this.markR2Healthy();
          const diskStr = fs.readFileSync(localFilePath, 'utf-8');
          const parsed = JSON.parse(diskStr) as T;
          this.inMemoryFallback.set(key, diskStr);
          return parsed;
        }
        const bodyStr = await this.readBodyWithTimeout(res.Body);
        this.markR2Healthy();
        const parsed = JSON.parse(bodyStr) as T; // throws on corrupt data
        this.saveToLocalDisk(key, bodyStr);
        this.inMemoryFallback.set(key, bodyStr);
        return parsed;
      } catch (err) {
        const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
        const notFound = e?.name === 'NoSuchKey' || e?.Code === 'NoSuchKey' || e?.$metadata?.httpStatusCode === 404;
        if (!notFound) {
          this.markR2Failure(key, err);
          if (fs.existsSync(localFilePath)) {
            const diskStr = fs.readFileSync(localFilePath, 'utf-8');
            const parsed = JSON.parse(diskStr) as T;
            this.inMemoryFallback.set(key, diskStr);
            return parsed;
          }
          throw new Error(`Storage read failed for ${key}: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (fs.existsSync(localFilePath)) {
          const diskStr = fs.readFileSync(localFilePath, 'utf-8');
          const parsed = JSON.parse(diskStr) as T;
          this.inMemoryFallback.set(key, diskStr);
          return parsed;
        }
        return null; // R2 is the source of truth when configured
      }
    }

    if (fs.existsSync(localFilePath)) {
      const diskStr = fs.readFileSync(localFilePath, 'utf-8'); // throws on I/O error
      const parsed = JSON.parse(diskStr) as T; // throws on corrupt data
      this.inMemoryFallback.set(key, diskStr);
      return parsed;
    }
    const mem = this.inMemoryFallback.get(key);
    return mem ? (JSON.parse(mem) as T) : null;
  }

  public async saveLeaderboardSnapshot(tournamentId: string, standings: unknown): Promise<R2UploadResult> {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const key = `leaderboards/${tournamentId}/snapshot_${timestamp}.json`;
    return this.uploadJson(key, {
      tournamentId,
      snapshotTimestamp: new Date().toISOString(),
      standings,
    }, {
      'x-traderrank-type': 'leaderboard_snapshot',
      'x-tournament-id': tournamentId,
    });
  }

  public async saveTradeArchive(accountId: string, deals: unknown[]): Promise<R2UploadResult> {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const key = `trades/${accountId}/deals_${timestamp}.json`;
    return this.uploadJson(key, {
      accountId,
      archiveTimestamp: new Date().toISOString(),
      dealCount: deals.length,
      deals,
    }, {
      'x-traderrank-type': 'trade_archive',
      'x-account-id': accountId,
    });
  }
}

export const r2Storage = new R2StorageService();
