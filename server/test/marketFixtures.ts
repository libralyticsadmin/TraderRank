import { afterAll, beforeAll, vi } from 'vitest';
import { LiveMarketFeedService } from '../src/market/liveMarketFeed.js';
import * as external from '../src/utils/externalCall.js';

export const calendarEvents = [
  { title: 'Retail sales', country: 'EUR', impact: 'Medium', date: '2026-10-06T10:00:00Z' },
  { title: 'Payrolls', country: 'USD', impact: 'High', date: '2026-10-06T12:30:00Z' },
];

export const prices: Record<string, number> = {
  EURUSD: 1.08234, USDJPY: 151.32, GBPUSD: 1.2701,
  XAUUSD: 4030.25, BTCUSD: 49746.14, 'MCL1!': 71.42,
};

const scanners: Record<string, [string, string][]> = {
  forex: [['FX:EURUSD', 'EURUSD'], ['FX:USDJPY', 'USDJPY'], ['FX:GBPUSD', 'GBPUSD']],
  cfd: [['OANDA:XAUUSD', 'XAUUSD'], ['FX:USOIL', 'MCL1!']],
  crypto: [['BINANCE:BTCUSDT', 'BTCUSD']],
};

export const marketResponse: typeof external.instrumentedFetch = async (provider, url, init) => {
  if (provider === 'forexfactory') return Response.json(calendarEvents);
  if (provider === 'crypto') return Response.json({ data: { amount: String(prices.BTCUSD) } });
  if (provider !== 'tradingview') throw new Error(`Unexpected provider: ${provider}`);
  const scanner = new URL(url).pathname.split('/')[1];
  const { symbols } = JSON.parse(String(init?.body));
  return Response.json({
    data: scanners[scanner].filter(([ticker]) => symbols.tickers.includes(ticker)).map(([s, symbol]) => ({
      s, d: [symbol, prices[symbol], prices[symbol] - 0.01, prices[symbol] + 0.01],
    })),
  });
};

// Suppress the constructor's unawaited poll, then load a complete snapshot before assertions.
export function useMarketFixtures() {
  beforeAll(async () => {
    vi.stubEnv('META_API_TOKEN', '');
    vi.stubEnv('ALLTICK_API_TOKEN', '');
    vi.spyOn(external, 'instrumentedFetch').mockImplementation(marketResponse);
    const startup = vi.spyOn(LiveMarketFeedService.prototype, 'fetchRealRates').mockResolvedValue(false);
    const feed = LiveMarketFeedService.getInstance();
    feed.stopBackgroundSync();
    startup.mockRestore();
    await feed.fetchRealRates();
  });

  afterAll(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
}
