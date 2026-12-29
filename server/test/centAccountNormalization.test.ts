import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MetaApiClient } from '../src/workers/metaApiClient.js';
import { AccountConnectorService } from '../src/connector/accountConnector.js';
import { LeaderboardService } from '../src/services/leaderboardService.js';
import { isCentCurrency, normalizeCentBaseCurrency, resolveBrokerCurrency } from '../src/utils/currencyFlow.js';

const TOKEN = 'live_cent_token_1234567890abcdef';

describe('Cent Account Detection & ÷100 Normalization', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.stubEnv('VITEST', '');
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('META_API_TOKEN', TOKEN);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('detects Cent currencies and accountCurrencyExchangeRate === 0.01', () => {
    expect(isCentCurrency('USC', 0.01)).toBe(true);
    expect(isCentCurrency('USDC', undefined)).toBe(true);
    expect(isCentCurrency('EURC', undefined)).toBe(true);
    expect(isCentCurrency('GBPC', undefined)).toBe(true);
    expect(isCentCurrency('USD', 0.01)).toBe(true);
    expect(isCentCurrency('USD', 1)).toBe(false);
    expect(isCentCurrency('JPY', 0.01)).toBe(false);

    expect(normalizeCentBaseCurrency('USC')).toBe('USD');
    expect(normalizeCentBaseCurrency('EURC')).toBe('EUR');
    expect(normalizeCentBaseCurrency('GBPC')).toBe('GBP');
    expect(resolveBrokerCurrency('Lirunex', 'LirunexLimited-Live-MT5-2', 'USC')).toBe('USD');
  });

  it('normalizes balance, equity, open position P&L, and closed deal P&L ÷100 for USC Cent accounts while preserving pips', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/account-information')) {
        return new Response(JSON.stringify({
          platform: 'mt5',
          broker: 'Lirunex Limited',
          currency: 'USC',
          server: 'LirunexLimited-Live-MT5-2',
          balance: 100000,
          equity: 99235.5,
          margin: 5000,
          freeMargin: 94235.5,
          leverage: 1000,
          accountCurrencyExchangeRate: 0.01,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/positions')) {
        return new Response(JSON.stringify([
          {
            id: 'pos_1',
            symbol: 'XAUUSD.r',
            type: 'POSITION_TYPE_BUY',
            volume: 0.5,
            openPrice: 3580.0,
            currentPrice: 3585.0,
            profit: 2500,
            swap: -150,
            commission: -50,
            time: '2026-12-28T10:00:00.000Z',
          },
        ]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    }));

    const client = new MetaApiClient(TOKEN);
    const info = await client.getAccountInformation('meta_cent_502045062');
    expect(info).not.toBeNull();
    expect(info?.isCentAccount).toBe(true);
    expect(info?.currency).toBe('USD');
    expect(info?.balance).toBe(1000);
    expect(info?.equity).toBe(992.36);
    expect(info?.margin).toBe(50);

    const positions = await client.getPositions('meta_cent_502045062');
    expect(positions).toHaveLength(1);
    expect(positions[0].profit).toBe(25);
    expect(positions[0].swap).toBe(-1.5);
    expect(positions[0].commission).toBe(-0.5);

    // Verify deal normalization ÷100 on AccountConnectorService
    const connector = AccountConnectorService.getInstance();
    const { account } = await connector.registerVerifiedAccount(
      'u_cent_tester',
      'CentTester',
      'Lirunex',
      {
        type: 'mt_gateway',
        broker: 'Lirunex',
        platform: 'MT5',
        serverName: 'LirunexLimited-Live-MT5-2',
        login: '502045062',
        investorPassword: 'readonly123',
      },
      {
        success: true,
        accountDetails: {
          accountNumber: '502045062',
          server: 'LirunexLimited-Live-MT5-2',
          balance: info!.balance,
          equity: info!.equity,
          margin: info!.margin,
          freeMargin: info!.freeMargin,
          currency: info!.currency,
          isCentAccount: info!.isCentAccount,
          leverage: info!.leverage,
          metaApiAccountId: 'meta_cent_502045062',
        },
      }
    );

    expect(account.isCentAccount).toBe(true);
    const trades = connector.processRawDealsToTrades(account.id, [
      {
        id: 'd_in',
        positionId: 'p_100',
        symbol: 'XAUUSD.r',
        type: 'DEAL_TYPE_SELL',
        entryType: 'DEAL_ENTRY_IN',
        volume: 0.5,
        price: 3580.0,
        profit: 0,
        commission: 0,
        swap: 0,
        time: '2026-12-28T09:00:00.000Z',
      },
      {
        id: 'd_out',
        positionId: 'p_100',
        symbol: 'XAUUSD.r',
        type: 'DEAL_TYPE_BUY',
        entryType: 'DEAL_ENTRY_OUT',
        volume: 0.5,
        price: 3588.75,
        profit: -764.5,
        commission: -25,
        swap: -10,
        time: '2026-12-28T09:15:00.000Z',
      },
    ]);

    expect(trades).toHaveLength(1);
    expect(trades[0].currency).toBe('USD');
    expect(trades[0].pnlCurrency).toBeCloseTo(-7.65, 1);
    expect(trades[0].commission).toBe(-0.25);
    expect(trades[0].swap).toBe(-0.1);
    // Pips are price-based and must NOT be divided by 100
    expect(trades[0].pnlPips).toBe(-87.5);

    // Public leaderboard entry should expose isCentAccount: true for the Cent trader
    const lbEntry = LeaderboardService.getInstance()
      .getLeaderboard(50)
      .find(e => e.userId === 'u_cent_tester');
    expect(lbEntry).toBeDefined();
    expect(lbEntry?.isCentAccount).toBe(true);
  });
});
