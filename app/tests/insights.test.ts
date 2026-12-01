import { describe, expect, test } from 'bun:test';
import {
  addLocalDays,
  buildPhraseStats,
  buildTrendPoints,
  calcProcessingRatio,
  calcWordsPerMinute,
  countWords,
  formatDayUnit,
  getLocalDayKey,
  getRangeStart,
  isInsightsRange,
  tokenizeInsightWords,
} from '../src/shared/insights.js';
import type { InsightSourceEntry } from '../src/shared/types.js';

function entry(
  id: string,
  timestamp: number,
  text: string,
  audioDuration: number,
  transcriptionTime: number,
  confidence = 0.9
): InsightSourceEntry {
  return {
    id,
    timestamp,
    text,
    audioDuration,
    transcriptionTime,
    confidence,
    wordCount: countWords(text),
  };
}

describe('insights helpers', () => {
  test('accepts only supported IPC range values', () => {
    expect(isInsightsRange('today')).toBe(true);
    expect(isInsightsRange('7d')).toBe(true);
    expect(isInsightsRange('30d')).toBe(true);
    expect(isInsightsRange('90d')).toBe(true);
    expect(isInsightsRange('1y')).toBe(true);
    expect(isInsightsRange('all')).toBe(true);
    expect(isInsightsRange('week')).toBe(false);
    expect(isInsightsRange(null)).toBe(false);
    expect(isInsightsRange({ range: '7d' })).toBe(false);
  });

  test('counts words from trimmed whitespace-separated text', () => {
    expect(countWords('')).toBe(0);
    expect(countWords('   one   two\nthree  ')).toBe(3);
  });

  test('calculates weighted speaking and processing performance metrics', () => {
    expect(calcWordsPerMinute(120, 60)).toBe(120);
    expect(calcWordsPerMinute(10, 0)).toBe(0);
    expect(calcWordsPerMinute(-10, 60)).toBe(0);
    expect(calcWordsPerMinute(Number.POSITIVE_INFINITY, 60)).toBe(0);
    expect(calcProcessingRatio(30, 15000)).toBe(2);
    expect(calcProcessingRatio(30, 0)).toBe(0);
    expect(calcProcessingRatio(-30, 15000)).toBe(0);
    expect(calcProcessingRatio(30, Number.NaN)).toBe(0);
  });

  test('tokenizes common words with stop-word filtering', () => {
    expect(tokenizeInsightWords('The quick, quick dictation for the project.')).toEqual([
      'quick',
      'quick',
      'dictation',
      'project',
    ]);
  });

  test('builds common short phrases after stop-word filtering', () => {
    const phrases = buildPhraseStats([
      { text: 'quick dictation project quick dictation' },
      { text: 'quick dictation workflow' },
    ]);

    expect(phrases[0]).toEqual({ text: 'quick dictation', count: 3 });
  });

  test('groups trend points into local day buckets and fills fixed ranges', () => {
    const now = new Date(2026, 6, 1, 12).getTime();
    const yesterday = new Date(2026, 5, 30, 9).getTime();
    const today = new Date(2026, 6, 1, 8).getTime();

    const trends = buildTrendPoints(
      [
        entry('a', yesterday, 'yesterday words', 30, 10000),
        entry('b', today, 'today has four words', 60, 30000),
      ],
      '7d',
      now
    );

    expect(trends).toHaveLength(7);
    expect(trends.at(-1)?.date).toBe(getLocalDayKey(now));
    expect(trends.at(-1)?.words).toBe(4);
    expect(trends.find((point) => point.date === getLocalDayKey(yesterday))?.dictations).toBe(1);
  });

  test('uses local midnight for range starts', () => {
    const now = new Date(2026, 6, 1, 17, 30).getTime();
    expect(getRangeStart('today', now)).toBe(new Date(2026, 6, 1).getTime());
    expect(getRangeStart('7d', now)).toBe(new Date(2026, 5, 25).getTime());
    expect(getRangeStart('90d', now)).toBe(new Date(2026, 3, 3).getTime());
    expect(getRangeStart('1y', now)).toBe(new Date(2025, 6, 2).getTime());
    expect(getRangeStart('all', now)).toBeNull();
  });

  test('fills 90-day and one-year trends through today', () => {
    const now = new Date(2026, 6, 1, 12).getTime();
    const day = new Date(2026, 6, 1, 8).getTime();

    const ninetyDays = buildTrendPoints([entry('recent', day, 'three useful words', 30, 10000)], '90d', now);
    const year = buildTrendPoints([], '1y', now);

    expect(ninetyDays).toHaveLength(90);
    expect(ninetyDays.at(-1)).toMatchObject({ date: '2026-07-01', words: 3, dictations: 1 });
    expect(year).toHaveLength(365);
    expect(year.at(0)?.date).toBe('2025-07-02');
    expect(year.at(-1)?.date).toBe('2026-07-01');
  });

  test('uses calendar days across daylight-saving transitions', () => {
    const originalTimezone = process.env.TZ;
    process.env.TZ = 'America/New_York';

    try {
      const springForward = new Date(2026, 2, 8).getTime();
      const nextDay = addLocalDays(springForward, 1);
      expect(getLocalDayKey(nextDay)).toBe('2026-03-09');
      expect(nextDay - springForward).toBe(23 * 60 * 60 * 1000);

      const now = new Date(2026, 2, 10, 12).getTime();
      expect(getLocalDayKey(getRangeStart('7d', now)!)).toBe('2026-03-04');
      expect(buildTrendPoints([], '7d', now).map(({ date }) => date)).toEqual([
        '2026-03-04',
        '2026-03-05',
        '2026-03-06',
        '2026-03-07',
        '2026-03-08',
        '2026-03-09',
        '2026-03-10',
      ]);
    } finally {
      if (originalTimezone === undefined) delete process.env.TZ;
      else process.env.TZ = originalTimezone;
    }
  });

  test('keeps sparse fixed-range buckets explicit and finite', () => {
    const now = new Date(2026, 6, 1, 12).getTime();
    const trends = buildTrendPoints([
      entry('one', now, 'one record', 30, 1000),
      entry('malformed', new Date(2026, 5, 29, 12).getTime(), 'bad record', Number.NaN, Number.POSITIVE_INFINITY),
    ], '7d', now);

    expect(trends).toHaveLength(7);
    expect(trends.map((trend) => trend.date)).toEqual([
      '2026-06-25',
      '2026-06-26',
      '2026-06-27',
      '2026-06-28',
      '2026-06-29',
      '2026-06-30',
      '2026-07-01',
    ]);
    expect(trends.find((trend) => trend.date === '2026-06-28')?.audioSeconds).toBe(0);
    expect(trends.find((trend) => trend.date === '2026-06-29')?.audioSeconds).toBe(0);
    expect(trends.find((trend) => trend.date === '2026-07-01')?.audioSeconds).toBe(30);
    for (const trend of trends) {
      expect(Number.isFinite(trend.audioSeconds)).toBe(true);
      expect(Number.isFinite(trend.processingMs)).toBe(true);
      expect(Number.isFinite(trend.avgWpm)).toBe(true);
      expect(trend.audioSeconds).toBeGreaterThanOrEqual(0);
      expect(trend.processingMs).toBeGreaterThanOrEqual(0);
    }
  });

  test('saturates extreme bucket sums without producing Infinity', () => {
    const now = new Date(2026, 6, 1, 12).getTime();
    const first = { ...entry('max-one', now, 'one', Number.MAX_VALUE, Number.MAX_VALUE), wordCount: Number.MAX_VALUE };
    const second = { ...entry('max-two', now, 'two', Number.MAX_VALUE, Number.MAX_VALUE), wordCount: Number.MAX_VALUE };
    const [trend] = buildTrendPoints([first, second], 'today', now);

    expect(trend?.words).toBe(Number.MAX_VALUE);
    expect(trend?.audioSeconds).toBe(Number.MAX_VALUE);
    expect(trend?.processingMs).toBe(Number.MAX_VALUE);
    expect(Number.isFinite(trend?.words)).toBe(true);
    expect(Number.isFinite(trend?.audioSeconds)).toBe(true);
    expect(Number.isFinite(trend?.processingMs)).toBe(true);
  });

  test('formats day units as singular only for count 1', () => {
    expect(formatDayUnit(0)).toBe('days');
    expect(formatDayUnit(1)).toBe('day');
    expect(formatDayUnit(2)).toBe('days');
    expect(formatDayUnit(null)).toBe('days');
    expect(formatDayUnit(undefined)).toBe('days');
    expect(formatDayUnit(Number.NaN)).toBe('days');
  });

});
