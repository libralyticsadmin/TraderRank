import { TradingViewAdapter } from '../src/market/tradingViewAdapter.js';
import { useMarketFixtures, marketResponse } from './marketFixtures.js';
import * as external from '../src/utils/externalCall.js';
import { describe, it, expect, beforeAll, vi, onTestFinished } from 'vitest';
import { LiveMarketFeedService } from '../src/market/liveMarketFeed.js';

describe('LiveMarketFeedService - Real Market Feed Integration', () => {
  useMarketFixtures();
  let service: LiveMarketFeedService;
  beforeAll(() => { service = LiveMarketFeedService.getInstance(); });

  it('should initialize and provide market quotes', () => {
    const status = service.getStatus();
    expect(status).toBeDefined();
    expect(status.quotes).toBeDefined();
    expect(status.quotes['EURUSD']).toBeDefined();
    expect(status.quotes['USDJPY']).toBeDefined();
    expect(status.quotes['XAUUSD']).toBeDefined();
    expect(status.quotes['BTCUSD']).toBeDefined();
  });

  it('should apply scanner prices and spreads', async () => {
    const result = await service.fetchRealRates();
    expect(result).toBe(true);

    const status = service.getStatus();
    expect(status.feedStatus).toBe('LIVE_NETWORK');

    const eurQuote = status.quotes['EURUSD'];
    expect(eurQuote.bid).toBe(1.07234);
    expect(eurQuote.ask).toBe(1.09234);
    expect(eurQuote.spread).toBeCloseTo(eurQuote.ask - eurQuote.bid, 5);
    expect(eurQuote.ask).toBeGreaterThan(eurQuote.bid);
    expect(eurQuote.spread).toBeGreaterThan(0);
  });

  it('uses benchmark quotes when the scanner is unavailable', async () => {
    const transport = vi.mocked(external.instrumentedFetch);
    transport.mockImplementation(async () => new Response(null, { status: 503 }));
    onTestFinished(async () => {
      transport.mockImplementation(marketResponse);
      await service.fetchRealRates();
    });
    expect(await service.fetchRealRates()).toBe(true);
    expect(service.getStatus().quotes.EURUSD).toMatchObject({ bid: 1.114, ask: 1.11404 });
  });

  it('uses the public FX backup when the adapter returns no quotes', async () => {
    const batch = vi.spyOn(TradingViewAdapter.getInstance(), 'fetchBatchQuotes').mockResolvedValueOnce({});
    onTestFinished(() => { batch.mockRestore(); });
    const transport = vi.mocked(external.instrumentedFetch);
    transport.mockImplementation(async provider => provider === 'fxrates'
      ? Response.json({ rates: { EUR: 0.8 } })
      : new Response(null, { status: 503 }));
    onTestFinished(async () => {
      transport.mockImplementation(marketResponse);
      await service.fetchRealRates();
    });
    expect(await service.fetchRealRates()).toBe(true);
    expect(service.getStatus().quotes.EURUSD).toMatchObject({ bid: 1.24994, ask: 1.25006 });
  });

  it('should format quotes with proper precision and timestamps', () => {
    const status = service.getStatus();
    const jpyQuote = status.quotes['USDJPY'];
    expect(jpyQuote.bid).toBe(151.31);
    expect(new Date(jpyQuote.timestamp).getTime()).not.toBeNaN();
  });
});
