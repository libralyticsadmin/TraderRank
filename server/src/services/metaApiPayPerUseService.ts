/**
 * MetaApi Pay-Per-Use Cost Optimization Service
 *
 * MetaApi London `cloud-g2` economics:
 *   - Running cost: $0.0126 / hour (~$9.07 / month per 24/7 account)
 *   - Deployment fee: $0.0756 / deploy (= 6 hours of running cost)
 *
 * Therefore, undeploying an account saves money whenever it stays asleep > 6 hours:
 *   1. Weekend Forex Market Sleep (Fri 22:05 UTC -> Sun 21:55 UTC, ~48h):
 *      Auto-undeploys accounts with 0 open positions (saves ~$0.53/wk per trader).
 *      Auto-wakes weekend-slept accounts at Sun 21:55 UTC before Asian open.
 *   2. Idle Inactivity Auto-Sleep (default 24h, configurable via METAAPI_IDLE_SLEEP_HOURS):
 *      Auto-undeploys accounts with 0 open positions and no trades/sync/login activity
 *      for >= idleSleepHours, dropping idle trader cost to $0.00/hr while preserving
 *      their verified R2 leaderboard stats & trade history.
 *   3. On-Demand Wake:
 *      Automatically wakes sleeping accounts when the owner logs in or clicks Sync Live.
 *   4. Anti-Thrash Cooldown (6h):
 *      Never undeploys an account that was deployed/woken within the last 6 hours.
 */

import { TradingAccount } from '../../../shared/src/types.js';
import { MetaApiClient } from '../workers/metaApiClient.js';
import { AccountConnectorService } from '../connector/accountConnector.js';
import { r2Storage } from './r2StorageService.js';

export type HibernationReason = 'WEEKEND_MARKET_CLOSED' | 'IDLE_COST_SAVING' | 'MANUAL';

export interface AccountHibernationRecord {
  accountId: string;
  metaApiAccountId: string;
  userId: string;
  accountNumber: string;
  hibernated: boolean;
  hibernatedAt?: string;
  hibernatedReason?: HibernationReason;
  lastActivityAt: number;
  lastWokenAt: number;
}

export interface PayPerUseCostSummary {
  enabled: boolean;
  idleSleepHours: number;
  weekendSleepEnabled: boolean;
  isWeekendWindow: boolean;
  deployedCount: number;
  sleepingCount: number;
  estimatedHourlyUsd: number;
  estimatedMonthlyUsd: number;
  estimatedMonthlySavingsUsd: number;
  checkedAt: string | null;
}

const STORAGE_KEY = 'metaapi/hibernation_state.json';
const HOURLY_RATE_USD = 0.0126; // MetaApi London cloud-g2 high reliability
const HOURS_PER_MONTH = 720;
const MIN_DEPLOY_HOLD_MS = 6 * 60 * 60 * 1000; // 6 hours (= 1 deploy fee break-even)

export class MetaApiPayPerUseService {
  private static instance: MetaApiPayPerUseService;

  private records = new Map<string, AccountHibernationRecord>(); // keyed by accountId
  private metaIdToAccountId = new Map<string, string>();
  private metaApi = new MetaApiClient();
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private lastCheckedAt: string | null = null;
  private loadPromise: Promise<void> | null = null;
  private persistQueue: Promise<void> = Promise.resolve();

  public static readonly INTERVAL_MS = 15 * 60 * 1000; // Check every 15 minutes

  public static getInstance(): MetaApiPayPerUseService {
    if (!MetaApiPayPerUseService.instance) {
      MetaApiPayPerUseService.instance = new MetaApiPayPerUseService();
    }
    return MetaApiPayPerUseService.instance;
  }

  private constructor() {
    this.loadPromise = this.loadStateFromR2().catch(() => {});
  }

  /** Test hook. */
  public setMetaApiClient(client: MetaApiClient): void {
    this.metaApi = client;
  }

  /** Test hook. */
  public reset(): void {
    this.stop();
    this.records.clear();
    this.metaIdToAccountId.clear();
    this.lastCheckedAt = null;
    this.running = false;
  }

  public isEnabled(): boolean {
    return process.env.METAAPI_PAY_PER_USE !== 'false';
  }

  public isWeekendSleepEnabled(): boolean {
    return process.env.METAAPI_WEEKEND_SLEEP !== 'false';
  }

  public getIdleSleepHours(): number {
    const raw = Number(process.env.METAAPI_IDLE_SLEEP_HOURS);
    if (Number.isFinite(raw) && raw >= 8) return raw; // minimum 8h (> 6h deploy break-even)
    return 24; // default 24 hours of inactivity
  }

  /**
   * Forex weekend market closure window:
   * Friday 22:05 UTC -> Sunday 21:55 UTC (~47h 50m).
   */
  public static isForexWeekendWindow(nowMs: number = Date.now()): boolean {
    const d = new Date(nowMs);
    const day = d.getUTCDay(); // 0=Sun, 5=Fri, 6=Sat
    const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
    if (day === 6) return true; // All Saturday UTC
    if (day === 5 && mins >= 22 * 60 + 5) return true; // Fri >= 22:05 UTC
    if (day === 0 && mins < 21 * 60 + 55) return true; // Sun < 21:55 UTC
    return false;
  }

  public async ensureLoaded(): Promise<void> {
    if (!this.loadPromise) {
      this.loadPromise = this.loadStateFromR2().catch(() => {});
    }
    await this.loadPromise;
  }

  private async loadStateFromR2(): Promise<void> {
    try {
      const saved = await r2Storage.getJson<Record<string, AccountHibernationRecord>>(STORAGE_KEY);
      if (saved && typeof saved === 'object') {
        for (const [accId, rec] of Object.entries(saved)) {
          if (rec && rec.accountId && rec.metaApiAccountId) {
            this.records.set(accId, rec);
            this.metaIdToAccountId.set(rec.metaApiAccountId, accId);
          }
        }
      }
    } catch (err) {
      console.warn('[PayPerUse] Could not load hibernation state from R2:', err instanceof Error ? err.message : String(err));
    }
  }

  private persistStateToR2(): Promise<void> {
    if (process.env.VITEST) return Promise.resolve();
    const run = this.persistQueue.then(async () => {
      const obj: Record<string, AccountHibernationRecord> = {};
      for (const [k, v] of this.records.entries()) {
        obj[k] = v;
      }
      await r2Storage.uploadJson(STORAGE_KEY, obj, { 'x-traderrank-type': 'metaapi_hibernation' });
    });
    this.persistQueue = run.catch(() => {});
    return run;
  }

  public start(): void {
    if (this.timer || !this.isEnabled() || !this.metaApi.hasToken()) return;
    // Wait 3 minutes after startup so initial cloud sync & deal backfill complete first
    const first = setTimeout(() => this.evaluateAll().catch(() => {}), 3 * 60 * 1000);
    first.unref?.();
    this.timer = setInterval(
      () => this.evaluateAll().catch(err => console.warn('[PayPerUse] Evaluation failed:', err)),
      MetaApiPayPerUseService.INTERVAL_MS
    );
    this.timer.unref?.();
    console.log(
      `[PayPerUse] MetaApi cost optimizer active (idleSleep=${this.getIdleSleepHours()}h, weekendSleep=${this.isWeekendSleepEnabled()})`
    );
  }

  public stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  public getRecord(accountId?: string, metaApiAccountId?: string): AccountHibernationRecord | null {
    if (accountId && this.records.has(accountId)) {
      return this.records.get(accountId)!;
    }
    if (metaApiAccountId) {
      const mapped = this.metaIdToAccountId.get(metaApiAccountId);
      if (mapped && this.records.has(mapped)) {
        return this.records.get(mapped)!;
      }
    }
    return null;
  }

  public isHibernated(accountId?: string, metaApiAccountId?: string): boolean {
    const rec = this.getRecord(accountId, metaApiAccountId);
    return Boolean(rec?.hibernated);
  }

  public touchAccountActivity(account: Pick<TradingAccount, 'id' | 'metaApiAccountId' | 'userId' | 'accountNumber'>, activityMs = Date.now()): void {
    if (!account.id || !account.metaApiAccountId || account.metaApiAccountId.startsWith('mock_')) return;
    const existing = this.records.get(account.id);
    if (existing) {
      existing.lastActivityAt = Math.max(existing.lastActivityAt, activityMs);
      existing.metaApiAccountId = account.metaApiAccountId;
      this.metaIdToAccountId.set(account.metaApiAccountId, account.id);
    } else {
      const now = Date.now();
      this.records.set(account.id, {
        accountId: account.id,
        metaApiAccountId: account.metaApiAccountId,
        userId: account.userId,
        accountNumber: account.accountNumber,
        hibernated: false,
        lastActivityAt: Math.max(activityMs, now),
        lastWokenAt: now,
      });
      this.metaIdToAccountId.set(account.metaApiAccountId, account.id);
    }
  }

  /**
   * Puts an account into Eco-Sleep (undeploys MetaApi container -> $0/hr).
   */
  public async sleepAccount(acc: TradingAccount, reason: HibernationReason, nowMs = Date.now()): Promise<boolean> {
    if (!acc.metaApiAccountId || acc.metaApiAccountId.startsWith('mock_')) return false;
    const ok = await this.metaApi.undeployAccount(acc.metaApiAccountId);
    if (!ok) return false;

    const nowIso = new Date(nowMs).toISOString();
    const existing = this.records.get(acc.id);
    const rec: AccountHibernationRecord = {
      accountId: acc.id,
      metaApiAccountId: acc.metaApiAccountId,
      userId: acc.userId,
      accountNumber: acc.accountNumber,
      hibernated: true,
      hibernatedAt: nowIso,
      hibernatedReason: reason,
      lastActivityAt: existing?.lastActivityAt ?? nowMs,
      lastWokenAt: existing?.lastWokenAt ?? nowMs,
    };
    this.records.set(acc.id, rec);
    this.metaIdToAccountId.set(acc.metaApiAccountId, acc.id);

    acc.hibernated = true;
    acc.hibernatedAt = nowIso;
    acc.hibernatedReason = reason;
    acc.connectionStatus = 'CONNECTED';
    acc.lastError = undefined;
    acc.disconnectedSince = undefined;

    this.metaApi.invalidateAccountListCache();
    await this.persistStateToR2();
    console.log(`[PayPerUse] Put account ${acc.id} (${acc.accountNumber}) into Eco-Sleep (${reason})`);
    return true;
  }

  /**
   * Wakes a sleeping account on demand (deploys MetaApi container + resets idle timer).
   */
  public async wakeAccount(accountId: string, nowMs = Date.now()): Promise<{ woken: boolean; alreadyAwake: boolean }> {
    await this.ensureLoaded();
    const connector = AccountConnectorService.getInstance();
    const acc = connector.getAccount(accountId);
    const rec = this.getRecord(accountId, acc?.metaApiAccountId);
    const metaId = acc?.metaApiAccountId || rec?.metaApiAccountId;
    if (!metaId || metaId.startsWith('mock_')) {
      return { woken: false, alreadyAwake: true };
    }

    const wasHibernated = Boolean(rec?.hibernated || acc?.hibernated);
    if (!wasHibernated) {
      if (acc) this.touchAccountActivity(acc, nowMs);
      return { woken: false, alreadyAwake: true };
    }

    const ok = await this.metaApi.deployAccount(metaId);
    if (!ok) {
      return { woken: false, alreadyAwake: false };
    }

    const updatedRec: AccountHibernationRecord = {
      accountId: acc?.id || rec?.accountId || accountId,
      metaApiAccountId: metaId,
      userId: acc?.userId || rec?.userId || '',
      accountNumber: acc?.accountNumber || rec?.accountNumber || '',
      hibernated: false,
      hibernatedAt: undefined,
      hibernatedReason: undefined,
      lastActivityAt: nowMs,
      lastWokenAt: nowMs,
    };
    this.records.set(updatedRec.accountId, updatedRec);
    this.metaIdToAccountId.set(metaId, updatedRec.accountId);

    if (acc) {
      acc.hibernated = false;
      acc.hibernatedAt = undefined;
      acc.hibernatedReason = undefined;
      acc.connectionStatus = 'SYNCING';
      acc.lastError = undefined;
    }

    this.metaApi.invalidateAccountListCache();
    await this.persistStateToR2();
    console.log(`[PayPerUse] Woke account ${updatedRec.accountId} (${updatedRec.accountNumber}) on demand`);
    return { woken: true, alreadyAwake: false };
  }

  /**
   * Wakes all sleeping accounts owned by a user (called on login).
   */
  public async wakeAccountsForUser(userId: string, nowMs = Date.now()): Promise<number> {
    await this.ensureLoaded();
    const connector = AccountConnectorService.getInstance();
    const owned = connector.getAccounts(userId);
    let wokenCount = 0;
    for (const acc of owned) {
      if (acc.metaApiAccountId && this.isHibernated(acc.id, acc.metaApiAccountId)) {
        const res = await this.wakeAccount(acc.id, nowMs).catch(() => ({ woken: false, alreadyAwake: false }));
        if (res.woken) wokenCount++;
      } else {
        this.touchAccountActivity(acc, nowMs);
      }
    }
    return wokenCount;
  }

  /**
   * Runs one full cost-optimization evaluation across all owned MetaApi accounts.
   */
  public async evaluateAll(nowMs: number = Date.now()): Promise<{ slept: number; woken: number }> {
    if (!this.isEnabled() || this.running) return { slept: 0, woken: 0 };
    await this.ensureLoaded();
    this.running = true;
    let slept = 0;
    let woken = 0;

    try {
      const connector = AccountConnectorService.getInstance();
      const accounts = connector
        .getAllAccountRecords()
        .filter(a => a.metaApiAccountId && !a.metaApiAccountId.startsWith('mock_') && a.userId);

      const isWeekend = this.isWeekendSleepEnabled() && MetaApiPayPerUseService.isForexWeekendWindow(nowMs);
      const idleSleepMs = this.getIdleSleepHours() * 60 * 60 * 1000;

      for (const acc of accounts) {
        let rec = this.getRecord(acc.id, acc.metaApiAccountId);
        if (!rec) {
          // Initialize record using last trade / sync timestamp
          const trades = connector.getAccountTrades(acc.id);
          const latestTradeMs = trades.reduce((max, t) => {
            const ts = Date.parse(t.closeTime || t.openTime || '');
            return Number.isFinite(ts) ? Math.max(max, ts) : max;
          }, 0);
          rec = {
            accountId: acc.id,
            metaApiAccountId: acc.metaApiAccountId!,
            userId: acc.userId,
            accountNumber: acc.accountNumber,
            hibernated: Boolean(acc.hibernated),
            hibernatedAt: acc.hibernatedAt,
            hibernatedReason: acc.hibernatedReason,
            lastActivityAt: Math.max(latestTradeMs, Date.parse(acc.createdAt || '') || nowMs),
            lastWokenAt: Date.parse(acc.createdAt || '') || nowMs,
          };
          this.records.set(acc.id, rec);
          this.metaIdToAccountId.set(acc.metaApiAccountId!, acc.id);
        }

        // Case A: Currently sleeping -> wake automatically when Forex weekend ends (for weekend-slept accounts only)
        if (rec.hibernated) {
          if (!isWeekend && rec.hibernatedReason === 'WEEKEND_MARKET_CLOSED') {
            const res = await this.wakeAccount(acc.id, nowMs);
            if (res.woken) woken++;
          }
          continue;
        }

        // Anti-thrash guard: never undeploy an account deployed/woken within the last 6 hours
        if (nowMs - rec.lastWokenAt < MIN_DEPLOY_HOLD_MS) {
          continue;
        }

        // Never sleep an account with active open positions (protects active trades & weekend crypto)
        const openPositions = await connector.getActivePositions(acc.id).catch(() => []);
        if (openPositions.length > 0) {
          rec.lastActivityAt = Math.max(rec.lastActivityAt, nowMs);
          continue;
        }

        // Refresh lastActivityAt from latest synced closed trade
        const trades = connector.getAccountTrades(acc.id);
        const latestTradeMs = trades.reduce((max, t) => {
          const ts = Date.parse(t.closeTime || t.openTime || '');
          return Number.isFinite(ts) ? Math.max(max, ts) : max;
        }, 0);
        if (latestTradeMs > rec.lastActivityAt) {
          rec.lastActivityAt = latestTradeMs;
        }

        // Case B: Forex Weekend Market Closure -> Eco-Sleep
        if (isWeekend) {
          const ok = await this.sleepAccount(acc, 'WEEKEND_MARKET_CLOSED', nowMs);
          if (ok) slept++;
          continue;
        }

        // Case C: Idle Inactivity >= idleSleepHours -> Eco-Sleep
        if (nowMs - rec.lastActivityAt >= idleSleepMs) {
          const ok = await this.sleepAccount(acc, 'IDLE_COST_SAVING', nowMs);
          if (ok) slept++;
        }
      }

      this.lastCheckedAt = new Date(nowMs).toISOString();
      return { slept, woken };
    } finally {
      this.running = false;
    }
  }

  public getCostSummary(nowMs: number = Date.now()): PayPerUseCostSummary {
    const connector = AccountConnectorService.getInstance();
    const accounts = connector
      .getAllAccountRecords()
      .filter(a => a.metaApiAccountId && !a.metaApiAccountId.startsWith('mock_') && a.userId);

    let sleepingCount = 0;
    let deployedCount = 0;
    for (const acc of accounts) {
      if (this.isHibernated(acc.id, acc.metaApiAccountId)) {
        sleepingCount++;
      } else {
        deployedCount++;
      }
    }

    const estimatedHourlyUsd = Number((deployedCount * HOURLY_RATE_USD).toFixed(4));
    const estimatedMonthlyUsd = Number((deployedCount * HOURLY_RATE_USD * HOURS_PER_MONTH).toFixed(2));
    const estimatedMonthlySavingsUsd = Number((sleepingCount * HOURLY_RATE_USD * HOURS_PER_MONTH).toFixed(2));

    return {
      enabled: this.isEnabled(),
      idleSleepHours: this.getIdleSleepHours(),
      weekendSleepEnabled: this.isWeekendSleepEnabled(),
      isWeekendWindow: MetaApiPayPerUseService.isForexWeekendWindow(nowMs),
      deployedCount,
      sleepingCount,
      estimatedHourlyUsd,
      estimatedMonthlyUsd,
      estimatedMonthlySavingsUsd,
      checkedAt: this.lastCheckedAt,
    };
  }
}

export const metaApiPayPerUseService = MetaApiPayPerUseService.getInstance();
