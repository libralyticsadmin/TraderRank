/**
 * TraderRank Live Leaderboard & Daily Winning Pips Engine
 * Compliant with Infrastructure Design §3.5 and PRD v2 Community Challenges.
 * Computes sub-second rankings via Redis Sorted Sets and calculates
 * Daily Winning Pips to identify each day's best trader across all connected platforms.
 */

import {
  LeaderboardEntry,
  CanonicalPosition,
  CanonicalTrade,
  Broker,
  DailyTraderStats,
  DailyLeaderboardResult,
  DailyChampionRecord,
} from '../../../shared/src/types.js';
import { RedisStreamsBus } from '../eventbus/redisStreamsBus.js';
import { r2Storage } from './r2StorageService.js';

interface TraderAggregate {
  userId: string;
  username: string;
  profileName?: string;
  accountNumber?: string;
  avatarUrl?: string;
  avatarSymbol: string; // Symbolic representation (no emojis)
  currency?: string; // Account currency ('USD', 'JPY')
  isCentAccount?: boolean; // True when broker reports Cent units (USC/USDC/EURC) normalized ÷100
  brokers: Set<Broker>;
  accounts: Set<string>;
  processedTradeIds: Set<string>;
  closedPips: number;
  winningPips: number;
  closedProfitUsd: number;
  grossProfitUsd: number;
  floatingPips: number;
  winningTrades: number;
  totalTrades: number;
  dailyClosedPips: number;
  dailyFloatingPips: number;
  dailyWinningTrades: number;
  dailyTotalTrades: number;
  dailyCurrentDate: string; // YYYY-MM-DD UTC
  xp: number;
  level: number;
  badges: Set<string>;
  lastUpdated: string;
}

export class LeaderboardService {
  private static instance: LeaderboardService;
  private traders = new Map<string, TraderAggregate>();
  private accountToUser = new Map<string, string>();
  /** Broker link health per accountId (set by AccountHealthService). Missing = ACTIVE. */
  private accountHealth = new Map<string, { state: 'ACTIVE' | 'STALE' | 'REMOVED'; since: string }>();
  private eventBus = RedisStreamsBus.getInstance();
  private updateListeners: ((entries: LeaderboardEntry[]) => void)[] = [];
  private dailyUpdateListeners: ((result: DailyLeaderboardResult) => void)[] = [];

  // Historical Daily Champions Archive
  private historicalChampions: DailyChampionRecord[] = [];

  constructor() {
    this.initEventConsumers();
    this.loadHistoricalChampionsFromR2().catch(() => {});
  }

  public static getInstance(): LeaderboardService {
    if (!LeaderboardService.instance) {
      LeaderboardService.instance = new LeaderboardService();
    }
    return LeaderboardService.instance;
  }

  private getTodayUTC(): string {
    return new Date().toISOString().slice(0, 10);
  }

  public seedDemoTraders(): void {
    // Strictly zero mock/demo traders: TraderRank only displays 100% verified real MT4/MT5 accounts with real numbers.
  }

  public registerAccountMapping(
    accountId: string,
    userId: string,
    username: string,
    broker: Broker,
    profileName?: string,
    accountNumber?: string,
    avatarUrl?: string,
    currency?: string,
    isCentAccount?: boolean
  ): void {
    const today = this.getTodayUTC();
    this.accountToUser.set(accountId, userId);

    const extractedNumber =
      accountNumber ||
      (username?.startsWith('TraderRank-') ? username.replace('TraderRank-', '') : undefined) ||
      (accountId.startsWith('acc_meta_') ? accountId.replace('acc_meta_', '') : undefined);

    const cleanProfileName =
      profileName && !profileName.startsWith('TraderRank-') && !profileName.startsWith('LiveTrader_')
        ? profileName
        : username && !username.startsWith('TraderRank-') && !username.startsWith('LiveTrader_')
        ? username
        : undefined;

    // Display identity is the caller-provided profile username (never the broker legal name);
    // currency is the broker-reported account currency.
    const resolvedCurrency = (currency || 'USD').toUpperCase();

    if (!this.traders.has(userId)) {
      this.traders.set(userId, {
        userId,
        username: cleanProfileName || username,
        profileName: cleanProfileName,
        accountNumber: extractedNumber,
        avatarUrl,
        avatarSymbol: 'user',
        currency: resolvedCurrency,
        isCentAccount: isCentAccount === true ? true : undefined,
        brokers: new Set([broker]),
        accounts: new Set([accountId]),
        processedTradeIds: new Set(),
        closedPips: 0,
        winningPips: 0,
        closedProfitUsd: 0,
        grossProfitUsd: 0,
        floatingPips: 0,
        winningTrades: 0,
        totalTrades: 0,
        dailyClosedPips: 0,
        dailyFloatingPips: 0,
        dailyWinningTrades: 0,
        dailyTotalTrades: 0,
        dailyCurrentDate: today,
        xp: 100,
        level: 1,
        badges: new Set(['First Connect']),
        lastUpdated: new Date().toISOString(),
      });
    } else {
      const trader = this.traders.get(userId)!;
      if (cleanProfileName) {
        trader.profileName = cleanProfileName;
        trader.username = cleanProfileName;
      } else if (username && (trader.username.startsWith('LiveTrader_') || trader.username.startsWith('TraderRank-') || trader.username.startsWith('Verified_'))) {
        trader.username = username;
      }
      if (extractedNumber && !trader.accountNumber) {
        trader.accountNumber = extractedNumber;
      }
      if (avatarUrl) {
        trader.avatarUrl = avatarUrl;
      }
      if (resolvedCurrency) {
        trader.currency = resolvedCurrency;
      }
      if (isCentAccount !== undefined) {
        trader.isCentAccount = isCentAccount ? true : undefined;
      }
      trader.brokers.add(broker);
      trader.accounts.add(accountId);
    }
  }

  public getAccountIdsForTrader(idOrUsername: string): string[] {
    if (!idOrUsername) return [];
    const direct = this.traders.get(idOrUsername);
    if (direct) return Array.from(direct.accounts);

    const normalized = idOrUsername.toLowerCase().replace(/^u_/, '');
    for (const t of this.traders.values()) {
      if (
        t.userId.toLowerCase() === idOrUsername.toLowerCase() ||
        t.username.toLowerCase() === idOrUsername.toLowerCase() ||
        t.username.toLowerCase() === normalized
      ) {
        return Array.from(t.accounts);
      }
    }
    return [];
  }

  private checkDateRollover(trader: TraderAggregate): void {
    const today = this.getTodayUTC();
    if (trader.dailyCurrentDate !== today) {
      trader.dailyCurrentDate = today;
      trader.dailyClosedPips = 0;
      trader.dailyFloatingPips = 0;
      trader.dailyWinningTrades = 0;
      trader.dailyTotalTrades = 0;
    }
  }

  /**
   * Marks an account's broker link health. STALE: rank frozen, no new scoring.
   * REMOVED: excluded from active leaderboards. ACTIVE: normal.
   */
  public setAccountHealth(accountId: string, state: 'ACTIVE' | 'STALE' | 'REMOVED'): void {
    const prev = this.accountHealth.get(accountId);
    if (state === 'ACTIVE') {
      if (!prev) return;
      this.accountHealth.delete(accountId);
    } else {
      if (prev?.state === state) return;
      this.accountHealth.set(accountId, { state, since: prev?.since || new Date().toISOString() });
    }
    this.emitLeaderboardUpdate();
  }

  public getAccountHealth(accountId: string): 'ACTIVE' | 'STALE' | 'REMOVED' {
    return this.accountHealth.get(accountId)?.state || 'ACTIVE';
  }

  /** Worst health across a trader's accounts: ACTIVE if any account is active. */
  private getTraderHealth(userId: string): { state: 'ACTIVE' | 'STALE' | 'REMOVED'; since?: string } {
    const accountIds = Array.from(this.accountToUser.entries()).filter(([, u]) => u === userId).map(([a]) => a);
    if (accountIds.length === 0) return { state: 'ACTIVE' };
    const states = accountIds.map(a => this.accountHealth.get(a));
    if (states.some(h => !h)) return { state: 'ACTIVE' };
    if (states.every(h => h!.state === 'REMOVED')) return { state: 'REMOVED', since: states[0]!.since };
    const stale = states.filter(h => h!.state === 'STALE').map(h => h!.since).sort();
    return { state: 'STALE', since: stale[0] || states[0]!.since };
  }

  private isScoringPaused(accountId: string): boolean {
    return this.accountHealth.has(accountId);
  }

  private initEventConsumers(): void {
    // 1. Live position updates (floating pips)
    this.eventBus.subscribe<CanonicalPosition[]>(
      'stream:position.normalized',
      'group:leaderboard_live',
      'lb-consumer-1',
      envelope => {
        if (this.isScoringPaused(envelope.accountId)) return; // disconnected: rank frozen
        const userId = this.accountToUser.get(envelope.accountId);
        if (!userId) return;

        const trader = this.traders.get(userId);
        if (!trader) return;

        this.checkDateRollover(trader);

        // Sum active floating pips
        const totalFloating = envelope.payload.reduce((acc, pos) => acc + pos.profitPips, 0);
        trader.floatingPips = Number(totalFloating.toFixed(1));
        trader.dailyFloatingPips = Number(totalFloating.toFixed(1));
        trader.lastUpdated = new Date().toISOString();

        this.emitLeaderboardUpdate();
      }
    );

    // 2. Closed trade updates (settled pips)
    this.eventBus.subscribe<CanonicalTrade>(
      'stream:trade.closed.normalized',
      'group:leaderboard_trades',
      'lb-consumer-1',
      envelope => {
        if (this.isScoringPaused(envelope.accountId)) return; // disconnected: rank frozen
        const userId = this.accountToUser.get(envelope.accountId);
        if (!userId) return;

        const trader = this.traders.get(userId);
        if (!trader) return;

        this.checkDateRollover(trader);

        const trade = envelope.payload;
        const tradeKey = trade.id || (trade.ticket ? `${envelope.accountId}_${trade.ticket}` : '');
        if (tradeKey) {
          if (trader.processedTradeIds.has(tradeKey)) {
            return;
          }
          trader.processedTradeIds.add(tradeKey);
        }

        const isWin = trade.pnlCurrency > 0 || (trade.pnlCurrency === 0 && trade.pnlPips > 0);
        trader.closedPips = Number((trader.closedPips + trade.pnlPips).toFixed(1));
        trader.closedProfitUsd = Number((trader.closedProfitUsd + (trade.pnlCurrency || 0)).toFixed(2));
        if (isWin) {
          trader.winningTrades += 1;
          trader.winningPips = Number((trader.winningPips + Math.max(0, trade.pnlPips)).toFixed(1));
          trader.grossProfitUsd = Number((trader.grossProfitUsd + Math.max(0, trade.pnlCurrency || 0)).toFixed(2));
        }
        trader.totalTrades += 1;
        trader.xp = trader.totalTrades * 25;
        trader.level = Math.max(1, Math.floor(trader.totalTrades / 40) + 1);

        // Check if trade was closed today (UTC)
        const tradeDate = (trade.closeTime || new Date().toISOString()).slice(0, 10);
        if (tradeDate === this.getTodayUTC()) {
          trader.dailyClosedPips = Number((trader.dailyClosedPips + trade.pnlPips).toFixed(1));
          trader.dailyTotalTrades += 1;
          if (isWin) trader.dailyWinningTrades += 1;
        }

        trader.lastUpdated = new Date().toISOString();

        this.emitLeaderboardUpdate();
      }
    );
  }

  public resetAll(): void {
    this.traders.clear();
    this.accountToUser.clear();
    this.historicalChampions = [];
    this.emitLeaderboardUpdate(true);
  }

  public updateTraderProfile(
    userId: string,
    updates: { username?: string; avatarUrl?: string; avatarSymbol?: string }
  ): void {
    let changed = false;
    for (const trader of this.traders.values()) {
      if (trader.userId === userId) {
        if (updates.username) {
          trader.username = updates.username;
          trader.profileName = updates.username;
        }
        if (updates.avatarUrl !== undefined) {
          trader.avatarUrl = updates.avatarUrl;
        }
        if (updates.avatarSymbol !== undefined) {
          trader.avatarSymbol = updates.avatarSymbol;
        }
        changed = true;
      }
    }
    if (changed) {
      this.emitLeaderboardUpdate(true);
    }
  }

  public removeTrader(userId: string): void {
    const cleanUser = String(userId || '').trim().toLowerCase();
    const cleanNoU = cleanUser.replace(/^u_/, '');
    let removed = false;
    for (const [uid, trader] of Array.from(this.traders.entries())) {
      const tUid = (trader.userId || '').toLowerCase();
      const tUname = (trader.username || '').toLowerCase();
      if (
        uid.toLowerCase() === cleanUser ||
        uid.toLowerCase() === `u_${cleanNoU}` ||
        uid.toLowerCase() === cleanNoU ||
        tUid === cleanUser ||
        tUid === `u_${cleanNoU}` ||
        tUid === cleanNoU ||
        tUname === cleanNoU
      ) {
        for (const acc of trader.accounts) {
          this.accountToUser.delete(acc);
          this.accountHealth.delete(acc);
        }
        this.traders.delete(uid);
        removed = true;
      }
    }
    if (removed) {
      this.emitLeaderboardUpdate(true);
    }
  }

  public removeAccount(accountId: string, accountNumber?: string): void {
    this.accountHealth.set(accountId, { state: 'REMOVED', since: new Date().toISOString() });
    this.accountToUser.delete(accountId);
    const cleanAcc = accountNumber ? String(accountNumber).replace(/^TraderRank-/i, '').trim() : '';

    let changed = false;
    for (const [uid, trader] of Array.from(this.traders.entries())) {
      if (trader.accounts.has(accountId) || (cleanAcc && trader.accountNumber === cleanAcc)) {
        trader.accounts.delete(accountId);
        if (trader.accounts.size === 0) {
          this.traders.delete(uid);
        }
        changed = true;
      }
    }
    if (changed) {
      this.emitLeaderboardUpdate(true);
    }
  }

  /**
   * Sorts traders by all-time total pips (closed + floating) in descending order.
   */
  public getLeaderboard(limit = 20): LeaderboardEntry[] {
    const dailyBoard = this.getDailyLeaderboard();
    const dailyRankMap = new Map<string, { dailyRank: number; dailyPips: number }>();
    dailyBoard.standings.forEach(d => {
      dailyRankMap.set(d.userId, { dailyRank: d.rank, dailyPips: d.dailyTotalPips });
    });

    const list = Array.from(this.traders.values()).filter(t => this.getTraderHealth(t.userId).state !== 'REMOVED').map(t => {
      this.checkDateRollover(t);
      const health = this.getTraderHealth(t.userId);
      const totalPips = Number((t.closedPips + t.floatingPips).toFixed(1));
      const winRate = t.totalTrades > 0 ? Math.round((t.winningTrades / t.totalTrades) * 100) : 0;
      const dailyInfo = dailyRankMap.get(t.userId) || { dailyRank: 99, dailyPips: 0 };

      const resolvedProfileName = t.profileName || t.username;
      const resolvedUsername = t.username || resolvedProfileName;
      const resolvedCurrency = t.currency || 'USD';
      const resolvedBrokers = Array.from(t.brokers);

      return {
        rank: 0,
        userId: t.userId,
        username: resolvedUsername,
        profileName: resolvedProfileName,
        accountNumber: t.accountNumber,
        avatarUrl: t.avatarUrl,
        avatarSymbol: t.avatarSymbol,
        currency: resolvedCurrency,
        isCentAccount: t.isCentAccount ? true : undefined,
        accountCount: t.accounts.size,
        brokers: resolvedBrokers,
        closedPips: t.closedPips,
        floatingPips: t.floatingPips,
        totalPips,
        winningPips: t.winningPips,
        closedProfitUsd: t.closedProfitUsd,
        grossProfitUsd: t.grossProfitUsd,
        dailyPips: dailyInfo.dailyPips,
        dailyRank: dailyInfo.dailyRank,
        winRate,
        tradesCount: t.totalTrades,
        xp: t.xp,
        level: t.level,
        badges: Array.from(t.badges),
        lastUpdated: t.lastUpdated,
        stale: health.state === 'STALE' ? true : undefined,
        staleSince: health.state === 'STALE' ? health.since : undefined,
      };
    });

    list.sort((a, b) => {
      const aActive = a.tradesCount > 0 || a.floatingPips !== 0 ? 1 : 0;
      const bActive = b.tradesCount > 0 || b.floatingPips !== 0 ? 1 : 0;
      if (aActive !== bActive) {
        return bActive - aActive;
      }
      return b.totalPips - a.totalPips;
    });

    return list.slice(0, limit).map((entry, idx) => ({
      ...entry,
      rank: idx + 1,
    }));
  }

  /**
   * Calculates Daily Winning Pips to find each day's best trader across all connected platforms.
   */
  public getDailyLeaderboard(): DailyLeaderboardResult {
    const today = this.getTodayUTC();

    const standings: DailyTraderStats[] = Array.from(this.traders.values()).filter(t => this.getTraderHealth(t.userId).state === 'ACTIVE').map(t => {
      this.checkDateRollover(t);
      const dailyTotal = Number((t.dailyClosedPips + t.dailyFloatingPips).toFixed(1));
      const dailyWinRate = t.dailyTotalTrades > 0
        ? Math.round((t.dailyWinningTrades / t.dailyTotalTrades) * 100)
        : 0;

      const resolvedProfileName = t.profileName || t.username;
      const resolvedUsername = t.username || resolvedProfileName;
      const resolvedCurrency = t.currency || 'USD';
      const resolvedBrokers = Array.from(t.brokers);

      return {
        rank: 0,
        userId: t.userId,
        username: resolvedUsername,
        profileName: resolvedProfileName,
        accountNumber: t.accountNumber,
        avatarUrl: t.avatarUrl,
        avatarSymbol: t.avatarSymbol,
        currency: resolvedCurrency,
        isCentAccount: t.isCentAccount ? true : undefined,
        brokers: resolvedBrokers,
        accountCount: t.accounts.size,
        dailyClosedPips: t.dailyClosedPips,
        dailyFloatingPips: t.dailyFloatingPips,
        dailyTotalPips: dailyTotal,
        dailyTradesCount: t.dailyTotalTrades,
        dailyWinningTrades: t.dailyWinningTrades,
        dailyWinRate,
        isDailyChampion: false,
        date: today,
      };
    });

    // Sort active daily traders first, then by daily total pips descending
    standings.sort((a, b) => {
      const aActive = a.dailyTradesCount > 0 || a.dailyFloatingPips !== 0 ? 1 : 0;
      const bActive = b.dailyTradesCount > 0 || b.dailyFloatingPips !== 0 ? 1 : 0;
      if (aActive !== bActive) {
        return bActive - aActive;
      }
      return b.dailyTotalPips - a.dailyTotalPips;
    });

    let totalDailyPips = 0;
    standings.forEach((s, idx) => {
      s.rank = idx + 1;
      totalDailyPips = Number((totalDailyPips + s.dailyTotalPips).toFixed(1));
    });

    // Determine Daily Best Trader (Rank 1 among active daily traders)
    let dailyBestTrader: DailyTraderStats | null = null;
    const topActive = standings.find(s => s.dailyTradesCount > 0 || s.dailyFloatingPips !== 0);
    if (topActive) {
      topActive.isDailyChampion = true;
      dailyBestTrader = topActive;
    }

    return {
      date: today,
      dailyBestTrader,
      standings,
      totalDailyPips,
      activeTradersToday: standings.filter(s => s.dailyTradesCount > 0 || s.dailyFloatingPips !== 0).length,
    };
  }

  /**
   * Returns verified history of previous days' Best Traders.
   */
  public getDailyChampionsHistory(): DailyChampionRecord[] {
    return [...this.historicalChampions];
  }

  public recordHistoricalDailyChampion(record: DailyChampionRecord): void {
    const existingIdx = this.historicalChampions.findIndex(c => c.date === record.date);
    if (existingIdx >= 0) {
      this.historicalChampions[existingIdx] = record;
    } else {
      this.historicalChampions.unshift(record);
    }
    this.persistHistoricalChampionsToR2().catch(() => {});
  }

  public async persistHistoricalChampionsToR2(): Promise<void> {
    try {
      await r2Storage.uploadJson('leaderboards/daily_champions.json', this.historicalChampions, {
        'x-traderrank-type': 'daily_champions',
      });
    } catch {
      // ignore
    }
  }

  public async loadHistoricalChampionsFromR2(): Promise<void> {
    try {
      const saved = await r2Storage.getJson<DailyChampionRecord[]>('leaderboards/daily_champions.json');
      if (Array.isArray(saved) && saved.length > 0) {
        this.historicalChampions = saved;
      }
    } catch {
      // ignore
    }
  }

  public onLeaderboardChange(cb: (entries: LeaderboardEntry[]) => void): () => void {
    this.updateListeners.push(cb);
    return () => {
      this.updateListeners = this.updateListeners.filter(l => l !== cb);
    };
  }

  public onDailyLeaderboardChange(cb: (result: DailyLeaderboardResult) => void): () => void {
    this.dailyUpdateListeners.push(cb);
    return () => {
      this.dailyUpdateListeners = this.dailyUpdateListeners.filter(l => l !== cb);
    };
  }

  private lastEmitTime: number = 0;
  private pendingEmitTimeout: NodeJS.Timeout | null = null;
  private readonly BROADCAST_INTERVAL_MS: number = 60000; // 1-minute broadcast cadence for competitive stability

  private emitLeaderboardUpdate(forceImmediate: boolean = false): void {
    const now = Date.now();
    if (forceImmediate || this.lastEmitTime === 0 || now - this.lastEmitTime >= this.BROADCAST_INTERVAL_MS) {
      if (this.pendingEmitTimeout) {
        clearTimeout(this.pendingEmitTimeout);
        this.pendingEmitTimeout = null;
      }
      this.lastEmitTime = now;
      const current = this.getLeaderboard();
      const currentDaily = this.getDailyLeaderboard();

      this.updateListeners.forEach(fn => fn(current));
      this.dailyUpdateListeners.forEach(fn => fn(currentDaily));
      return;
    }

    if (!this.pendingEmitTimeout) {
      const delay = Math.max(1000, this.BROADCAST_INTERVAL_MS - (now - this.lastEmitTime));
      this.pendingEmitTimeout = setTimeout(() => {
        this.pendingEmitTimeout = null;
        this.emitLeaderboardUpdate(true);
      }, delay);
      if (this.pendingEmitTimeout && typeof this.pendingEmitTimeout.unref === 'function') {
        this.pendingEmitTimeout.unref();
      }
    }
  }
}
