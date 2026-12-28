import { calendarEvents } from './marketFixtures.js';
import * as external from '../src/utils/externalCall.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ForexFactoryService } from '../src/market/forexFactoryService.js';

describe('ForexFactoryService - Economic Calendar & Scraper Ingestion', () => {
  let service: ForexFactoryService;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-06T12:00:00Z'));
    vi.spyOn(external, 'instrumentedFetch').mockImplementation(async () => Response.json(calendarEvents));
    service = new ForexFactoryService();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('should initialize as a singleton instance', () => {
    const s2 = ForexFactoryService.getInstance();
    expect(ForexFactoryService.getInstance()).toBe(s2);
  });

  it('should fetch calendar events and return structured economic calendar response', async () => {
    const calendar = await service.getCalendar({ forceRefresh: true });

    expect(calendar).toBeDefined();
    expect(calendar.events).toBeInstanceOf(Array);
    expect(calendar.events.length).toBeGreaterThan(0);
    expect(calendar.totalCount).toBe(calendar.events.length);
    expect(calendar.source).toBe('FOREX_FACTORY_LIVE');
    expect(calendar.events).toHaveLength(2);
    expect((await service.getCalendar()).source).toBe('FOREX_FACTORY_CACHED');
    expect(external.instrumentedFetch).toHaveBeenCalledTimes(1);
    expect(calendar.lastUpdated).toBeDefined();

    // Inspect first event structure
    const ev = calendar.events[0];
    expect(ev.id).toBeDefined();
    expect(ev.title).toBeDefined();
    expect(ev.country).toBeDefined();
    expect(ev.impact).toBeDefined();
    expect(typeof ev.timestamp).toBe('number');
    expect(typeof ev.isHighImpact).toBe('boolean');
    expect(typeof ev.hasPassed).toBe('boolean');
    expect(typeof ev.isUpcomingSoon).toBe('boolean');
    expect(typeof ev.timeUntilFormatted).toBe('string');
  });

  it('uses fallback events when the feed is unavailable', async () => {
    vi.mocked(external.instrumentedFetch).mockResolvedValueOnce(new Response(null, { status: 503 }));
    const calendar = await service.getCalendar();
    expect(calendar.source).toBe('FALLBACK');
    expect(calendar.events.length).toBeGreaterThan(0);
  });

  it('should filter events by country/currency correctly', async () => {
    const usdCalendar = await service.getCalendar({ country: 'USD' });
    expect(usdCalendar.events).toHaveLength(1);
    expect(usdCalendar.events.every(e => e.country === 'USD')).toBe(true);
  });

  it('should filter events by impact correctly', async () => {
    const highImpactCalendar = await service.getCalendar({ impact: 'HIGH' });
    expect(highImpactCalendar.events).toHaveLength(1);
    expect(highImpactCalendar.events.every(e => e.impact === 'HIGH')).toBe(true);
    expect(highImpactCalendar.events.every(e => e.isHighImpact === true)).toBe(true);
  });

  it('should identify next high impact upcoming event accurately', async () => {
    const calendar = await service.getCalendar();
    expect(calendar.nextHighImpactEvent).toMatchObject({
      title: 'Payrolls', isHighImpact: true, hasPassed: false, isUpcomingSoon: true,
    });
  });
});
