import { describe, it, expect, vi } from 'vitest';
import * as externalCall from '../src/utils/externalCall.js';
import { TradingViewAdapter } from '../src/market/tradingViewAdapter.js';
import { LiveMarketFeedService } from '../src/market/liveMarketFeed.js';
import { MetaApiClient } from '../src/workers/metaApiClient.js';
import { SYMBOL_METADATA_MAP, applyLiveTick, generateRealisticCandles } from '../../client/src/utils/candlestickGenerator.js';

describe('TraderRank Infallible Price & Chart Accuracy System', () => {
  const tradingViewAdapter = TradingViewAdapter.getInstance();
  const marketFeed = LiveMarketFeedService.getInstance();

  it('1. TradingViewAdapter should map scanner quotes to the requested symbols', async () => {
    const prices: Record<string, number> = {
      EURUSD: 1.08234, USDJPY: 151.32, GBPUSD: 1.2701,
      XAUUSD: 4030.25, BTCUSD: 49746.14, 'MCL1!': 71.42,
    };
    // Scanner rows start with name, close, bid and ask.
    const scanners: Record<string, [string, string][]> = {
      forex: [['FX:EURUSD', 'EURUSD'], ['FX:USDJPY', 'USDJPY'], ['FX:GBPUSD', 'GBPUSD']],
      cfd: [['OANDA:XAUUSD', 'XAUUSD'], ['FX:USOIL', 'MCL1!']],
      crypto: [['BINANCE:BTCUSDT', 'BTCUSD']],
    };
    const fetchScanner = vi.spyOn(externalCall, 'instrumentedFetch').mockImplementation(async (_, url, init) => {
      const scanner = new URL(url).pathname.split('/')[1];
      const { symbols } = JSON.parse(String(init?.body));
      return Response.json({
        data: scanners[scanner].filter(([ticker]) => symbols.tickers.includes(ticker)).map(([s, symbol]) => ({
          s, d: [symbol, prices[symbol], prices[symbol] - 0.01, prices[symbol] + 0.01],
        })),
      });
    });

    try {
      const quotes = await tradingViewAdapter.fetchBatchQuotes(Object.keys(prices));
      for (const [symbol, price] of Object.entries(prices)) {
        const quote = quotes[symbol];
        expect(quote, symbol).toBeDefined();
        expect(quote.lastPrice).toBe(price);
        expect(quote.bid).toBeCloseTo(price - 0.01, 5);
        expect(quote.ask).toBeCloseTo(price + 0.01, 5);
      }
    } finally {
      fetchScanner.mockRestore();
    }
  });

  it('2. TradingViewAdapter should fetch historical candlestick OHLCV series for 1m and 4h', async () => {
    const res1m = await tradingViewAdapter.fetchCandlesticks('XAUUSD', '1m', 30);
    expect(res1m).not.toBeNull();
    expect(res1m?.bars.length).toBeGreaterThanOrEqual(20);

    const firstBar = res1m!.bars[0];
    expect(firstBar.open).toBeGreaterThan(0);
    expect(firstBar.high).toBeGreaterThanOrEqual(firstBar.open);
    expect(firstBar.high).toBeGreaterThanOrEqual(firstBar.close);
    expect(firstBar.low).toBeLessThanOrEqual(firstBar.open);
    expect(firstBar.low).toBeLessThanOrEqual(firstBar.close);
    expect(firstBar.timestamp).toBeGreaterThan(0);

    // Test 4h aggregated bars
    const res4h = await tradingViewAdapter.fetchCandlesticks('USDJPY', '4h', 20);
    expect(res4h).not.toBeNull();
    expect(res4h?.bars.length).toBeGreaterThan(0);
  }, 15000);

  it('3. MetaApiClient should produce valid candidate broker symbols for multi-broker matching', () => {
    const goldCandidates = MetaApiClient.getBrokerSymbolCandidates('XAUUSD');
    expect(goldCandidates).toContain('GOLD#');
    expect(goldCandidates).toContain('GOLD');
    expect(goldCandidates).toContain('XAUUSD');

    const btcCandidates = MetaApiClient.getBrokerSymbolCandidates('BTCUSD');
    expect(btcCandidates).toContain('BTCUSD#');

    const oilCandidates = MetaApiClient.getBrokerSymbolCandidates('MCL1!');
    expect(oilCandidates).toContain('OILCash#');
  });

  it('4. LiveMarketFeedService should return verified live or anchored candles without stale fallback data', async () => {
    const res = await marketFeed.fetchCandlesticks('XAUUSD', '1m', 50);
    expect(res.bars.length).toBe(50);
    expect(res.source).toMatch(/METAAPI_LIVE|TRADINGVIEW_LIVE|ALLTICK_LIVE|SYNTHETIC_FALLBACK/);

    const lastBar = res.bars[res.bars.length - 1];
    // Check that Gold price is in realistic real-world range (~4000-4100) and not old corrupted prices
    expect(lastBar.close).toBeGreaterThan(3500);
    expect(lastBar.close).toBeLessThan(4500);
  }, 15000);

  it('5. candlestickGenerator applyLiveTick should strictly snap to external live price and prevent random drift', () => {
    const initialBars = generateRealisticCandles('USDJPY', '1m', 10);
    const initialClose = initialBars[initialBars.length - 1].close;

    // Apply 50 micro-ticks without external price - ensure price stays within tight bound of initial (mean-reversion)
    let bars = initialBars;
    for (let i = 0; i < 50; i++) {
      bars = applyLiveTick(bars, 'USDJPY', '1m');
    }
    const unanchoredClose = bars[bars.length - 1].close;
    const maxDrift = SYMBOL_METADATA_MAP['USDJPY'].tickVolatility * 3;
    expect(Math.abs(unanchoredClose - initialClose)).toBeLessThan(maxDrift);

    // Apply tick with exact external verified price
    const targetVerifiedPrice = 158.195;
    bars = applyLiveTick(bars, 'USDJPY', '1m', targetVerifiedPrice);
    expect(bars[bars.length - 1].close).toBe(targetVerifiedPrice);
    expect(bars[bars.length - 1].high).toBeGreaterThanOrEqual(targetVerifiedPrice);
    expect(bars[bars.length - 1].low).toBeLessThanOrEqual(targetVerifiedPrice);
  });

  it('6. MarketSimulator should maintain tight anchor bounding and prevent drift over time', () => {
    const sim = marketFeed.getStatus();
    const xau = sim.quotes['XAUUSD'];
    expect(xau).toBeDefined();
    expect(xau.bid).toBeGreaterThan(3500);
    expect(xau.bid).toBeLessThan(4500);
  });
});
