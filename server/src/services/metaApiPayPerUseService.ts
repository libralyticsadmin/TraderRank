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
 *   2. Idle Inactivity Auto-Sleep (default 8h, configurable via METAAPI_IDLE_SLEEP_HOURS):
 *      Auto-undeploys accounts with 0 open positions and no trades/sync/login activity
 *      for >= idleSleepHours, dropping idle trader cost by ~92% ($0.0126/hr -> $0.00105/hr)
 *      while preserving their verified R2 leaderboard stats & trade history.
 *   3. Deployed Account Budget Cap (default 10, configurable via METAAPI_MAX_DEPLOYED_ACCOUNTS):
 *      Guards small-scale / testing budgets by auto-sleeping the oldest idle slot before
 *      allowing new paid deployments beyond the cap.
 *   4. Orphaned Zombie Auto-Sweeper:
 *      Automatically undeploys any DEPLOYED MetaApi container that has no TraderRank owner
 *      record and no active onboarding job (fail-closed if R2 owner map is empty).
 *   5. On-Demand Wake:
 *      Automatically wakes sleeping accounts when the owner logs in or clicks Sync Live.
 *   6. Anti-Thrash Cooldown (6h):
 *      Never undeploys an account that was deployed/woken within the last 6 hours.
 */

import { TradingAccount } from '../../../shared/src/types.js';
import { MetaApiClient } from '../workers/metaApiClient.js';
import { AccountConnectorService } from '../connector/accountConnector.js';
import { r2Storage } from './r2StorageService.js';

export type HibernationReason = 'WEEKEND_MARKET_CLOSED' | 'IDLE_COST_SAVING' | 'CAPACITY_RECLAIM' | 'MANUAL';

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
  maxDeployedAccounts: number;
  maxAccountsPerUser: number;
  wakeOnLoginEnabled: boolean;
  sundayAutoWakeEnabled: boolean;
  deployedCount: number;
  sleepingCount: number;
  orphanUndeployedCount: number;
  estimatedHourlyUsd: number;
  estimatedMonthlyUsd: number;
  estimatedMonthlySavingsUsd: number;
  checkedAt: string | null;
}

const STORAGE_KEY = 'metaapi/hibernation_state.json';
const DEPLOYED_HOURLY_RATE_USD = 0.0126; // MetaApi London cloud-g2 active rate (~$9.07/mo)
const UNDEPLOYED_HOURLY_RATE_USD = 0.00105; // MetaApi inactive storage rate (~$0.76/mo)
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
  private orphanUndeployedCount = 0;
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
    this.orphanUndeployedCount = 0;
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
    if (Number.isFinite(raw) && raw >= 8) return raw; // minimum 8h (safely > 6h deploy break-even)
    return 8; // default 8h for low-scale testing & pay-per-use savings
  }

  /** Max simultaneously deployed MetaApi accounts (0 = unlimited). Defaults to 10 for testing budget protection. */
  public getMaxDeployedAccounts(): number {
    if (process.env.METAAPI_MAX_DEPLOYED_ACCOUNTS === undefined) return 10;
    const raw = Number(process.env.METAAPI_MAX_DEPLOYED_ACCOUNTS);
    if (Number.isFinite(raw) && raw >= 0) return Math.floor(raw);
    return 10;
  }

  /** Max connected MetaApi trading accounts per registered user (0 = unlimited). Defaults to 1. */
  public getMaxAccountsPerUser(): number {
    if (process.env.METAAPI_MAX_ACCOUNTS_PER_USER === undefined) return 1;
    const raw = Number(process.env.METAAPI_MAX_ACCOUNTS_PER_USER);
    if (Number.isFinite(raw) && raw >= 0) return Math.floor(raw);
    return 1;
  }

  /** Strict Pay-Per-Use default: do NOT wake MetaApi containers on user login (only on Connect or manual Sync). */
  public isWakeOnLoginEnabled(): boolean {
    return process.env.METAAPI_WAKE_ON_LOGIN === 'true';
  }

  /** Strict Pay-Per-Use default: do NOT auto-wake weekend-slept accounts on Sunday open (wake only on manual Sync). */
  public isSundayAutoWakeEnabled(): boolean {
    return process.env.METAAPI_AUTO_WAKE_SUNDAY === 'true';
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
      `[PayPerUse] MetaApi cost optimizer active (idleSleep=${this.getIdleSleepHours()}h, weekendSleep=${this.isWeekendSleepEnabled()}, maxDeployed=${this.getMaxDeployedAccounts() || 'unlimited'}, maxPerUser=${this.getMaxAccountsPerUser() || 'unlimited'}, wakeOnLogin=${this.isWakeOnLoginEnabled()}, sundayAutoWake=${this.isSundayAutoWakeEnabled()})`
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

  public async removeRecord(accountId?: string, metaApiAccountId?: string): Promise<void> {
    let changed = false;
    if (accountId && this.records.has(accountId)) {
      const rec = this.records.get(accountId)!;
      this.records.delete(accountId);
      if (rec.metaApiAccountId) this.metaIdToAccountId.delete(rec.metaApiAccountId);
      changed = true;
    }
    if (metaApiAccountId) {
      const mapped = this.metaIdToAccountId.get(metaApiAccountId);
      if (mapped && this.records.has(mapped)) {
        this.records.delete(mapped);
        changed = true;
      }
      if (this.metaIdToAccountId.delete(metaApiAccountId)) {
        changed = true;
      }
    }
    if (changed) {
      await this.persistStateToR2().catch(() => {});
    }
  }

  public touchAccountActivity(
    account: Pick<TradingAccount, 'id' | 'metaApiAccountId' | 'userId' | 'accountNumber' | 'createdAt'>,
    activityMs = Date.now()
  ): void {
    if (!account.id || !account.metaApiAccountId || account.metaApiAccountId.startsWith('mock_')) return;
    const validActivityMs = Number.isFinite(activityMs) && activityMs > 0 ? activityMs : Date.now();
    const existing = this.records.get(account.id);
    if (existing) {
      existing.lastActivityAt = Math.max(existing.lastActivityAt, validActivityMs);
      existing.metaApiAccountId = account.metaApiAccountId;
      this.metaIdToAccountId.set(account.metaApiAccountId, account.id);
    } else {
      const createdMs = Date.parse(account.createdAt || '');
      const initialWokenAt = Number.isFinite(createdMs) ? createdMs : Date.now();
      this.records.set(account.id, {
        accountId: account.id,
        metaApiAccountId: account.metaApiAccountId,
        userId: account.userId,
        accountNumber: account.accountNumber,
        hibernated: false,
        lastActivityAt: validActivityMs,
        lastWokenAt: initialWokenAt,
      });
      this.metaIdToAccountId.set(account.metaApiAccountId, account.id);
    }
  }

  /**
   * Enforces METAAPI_MAX_DEPLOYED_ACCOUNTS (default 10) before deploying/provisioning a new
   * paid MetaApi container. If at capacity, attempts to Eco-Sleep the oldest idle account
   * (0 open positions, past 6h deploy break-even hold) to free a slot automatically.
   */
  public async ensureDeployedCapacity(
    excludeMetaApiAccountId?: string,
    nowMs = Date.now()
  ): Promise<{ allowed: boolean; deployedCount: number; maxDeployed: number; freedAccountId?: string }> {
    const maxDeployed = this.getMaxDeployedAccounts();
    if (!this.isEnabled() || maxDeployed <= 0) {
      return { allowed: true, deployedCount: 0, maxDeployed };
    }
    await this.ensureLoaded();
    const connector = AccountConnectorService.getInstance();
    const deployedAccounts = connector
      .getAllAccountRecords()
      .filter(
        a =>
          a.metaApiAccountId &&
          !a.metaApiAccountId.startsWith('mock_') &&
          a.userId &&
          a.metaApiAccountId !== excludeMetaApiAccountId &&
          !this.isHibernated(a.id, a.metaApiAccountId)
      );

    if (deployedAccounts.length < maxDeployed) {
      return { allowed: true, deployedCount: deployedAccounts.length, maxDeployed };
    }

    // Try to reclaim the oldest idle deployed account (0 open positions + past 6h break-even hold)
    const candidates = deployedAccounts
      .map(acc => {
        const rec = this.getRecord(acc.id, acc.metaApiAccountId);
        const lastActivityAt = rec?.lastActivityAt ?? (Date.parse(acc.createdAt || '') || nowMs);
        const lastWokenAt = rec?.lastWokenAt ?? (Date.parse(acc.createdAt || '') || nowMs);
        return { acc, lastActivityAt, lastWokenAt };
      })
      .filter(c => nowMs - c.lastWokenAt >= MIN_DEPLOY_HOLD_MS)
      .sort((a, b) => a.lastActivityAt - b.lastActivityAt);

    for (const c of candidates) {
      const openPositions = await connector.getActivePositions(c.acc.id).catch(() => []);
      if (openPositions.length === 0) {
        const slept = await this.sleepAccount(c.acc, 'CAPACITY_RECLAIM', nowMs);
        if (slept) {
          return {
            allowed: true,
            deployedCount: deployedAccounts.length - 1,
            maxDeployed,
            freedAccountId: c.acc.id,
          };
        }
      }
    }

    return { allowed: false, deployedCount: deployedAccounts.length, maxDeployed };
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

        // Case A: Currently sleeping -> stay asleep unless METAAPI_AUTO_WAKE_SUNDAY=true explicitly enables Sunday auto-wake
        if (rec.hibernated) {
          if (this.isSundayAutoWakeEnabled() && !isWeekend && rec.hibernatedReason === 'WEEKEND_MARKET_CLOSED') {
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

      // Sweep any orphaned DEPLOYED MetaApi containers with no TraderRank owner record
      const sweptOrphans = await this.sweepOrphanedDeployedAccounts().catch(() => 0);
      slept += sweptOrphans;

      this.lastCheckedAt = new Date(nowMs).toISOString();
      return { slept, woken };
    } finally {
      this.running = false;
    }
  }

  /**
   * Auto-undeploys zombie DEPLOYED MetaApi containers that have no owner in TraderRank
   * and are not actively onboarding or serving as the dedicated market-data account.
   * Fail-closed: only sweeps when at least one valid owner record is loaded.
   */
  public async sweepOrphanedDeployedAccounts(): Promise<number> {
    if (!this.metaApi.hasToken() || typeof this.metaApi.listProvisionedAccountsStrict !== 'function') {
      return 0;
    }
    const connector = AccountConnectorService.getInstance();
    const owners = connector.getAllAccountOwners();
    const knownAccounts = connector.getAllAccountRecords();
    if (owners.length === 0 && knownAccounts.length === 0) {
      // Fail-closed: never sweep if identity stores haven't loaded yet
      return 0;
    }

    const dedicatedMarketDataId = (process.env.META_API_MARKET_DATA_ACCOUNT_ID || '').trim();
    const activeOnboardingMetaIds = await import('./onboardingService.js')
      .then(m => m.OnboardingService.getInstance().getActiveMetaApiAccountIds())
      .catch(() => new Set<string>());

    const ownedMetaIds = new Set(
      knownAccounts
        .filter(a => a.metaApiAccountId && a.userId && !AccountConnectorService.isSyntheticOwnerId(a.userId))
        .map(a => a.metaApiAccountId!)
    );
    const ownedLogins = new Set(
      owners
        .filter(o => o.userId && !AccountConnectorService.isSyntheticOwnerId(o.userId))
        .map(o => String(o.accountNumber || '').trim())
    );
    for (const acc of knownAccounts) {
      if (acc.userId && !AccountConnectorService.isSyntheticOwnerId(acc.userId) && acc.accountNumber) {
        ownedLogins.add(String(acc.accountNumber).trim());
      }
    }

    const provisioned = await this.metaApi.listProvisionedAccountsStrict(false).catch(() => []);
    let swept = 0;
    for (const p of provisioned) {
      if (!p.id || p.state !== 'DEPLOYED') continue;
      if (dedicatedMarketDataId && p.id === dedicatedMarketDataId) continue;
      if (activeOnboardingMetaIds.has(p.id)) continue;
      const cleanLogin = String(p.login || '').trim();
      if (ownedMetaIds.has(p.id) || (cleanLogin && ownedLogins.has(cleanLogin))) continue;

      const ok = await this.metaApi.undeployAccount(p.id).catch(() => false);
      if (ok) {
        swept++;
        this.orphanUndeployedCount++;
        console.warn(`[PayPerUse] Auto-undeployed orphaned MetaApi container ${p.id.slice(0, 6)}… (login ${cleanLogin.slice(0, 3)}…) to stop zombie billing`);
      }
    }
    if (swept > 0) {
      this.metaApi.invalidateAccountListCache();
    }
    return swept;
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

    const hourlyRaw = deployedCount * DEPLOYED_HOURLY_RATE_USD + sleepingCount * UNDEPLOYED_HOURLY_RATE_USD;
    const estimatedHourlyUsd = Number(hourlyRaw.toFixed(4));
    const estimatedMonthlyUsd = Number((hourlyRaw * HOURS_PER_MONTH).toFixed(2));
    const estimatedMonthlySavingsUsd = Number(
      (sleepingCount * (DEPLOYED_HOURLY_RATE_USD - UNDEPLOYED_HOURLY_RATE_USD) * HOURS_PER_MONTH).toFixed(2)
    );

    return {
      enabled: this.isEnabled(),
      idleSleepHours: this.getIdleSleepHours(),
      weekendSleepEnabled: this.isWeekendSleepEnabled(),
      isWeekendWindow: MetaApiPayPerUseService.isForexWeekendWindow(nowMs),
      maxDeployedAccounts: this.getMaxDeployedAccounts(),
      maxAccountsPerUser: this.getMaxAccountsPerUser(),
      wakeOnLoginEnabled: this.isWakeOnLoginEnabled(),
      sundayAutoWakeEnabled: this.isSundayAutoWakeEnabled(),
      deployedCount,
      sleepingCount,
      orphanUndeployedCount: this.orphanUndeployedCount,
      estimatedHourlyUsd,
      estimatedMonthlyUsd,
      estimatedMonthlySavingsUsd,
      checkedAt: this.lastCheckedAt,
    };
  }
}

export const metaApiPayPerUseService = MetaApiPayPerUseService.getInstance();
