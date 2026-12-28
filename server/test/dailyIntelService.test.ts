import { useMarketFixtures } from './marketFixtures.js';
import { describe, it, expect, beforeAll, onTestFinished, vi } from 'vitest';
import { LiveMarketFeedService } from '../src/market/liveMarketFeed.js';
import { DailyIntelService } from '../src/market/dailyIntelService.js';

function mockBid(symbol: 'EURUSD' | 'BTCUSD' | 'XAUUSD' | 'MCL1!' | 'ETHUSD', bid: number) {
  const timestamp = '2026-10-06T12:00:00Z';
  const spread = symbol === 'EURUSD' ? 0.00012 : symbol === 'BTCUSD' ? 12 : 0.02;
  const status = vi.spyOn(LiveMarketFeedService.getInstance(), 'getStatus').mockReturnValue({
    feedStatus: 'LIVE_NETWORK',
    lastSyncAt: timestamp,
    successfulSyncCount: 1,
    quotes: { [symbol]: { symbol, bid, ask: bid + spread, spread, source: 'LIVE_API', timestamp } },
  });
  onTestFinished(() => { status.mockRestore(); });
}

function expectTargets(
  output: ReturnType<DailyIntelService['generateCustomStrategy']>,
  bid: number,
  bias: 'STRONG_BULLISH' | 'STRONG_BEARISH',
  risk: number,
) {
  expect(output.bias).toBe(bias);
  const { currentPrice, stopLoss, takeProfit1, takeProfit2, takeProfit3 } = output.tacticalLevels;
  expect(currentPrice).toBe(bid);
  const step = bias === 'STRONG_BULLISH' ? risk : -risk;
  expect(stopLoss).toBeCloseTo(bid - step, 5);
  expect(takeProfit1).toBeCloseTo(bid + 3 * step, 5);
  expect(takeProfit2).toBeCloseTo(bid + 5 * step, 5);
  expect(takeProfit3).toBeCloseTo(bid + 7 * step, 5);
}

describe('DailyIntelService - Daily Trading Intelligence & Custom Strategy Plans', () => {
  useMarketFixtures();
  let service: DailyIntelService;
  beforeAll(() => { service = DailyIntelService.getInstance(); });

  it('should generate a comprehensive daily market intelligence report', async () => {
    mockBid('XAUUSD', 4123.45);
    const report = await service.getDailyReport('2026-10-06', true);
    expect(report).toBeDefined();
    expect(report.date).toBe('2026-10-06');
    expect(report.headline).toBeTruthy();
    expect(report.marketRegime).toBeTruthy();
    expect(report.macroSentimentScore).toBeGreaterThanOrEqual(0);
    expect(report.macroSentimentScore).toBeLessThanOrEqual(100);

    // Executive summary checks
    expect(report.executiveSummary.technicalHighlights.length).toBeGreaterThan(0);
    expect(report.executiveSummary.fundamentalThemes.length).toBeGreaterThan(0);
    expect(report.executiveSummary.riskWarnings.length).toBeGreaterThan(0);

    // ForexFactory digest checks
    expect(report.forexFactoryDigest).toBeDefined();
    expect(report.forexFactoryDigest.todayEvents).toBeInstanceOf(Array);

    // Major asset breakdown checks
    expect(report.assetAnalyses.length).toBeGreaterThanOrEqual(4);
    const goldAnalysis = report.assetAnalyses.find(a => a.symbol === 'XAUUSD');
    expect(goldAnalysis).toBeDefined();
    expect(goldAnalysis?.bias).toBe('STRONG_BULLISH');
    expect(goldAnalysis?.currentPrice).toBe(4123.45);
    expect(report.forexFactoryDigest.todayEvents.map(e => e.title)).toEqual(['Retail sales', 'Payrolls']);
    expect(goldAnalysis?.orderBlocks.demandZone.length).toBe(2);
    expect(goldAnalysis?.supportResistance.pivot).toBeGreaterThan(0);
  });

  it('should generate custom 1m scalping strategy on XAUUSD', () => {
    mockBid('XAUUSD', 4123.45);
    const output = service.generateCustomStrategy({
      symbol: 'XAUUSD',
      timeframe: '1m',
      tradingStyle: 'SCALPER',
      strategyModel: 'SMC_ORDER_BLOCK',
      riskTolerance: 'AGGRESSIVE',
      sessionFocus: 'NEW_YORK',
      accountSize: 25000,
    });

    expect(output).toBeDefined();
    expect(output.symbol).toBe('XAUUSD');
    expect(output.timeframe).toBe('1m');
    expect(output.tradingStyle).toBe('SCALPER');
    expect(output.strategyModel).toBe('SMC_ORDER_BLOCK');
    expect(output.bias).toBeTruthy();
    expect(output.tacticalLevels.entryZone[0]).toBeLessThanOrEqual(output.tacticalLevels.entryZone[1]);
    expect(output.tacticalLevels.stopLoss).toBeGreaterThan(0);
    expect(output.tacticalLevels.takeProfit1).toBeGreaterThan(0);
    expect(output.tacticalLevels.suggestedLotSize).toBeGreaterThan(0);
    expect(output.checklist.length).toBeGreaterThanOrEqual(4);
  });

  it.each([
    { bid: 1.1325, bias: 'STRONG_BULLISH' },
    { bid: 1.06884, bias: 'STRONG_BEARISH' },
  ] as const)('should generate custom 15m intraday trend-following strategy on EURUSD with 1:3 RR ($bias)', ({ bid, bias }) => {
    mockBid('EURUSD', bid);
    const output = service.generateCustomStrategy({
      symbol: 'EURUSD',
      timeframe: '15m',
      tradingStyle: 'INTRADAY',
      strategyModel: 'TREND_FOLLOWING',
      riskTolerance: 'RR_1_3',
      sessionFocus: 'LONDON',
      accountSize: 10000,
    });

    expect(output.symbol).toBe('EURUSD');
    expect(output.timeframe).toBe('15m');
    expect(output.tacticalLevels.riskRewardRatio).toMatch(/^1:3\.0 /);
    expect(output.tradeQualification).toBeDefined();
    expect(output.tradeQualification.canEnter).toBe(true);
    expect(output.tradeQualification.targetRR).toBe('1:3');
    expect(output.strategyNarrative.marketStructureContext).toContain('EMA');
    expectTargets(output, bid, bias, 0.0025);
  });

  it.each([
    { bid: 85000, bias: 'STRONG_BULLISH' },
    { bid: 48273, bias: 'STRONG_BEARISH' },
  ] as const)('should generate custom 4H swing strategy on BTCUSD with 1:7 RR ($bias)', ({ bid, bias }) => {
    mockBid('BTCUSD', bid);
    const output = service.generateCustomStrategy({
      symbol: 'BTCUSD',
      timeframe: '4H',
      tradingStyle: 'SWING',
      strategyModel: 'BREAKOUT_MOMENTUM',
      riskTolerance: 'RR_1_7',
      sessionFocus: 'ALL_SESSIONS',
      accountSize: 50000,
    });

    expect(output.symbol).toBe('BTCUSD');
    expect(output.timeframe).toBe('4H');
    expect(output.confluenceScore).toBeGreaterThanOrEqual(80);
    expect(output.tradeQualification.targetRR).toBe('1:7');
    expect(output.tacticalLevels.riskRewardRatio).toMatch(/^1:7\.0 /);
    expectTargets(output, bid, bias, 1575);
  });

  it('should generate custom 1H strategy on MCL1! (Micro WTI Crude Oil) with 1:5 RR', () => {
    mockBid('MCL1!', 71.42);
    const output = service.generateCustomStrategy({
      symbol: 'MCL1!',
      timeframe: '1H',
      tradingStyle: 'INTRADAY',
      strategyModel: 'SMC_ORDER_BLOCK',
      riskTolerance: 'RR_1_5',
      sessionFocus: 'NEW_YORK',
      accountSize: 20000,
    });

    expect(output.symbol).toBe('MCL1!');
    expect(output.timeframe).toBe('1H');
    expectTargets(output, 71.42, 'STRONG_BEARISH', 1.43);
    expect(output.tacticalLevels.entryZone[0]).toBeLessThanOrEqual(output.tacticalLevels.entryZone[1]);
    expect(output.tacticalLevels.suggestedLotSize).toBeGreaterThan(0);
    expect(output.tradeQualification.targetRR).toBe('1:5');
    expect(output.tradeQualification.directive).toContain('TRADE SETUP QUALIFIED');
  });

  it('keeps ETHUSD 1W stopLoss positive and sanitizes invalid symbol & accountSize', () => {
    mockBid('ETHUSD', 3500);
    const ethPlan = service.generateCustomStrategy({
      symbol: 'ETHUSD',
      timeframe: '1W',
      tradingStyle: 'POSITION',
      strategyModel: 'TREND_FOLLOWING',
      riskTolerance: 'RR_1_5',
      sessionFocus: 'ALL_SESSIONS',
      accountSize: -500,
    });

    expect(ethPlan.symbol).toBe('ETHUSD');
    expectTargets(ethPlan, 3500, 'STRONG_BULLISH', 450);
    expect(ethPlan.tacticalLevels.stopLoss).toBeGreaterThan(0);
    expect(ethPlan.tacticalLevels.takeProfit1).toBeGreaterThan(ethPlan.tacticalLevels.currentPrice);
    expect(ethPlan.tacticalLevels.suggestedLotSize).toBeGreaterThanOrEqual(0.01);

    const sanitizedPlan = service.generateCustomStrategy({
      symbol: '<script>alert(1)</script>',
      timeframe: '15m',
      tradingStyle: 'INTRADAY',
      strategyModel: 'SMC_ORDER_BLOCK',
      riskTolerance: 'RR_1_5',
      sessionFocus: 'LONDON',
      accountSize: Number.NaN,
    });
    expect(sanitizedPlan.symbol).toBe('XAUUSD');
    expect(Number.isFinite(sanitizedPlan.tacticalLevels.suggestedLotSize)).toBe(true);
  });
});
