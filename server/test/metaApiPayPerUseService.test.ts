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
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  });

  beforeEach(() => {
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

  it('auto-sleeps idle accounts after 24h inactivity and respects 6h anti-thrash cooldown', async () => {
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

    // 25 hours later (Wednesday 01:00 UTC) -> idle > 24h, should Eco-Sleep!
    const t25h = Date.parse('2026-12-02T01:00:00.000Z');
    const r2 = await service.evaluateAll(t25h);
    expect(r2.slept).toBe(1);
    expect(undeploySpy).toHaveBeenCalledWith('meta_ppu_1');
    expect(acc.hibernated).toBe(true);
    expect(acc.hibernatedReason).toBe('IDLE_COST_SAVING');
    expect(acc.connectionStatus).toBe('CONNECTED');
  });

  it('auto-sleeps on Forex weekend when 0 open positions, keeps active open positions awake, and auto-wakes Sunday open', async () => {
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

    // Sunday 22:00 UTC -> fxIdle wakes automatically for Asian open
    const sunOpen = Date.parse('2026-12-06T22:00:00.000Z');
    const resSun = await service.evaluateAll(sunOpen);
    expect(resSun.woken).toBe(1);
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
});
