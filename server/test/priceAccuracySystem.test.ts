import { MarketSimulator } from '../src/workers/marketSimulator.js';
import { describe, it, expect, onTestFinished, vi } from 'vitest';
import { prices, useMarketFixtures } from './marketFixtures.js';
import { TradingViewAdapter } from '../src/market/tradingViewAdapter.js';
import { LiveMarketFeedService } from '../src/market/liveMarketFeed.js';
import { MetaApiClient } from '../src/workers/metaApiClient.js';
import { SYMBOL_METADATA_MAP, applyLiveTick, generateRealisticCandles } from '../../client/src/utils/candlestickGenerator.js';

describe('TraderRank Infallible Price & Chart Accuracy System', () => {
  const tradingViewAdapter = TradingViewAdapter.getInstance();
  useMarketFixtures();

  it('1. TradingViewAdapter should map scanner quotes to the requested symbols', async () => {
    const quotes = await tradingViewAdapter.fetchBatchQuotes(Object.keys(prices));
    for (const [symbol, price] of Object.entries(prices)) {
      const quote = quotes[symbol];
      expect(quote, symbol).toBeDefined();
      expect(quote.lastPrice).toBe(price);
      expect(quote.bid).toBeCloseTo(price - 0.01, 5);
      expect(quote.ask).toBeCloseTo(price + 0.01, 5);
    }
  });

  it('2. TradingViewAdapter should fetch historical candlestick OHLCV series for 1m and 4h', async () => {
    const res1m = await tradingViewAdapter.fetchCandlesticks('XAUUSD', '1m', 30);
    expect(res1m).not.toBeNull();
    expect(res1m?.bars.length).toBeGreaterThanOrEqual(20);

    const firstBar = res1m!.bars[0];
    expect(res1m!.bars.at(-1)?.close).toBe(prices.XAUUSD);
    expect(firstBar.open).toBeGreaterThan(0);
    expect(firstBar.high).toBeGreaterThanOrEqual(firstBar.open);
    expect(firstBar.high).toBeGreaterThanOrEqual(firstBar.close);
    expect(firstBar.low).toBeLessThanOrEqual(firstBar.open);
    expect(firstBar.low).toBeLessThanOrEqual(firstBar.close);
    expect(firstBar.timestamp).toBeGreaterThan(0);

    // Test 4h aggregated bars
    const res4h = await tradingViewAdapter.fetchCandlesticks('USDJPY', '4h', 20);
    expect(res4h).not.toBeNull();
    expect(res4h?.bars).toHaveLength(20);
    expect(res4h?.bars.at(-1)?.close).toBe(prices.USDJPY);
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
    const res = await LiveMarketFeedService.getInstance().fetchCandlesticks('XAUUSD', '1m', 50);
    expect(res.bars.length).toBe(50);

    const lastBar = res.bars[res.bars.length - 1];
    expect(res.source).toBe('TRADINGVIEW_LIVE');
    expect(lastBar.close).toBe(prices.XAUUSD);
  }, 15000);

  it('5. candlestickGenerator applyLiveTick should strictly snap to external live price and prevent random drift', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-06T12:00:15Z'));
    let seed = 42;
    const random = vi.spyOn(Math, 'random').mockImplementation(() => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    });
    onTestFinished(() => { random.mockRestore(); vi.useRealTimers(); });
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

  it('keeps simulated gold ticks bounded around the starting bid', () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.99);
    onTestFinished(() => { random.mockRestore(); vi.useRealTimers(); });
    const simulator = new MarketSimulator();
    const anchor = simulator.getPrice('XAUUSD').bid;
    vi.advanceTimersByTime(60_000);
    const { bid } = simulator.getPrice('XAUUSD');
    expect(bid).toBeGreaterThan(anchor);
    expect(bid - anchor).toBeLessThanOrEqual(0.60);
  });

  it('6. Market feed should preserve the scanner gold bid and ask', () => {
    const sim = LiveMarketFeedService.getInstance().getStatus();
    const xau = sim.quotes['XAUUSD'];
    expect(xau).toBeDefined();
    expect(xau.bid).toBe(4030.24);
    expect(xau.ask).toBe(4030.26);
  });
});
