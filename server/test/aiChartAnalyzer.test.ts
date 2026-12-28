import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AiChartAnalyzer } from '../src/market/aiChartAnalyzer.js';
import type { ICandleProvider } from '../src/market/aiChartAnalyzer.js';

describe('AiChartAnalyzer - Multi-Timeframe Chart Analysis (15m, 4h, 1D, 1W)', () => {
  const fetchCandlesticks = vi.fn<ICandleProvider['fetchCandlesticks']>(async (
    symbol = 'USDJPY', timeframe = '15m', count = 60,
  ) => {
    const end = Date.parse('2026-10-06T12:00:00Z');
    const step = symbol === 'USDJPY' ? 0.01 : 0.0001;
    const seconds: Record<string, number> = { '15m': 900, '4h': 14400, '1D': 86400, '1W': 604800 };
    const interval = seconds[timeframe];
    if (!interval) throw new Error(`Unexpected timeframe: ${timeframe}`);
    const bars = Array.from({ length: count }, (_, i) => {
      const offset = count - 1 - i;
      const close = (symbol === 'USDJPY' ? 151.32 : 1.085) - offset * step;
      return {
        timestamp: end / 1000 - offset * interval, open: close - step, close,
        high: close + 2 * step, low: close - 2 * step, volume: 1000 + i,
      };
    });
    return { symbol, timeframe, bars, source: 'ALLTICK_LIVE', lastUpdated: new Date(end).toISOString() };
  });
  let analyzer: AiChartAnalyzer;
  beforeEach(() => {
    fetchCandlesticks.mockClear();
    analyzer = new AiChartAnalyzer({ fetchCandlesticks });
  });

  it('performs full AI multi-timeframe analysis on USDJPY', async () => {
    const report = await analyzer.analyzeSymbol('USDJPY', true);

    expect(report).toBeDefined();
    expect(report.symbol).toBe('USDJPY');
    expect(typeof report.confluenceScore).toBe('number');
    expect(report.confluenceScore).toBeGreaterThanOrEqual(0);
    expect(report.confluenceScore).toBeLessThanOrEqual(100);
    expect(['STRONG_BUY', 'BUY', 'NEUTRAL', 'SELL', 'STRONG_SELL']).toContain(report.bias);

    // Verify all 4 timeframes are analyzed
    expect(report.timeframes.m15).toBeDefined();
    expect(report.timeframes.m15.timeframe).toBe('15m');
    expect(['BULLISH', 'BEARISH', 'RANGING', 'BREAKOUT']).toContain(report.timeframes.m15.sentiment);
    expect(typeof report.timeframes.m15.rsi).toBe('number');

    expect(report.timeframes.h4).toBeDefined();
    expect(report.timeframes.h4.timeframe).toBe('4h');
    expect(['BULLISH', 'BEARISH', 'RANGING', 'BREAKOUT']).toContain(report.timeframes.h4.sentiment);

    expect(report.timeframes.d1).toBeDefined();
    expect(report.timeframes.d1.timeframe).toBe('1D');
    expect(['BULLISH', 'BEARISH', 'RANGING', 'BREAKOUT']).toContain(report.timeframes.d1.sentiment);

    expect(report.timeframes.w1).toBeDefined();
    expect(report.timeframes.w1.timeframe).toBe('1W');
    expect(['BULLISH', 'BEARISH', 'RANGING', 'BREAKOUT']).toContain(report.timeframes.w1.sentiment);

    // Verify Key Support / Resistance & Tactical Blueprint
    expect(report.keyLevels).toBeDefined();
    expect(report.keyLevels.pivot).toBeGreaterThan(0);
    expect(report.keyLevels.r1).toBeGreaterThanOrEqual(report.keyLevels.pivot);
    expect(report.keyLevels.r2).toBeGreaterThanOrEqual(report.keyLevels.r1);
    expect(report.keyLevels.s1).toBeLessThanOrEqual(report.keyLevels.pivot);
    expect(report.keyLevels.s2).toBeLessThanOrEqual(report.keyLevels.s1);

    expect(report.keyLevels.entryZone.length).toBe(2);
    expect(report.keyLevels.stopLoss).toBeGreaterThan(0);
    expect(report.keyLevels.tp2).toBeGreaterThan(0);

    // Strictly monotonic TP ordering and valid R1/S1 relative to spot
    const spot = report.timeframes.m15.currentPrice;
    expect(spot).toBe(151.32);
    expect(report.keyLevels.r1).toBeGreaterThan(spot);
    expect(report.keyLevels.r2).toBeGreaterThan(report.keyLevels.r1);
    expect(report.keyLevels.s1).toBeLessThan(spot);
    expect(report.keyLevels.s2).toBeLessThan(report.keyLevels.s1);
    const isBull =
      report.bias === 'STRONG_BUY' ||
      report.bias === 'BUY' ||
      (report.bias === 'NEUTRAL' && spot >= report.keyLevels.pivot);
    if (isBull) {
      expect(report.keyLevels.stopLoss).toBeLessThan(report.keyLevels.entryZone[0]);
      expect(report.keyLevels.tp1).toBeGreaterThan(report.keyLevels.entryZone[1]);
      expect(report.keyLevels.tp2).toBeGreaterThan(report.keyLevels.tp1);
      expect(report.keyLevels.tp3).toBeGreaterThan(report.keyLevels.tp2);
    } else {
      expect(report.keyLevels.stopLoss).toBeGreaterThan(report.keyLevels.entryZone[1]);
      expect(report.keyLevels.tp1).toBeLessThan(report.keyLevels.entryZone[0]);
      expect(report.keyLevels.tp2).toBeLessThan(report.keyLevels.tp1);
      expect(report.keyLevels.tp3).toBeLessThan(report.keyLevels.tp2);
    }

    // Verify narrative and catalysts
    expect(report.summary.length).toBeGreaterThan(20);
    expect(report.tacticalPlan.length).toBeGreaterThan(20);
    expect(report.riskToRewardRatio).toMatch(/1 : \d/);
    expect(report.catalystsAndRisks.length).toBeGreaterThan(0);
  }, 15000);

  it('caches analysis report on subsequent calls unless forceRefresh is set', async () => {
    const rep1 = await analyzer.analyzeSymbol('EURUSD', false);
    const rep2 = await analyzer.analyzeSymbol('EURUSD', false);

    expect(rep1.timestamp).toBe(rep2.timestamp);
    expect(fetchCandlesticks).toHaveBeenCalledTimes(4);
    await analyzer.analyzeSymbol('EURUSD', true);
    expect(fetchCandlesticks).toHaveBeenCalledTimes(8);
  });
});
