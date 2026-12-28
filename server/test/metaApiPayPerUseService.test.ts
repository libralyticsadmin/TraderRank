import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MetaApiPayPerUseService } from '../src/services/metaApiPayPerUseService.js';
import { AccountConnectorService } from '../src/connector/accountConnector.js';
import { AccountHealthService } from '../src/services/accountHealthService.js';
import { LeaderboardService } from '../src/services/leaderboardService.js';
import { MetaApiClient } from '../src/workers/metaApiClient.js';
import { TradingAccount } from '../../shared/src/types.js';

describe('MetaApiPayPerUseService — Pay-Per-Use Eco-Sleep & On-Demand Wake', () => {
  let service: MetaApiPayPerUseService;
  let undeploySpy: ReturnType<typeof vi.fn>;
  let deploySpy: ReturnType<typeof vi.fn>;

  const makeAccount = (overrides: Partial<TradingAccount> = {}): TradingAccount => ({
    id: 'acc_ppu_1',
    userId: 'u_ppu_1',
    accountNumber: '88001122',
    broker: 'XM',
    integrationType: 'mt_gateway',
    platform: 'MT5',
    serverName: 'XMGlobal-MT5 10',
    connectionStatus: 'CONNECTED',
    balance: 1000,
    equity: 1000,
    margin: 0,
    freeMargin: 1000,
    currency: 'USD',
    leverage: 500,
    vaultSecretRef: 'ref_meta_ppu1',
    metaApiAccountId: 'meta_ppu_1',
    lastSyncedAt: '2026-12-01T00:00:00.000Z',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  });

  beforeEach(() => {
    vi.stubEnv('METAAPI_WAKE_ON_LOGIN', undefined);
    vi.stubEnv('METAAPI_MAX_ACCOUNTS_PER_USER', undefined);
    vi.stubEnv('META_API_MARKET_DATA_ACCOUNT_ID', undefined);
    vi.stubEnv('METAAPI_AUTO_WAKE_SUNDAY', undefined);
    vi.stubEnv('METAAPI_PAY_PER_USE', undefined);
    vi.stubEnv('METAAPI_WEEKEND_SLEEP', undefined);
    vi.stubEnv('METAAPI_IDLE_SLEEP_HOURS', undefined);
    vi.stubEnv('METAAPI_MAX_DEPLOYED_ACCOUNTS', undefined);
    service = MetaApiPayPerUseService.getInstance();
    service.reset();
    undeploySpy = vi.fn().mockResolvedValue(true);
    deploySpy = vi.fn().mockResolvedValue(true);
    const mockMeta = {
      hasToken: () => true,
      undeployAccount: undeploySpy,
      deployAccount: deploySpy,
      invalidateAccountListCache: vi.fn(),
      getAccountState: vi.fn().mockResolvedValue({ state: 'UNDEPLOYED', connectionStatus: 'DISCONNECTED' }),
    } as unknown as MetaApiClient;
    service.setMetaApiClient(mockMeta);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    service.reset();
  });

  it('detects Forex weekend window accurately (Fri 22:05 UTC -> Sun 21:55 UTC)', () => {
    // Friday 21:50 UTC -> Open
    expect(MetaApiPayPerUseService.isForexWeekendWindow(Date.parse('2026-12-04T21:50:00.000Z'))).toBe(false);
    // Friday 22:10 UTC -> Closed
    expect(MetaApiPayPerUseService.isForexWeekendWindow(Date.parse('2026-12-04T22:10:00.000Z'))).toBe(true);
    // Saturday noon UTC -> Closed
    expect(MetaApiPayPerUseService.isForexWeekendWindow(Date.parse('2026-12-05T12:00:00.000Z'))).toBe(true);
    // Sunday 21:40 UTC -> Closed
    expect(MetaApiPayPerUseService.isForexWeekendWindow(Date.parse('2026-12-06T21:40:00.000Z'))).toBe(true);
    // Sunday 22:00 UTC -> Open
    expect(MetaApiPayPerUseService.isForexWeekendWindow(Date.parse('2026-12-06T22:00:00.000Z'))).toBe(false);
  });

  it('auto-sleeps idle accounts after 8h default inactivity and respects 6h anti-thrash cooldown', async () => {
    const connector = AccountConnectorService.getInstance();
    const acc = makeAccount({ createdAt: '2026-12-01T00:00:00.000Z' });
    vi.spyOn(connector, 'getAllAccountRecords').mockReturnValue([acc]);
    vi.spyOn(connector, 'getAccount').mockReturnValue(acc);
    vi.spyOn(connector, 'getActivePositions').mockResolvedValue([]);
    vi.spyOn(connector, 'getAccountTrades').mockReturnValue([]);

    // 4 hours later -> still within 6h anti-thrash window, should NOT sleep
    const t4h = Date.parse('2026-12-01T04:00:00.000Z');
    const r1 = await service.evaluateAll(t4h);
    expect(r1.slept).toBe(0);
    expect(undeploySpy).not.toHaveBeenCalled();

    // 9 hours later -> idle > 8h default (and > 6h anti-thrash), should Eco-Sleep!
    const t9h = Date.parse('2026-12-01T09:00:00.000Z');
    const r2 = await service.evaluateAll(t9h);
    expect(r2.slept).toBe(1);
    expect(undeploySpy).toHaveBeenCalledWith('meta_ppu_1');
    expect(acc.hibernated).toBe(true);
    expect(acc.hibernatedReason).toBe('IDLE_COST_SAVING');
    expect(acc.connectionStatus).toBe('CONNECTED');
  });

  it('auto-sleeps on Forex weekend when 0 open positions, keeps active open positions awake, and stays asleep Sunday unless METAAPI_AUTO_WAKE_SUNDAY=true', async () => {
    const connector = AccountConnectorService.getInstance();
    const fxIdle = makeAccount({ id: 'acc_fx', metaApiAccountId: 'meta_fx', createdAt: '2026-12-03T00:00:00.000Z' });
    const cryptoOpen = makeAccount({ id: 'acc_btc', metaApiAccountId: 'meta_btc', createdAt: '2026-12-03T00:00:00.000Z' });

    vi.spyOn(connector, 'getAllAccountRecords').mockReturnValue([fxIdle, cryptoOpen]);
    vi.spyOn(connector, 'getAccount').mockImplementation(id => (id === 'acc_fx' ? fxIdle : cryptoOpen));
    vi.spyOn(connector, 'getAccountTrades').mockReturnValue([]);
    vi.spyOn(connector, 'getActivePositions').mockImplementation(async id =>
      id === 'acc_btc' ? [{ id: 'pos1', accountId: 'acc_btc', symbol: 'BTCUSD' } as any] : []
    );

    // Saturday 12:00 UTC -> fxIdle sleeps, cryptoOpen stays awake
    const satNoon = Date.parse('2026-12-05T12:00:00.000Z');
    const resSat = await service.evaluateAll(satNoon);
    expect(resSat.slept).toBe(1);
    expect(fxIdle.hibernated).toBe(true);
    expect(fxIdle.hibernatedReason).toBe('WEEKEND_MARKET_CLOSED');
    expect(cryptoOpen.hibernated).toBeFalsy();

    // Sunday 22:00 UTC (Strict Pay-Per-Use default) -> stays asleep until manual Sync!
    const sunOpen = Date.parse('2026-12-06T22:00:00.000Z');
    const resSunDefault = await service.evaluateAll(sunOpen);
    expect(resSunDefault.woken).toBe(0);
    expect(deploySpy).not.toHaveBeenCalled();
    expect(fxIdle.hibernated).toBe(true);

    // When explicitly opted in via METAAPI_AUTO_WAKE_SUNDAY=true -> auto-wakes on Sunday open
    vi.stubEnv('METAAPI_AUTO_WAKE_SUNDAY', 'true');
    const resSunOptIn = await service.evaluateAll(sunOpen);
    expect(resSunOptIn.woken).toBe(1);
    expect(deploySpy).toHaveBeenCalledWith('meta_fx');
    expect(fxIdle.hibernated).toBe(false);
  });

  it('wakes sleeping accounts on demand and prevents AccountHealthService from penalizing Eco-Sleep accounts', async () => {
    const connector = AccountConnectorService.getInstance();
    const leaderboard = LeaderboardService.getInstance();
    const health = AccountHealthService.getInstance();
    const acc = makeAccount({ createdAt: '2026-12-01T00:00:00.000Z' });
    vi.spyOn(connector, 'getAllAccountRecords').mockReturnValue([acc]);
    vi.spyOn(connector, 'getAccount').mockReturnValue(acc);
    vi.spyOn(connector, 'getAccounts').mockReturnValue([acc]);
    vi.spyOn(connector, 'getActivePositions').mockResolvedValue([]);
    vi.spyOn(connector, 'getAccountTrades').mockReturnValue([]);

    await service.sleepAccount(acc, 'IDLE_COST_SAVING', Date.parse('2026-12-02T01:00:00.000Z'));
    expect(service.isHibernated(acc.id, acc.metaApiAccountId)).toBe(true);

    // Health check runs while account is UNDEPLOYED in Eco-Sleep -> must remain CONNECTED & ACTIVE!
    const summary = await health.runOnce(Date.parse('2026-12-02T05:00:00.000Z'));
    expect(summary.disconnected).toBe(0);
    expect(acc.connectionStatus).toBe('CONNECTED');
    expect(leaderboard.getAccountHealth(acc.id)).toBe('ACTIVE');

    // On-demand wake on user login
    const wokenCount = await service.wakeAccountsForUser(acc.userId, Date.parse('2026-12-02T06:00:00.000Z'));
    expect(wokenCount).toBe(1);
    expect(deploySpy).toHaveBeenCalledWith('meta_ppu_1');
    expect(acc.hibernated).toBe(false);
  });

  it('enforces deployed account cap by reclaiming the oldest idle account before rejecting', async () => {
    const prevCap = process.env.METAAPI_MAX_DEPLOYED_ACCOUNTS;
    process.env.METAAPI_MAX_DEPLOYED_ACCOUNTS = '2';
    try {
      const connector = AccountConnectorService.getInstance();
      const oldIdle = makeAccount({ id: 'acc_old', metaApiAccountId: 'meta_old', createdAt: '2026-12-01T00:00:00.000Z' });
      const activeOpen = makeAccount({ id: 'acc_act', metaApiAccountId: 'meta_act', createdAt: '2026-12-01T00:00:00.000Z' });

      vi.spyOn(connector, 'getAllAccountRecords').mockReturnValue([oldIdle, activeOpen]);
      vi.spyOn(connector, 'getActivePositions').mockImplementation(async id =>
        id === 'acc_act' ? [{ id: 'p1', accountId: 'acc_act', symbol: 'XAUUSD' } as any] : []
      );

      const now = Date.parse('2026-12-01T10:00:00.000Z');
      // 2 deployed accounts at cap=2 -> automatically sleeps oldIdle to free a slot
      const res1 = await service.ensureDeployedCapacity(undefined, now);
      expect(res1.allowed).toBe(true);
      expect(res1.freedAccountId).toBe('acc_old');
      expect(oldIdle.hibernated).toBe(true);
      expect(oldIdle.hibernatedReason).toBe('CAPACITY_RECLAIM');

      // If all deployed accounts have open positions, cap blocks cleanly
      const activeOpen2 = makeAccount({ id: 'acc_act2', metaApiAccountId: 'meta_act2', createdAt: '2026-12-01T00:00:00.000Z' });
      vi.spyOn(connector, 'getAllAccountRecords').mockReturnValue([activeOpen, activeOpen2]);
      vi.spyOn(connector, 'getActivePositions').mockResolvedValue([{ id: 'p2', accountId: 'acc_act2', symbol: 'EURUSD' } as any]);

      const res2 = await service.ensureDeployedCapacity(undefined, now);
      expect(res2.allowed).toBe(false);
      expect(res2.deployedCount).toBe(2);
      expect(res2.maxDeployed).toBe(2);
    } finally {
      if (prevCap === undefined) delete process.env.METAAPI_MAX_DEPLOYED_ACCOUNTS;
      else process.env.METAAPI_MAX_DEPLOYED_ACCOUNTS = prevCap;
    }
  });

  it('auto-undeploys orphaned zombie MetaApi accounts while protecting owned accounts', async () => {
    const connector = AccountConnectorService.getInstance();
    const owned = makeAccount({ id: 'acc_owned', metaApiAccountId: 'meta_owned', accountNumber: '342186831' });
    vi.spyOn(connector, 'getAllAccountRecords').mockReturnValue([owned]);
    vi.spyOn(connector, 'getAllAccountOwners').mockReturnValue([
      { userId: 'u_ppu_1', broker: 'XM', accountNumber: '342186831', connectedAt: '2026-12-01T00:00:00.000Z', status: 'CONNECTED' },
    ]);

    const listSpy = vi.fn().mockResolvedValue([
      { id: 'meta_owned', login: '342186831', server: 'XMGlobal-MT5 10', platform: 'mt5', type: 'cloud-g2', state: 'DEPLOYED', connectionStatus: 'CONNECTED' },
      { id: 'meta_zombie_99', login: '999999999', server: 'XMGlobal-MT5 10', platform: 'mt5', type: 'cloud-g2', state: 'DEPLOYED', connectionStatus: 'CONNECTED' },
    ]);
    service.setMetaApiClient({
      hasToken: () => true,
      listProvisionedAccountsStrict: listSpy,
      undeployAccount: undeploySpy,
      deployAccount: deploySpy,
      invalidateAccountListCache: vi.fn(),
    } as unknown as MetaApiClient);

    const swept = await service.sweepOrphanedDeployedAccounts();
    expect(swept).toBe(1);
    expect(undeploySpy).toHaveBeenCalledTimes(1);
    expect(undeploySpy).toHaveBeenCalledWith('meta_zombie_99');
    expect(service.getCostSummary().orphanUndeployedCount).toBe(1);
  });

  it('enforces Strict Pay-Per-Use defaults: 1 account per user (allowing same-login reconnect) and wakeOnLogin=false', () => {
    const connector = AccountConnectorService.getInstance();
    expect(service.isWakeOnLoginEnabled()).toBe(false);
    expect(service.isSundayAutoWakeEnabled()).toBe(false);
    expect(service.getMaxAccountsPerUser()).toBe(1);

    const existingAcc = makeAccount({ id: 'acc_user_1', userId: 'u_strict_1', accountNumber: '11223344' });
    vi.spyOn(connector, 'getAccounts').mockImplementation(uid => (uid === 'u_strict_1' ? [existingAcc] : []));

    // Connecting a DIFFERENT trading account for the same user is blocked
    const secondAcc = connector.checkUserAccountLimit('u_strict_1', '99887766');
    expect(secondAcc.allowed).toBe(false);
    expect(secondAcc.maxPerUser).toBe(1);

    // Reconnecting / updating credentials for the SAME login is allowed
    const sameAcc = connector.checkUserAccountLimit('u_strict_1', '11223344');
    expect(sameAcc.allowed).toBe(true);

    // A different user can still connect their own 1st account
    const otherUser = connector.checkUserAccountLimit('u_strict_2', '99887766');
    expect(otherUser.allowed).toBe(true);
  });
});
