import {
  addLocalDays,
  calcProcessingRatio,
  calcWordsPerMinute,
  countWords,
  formatTrendLabel,
  getInsightsRangeDayCount,
  getLocalDayKey,
  getRangeStart,
} from '../../shared/insights.js';
import type {
  InsightSourceEntry,
  InsightsEntryStat,
  InsightsRange,
  InsightsSummary,
  InsightsTrendPoint,
} from '../../shared/types.js';

export interface DailyRollupRow {
  day: string;
  dictations: number;
  words: number;
  audioSeconds: number;
  processingMs: number;
  confidenceSum: number;
  confidenceCount: number;
}

export function normalizeDailyRow(row: DailyRollupRow): DailyRollupRow {
  return {
    day: typeof row.day === 'string' ? row.day : '',
    dictations: safeCount(row.dictations),
    words: safeCount(row.words),
    audioSeconds: safeNonNegative(row.audioSeconds),
    processingMs: safeNonNegative(row.processingMs),
    confidenceSum: safeNonNegative(row.confidenceSum),
    confidenceCount: safeCount(row.confidenceCount),
  };
}

export function safeCount(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

export function safeNonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export function safeConfidence(sum: number, count: number): number {
  if (!Number.isFinite(sum) || !Number.isFinite(count) || count <= 0) return 0;
  const clamped = Math.min(1, Math.max(0, sum / count));
  return Math.round(clamped * 1e12) / 1e12;
}

export function safeAdd(first: number, second: number): number {
  const sum = first + second;
  return Number.isFinite(sum) ? sum : Number.MAX_VALUE;
}

export function emptyDailyRow(day: string): DailyRollupRow {
  return {
    day,
    dictations: 0,
    words: 0,
    audioSeconds: 0,
    processingMs: 0,
    confidenceSum: 0,
    confidenceCount: 0,
  };
}

export function buildRangeDayKeys(range: Exclude<InsightsRange, 'all'>, now: number): string[] {
  const start = getRangeStart(range, now) ?? now;
  const days = getInsightsRangeDayCount(range);
  return Array.from({ length: days }, (_, index) => getLocalDayKey(addLocalDays(start, index)));
}

export function computeCurrentStreak(rows: DailyRollupRow[], now: number): number {
  const activeDays = new Set(rows.filter((row) => row.dictations > 0).map((row) => row.day));
  let cursor = now;
  if (!activeDays.has(getLocalDayKey(cursor))) cursor = addLocalDays(cursor, -1);
  let streak = 0;
  while (activeDays.has(getLocalDayKey(cursor))) {
    streak += 1;
    cursor = addLocalDays(cursor, -1);
  }
  return streak;
}

export function computeLongestStreak(rows: DailyRollupRow[]): number {
  let longest = 0;
  let current = 0;
  let previousDay: string | null = null;

  for (const row of rows.filter((item) => item.dictations > 0)) {
    const isConsecutive = previousDay !== null && getNextLocalDayKey(previousDay) === row.day;
    if (isConsecutive) {
      current += 1;
    } else {
      current = 1;
    }
    longest = Math.max(longest, current);
    previousDay = row.day;
  }

  return longest;
}

function getNextLocalDayKey(dayKey: string): string {
  const [year, month, day] = dayKey.split('-').map(Number);
  const localMidnight = new Date(year ?? 0, (month ?? 1) - 1, day ?? 1).getTime();
  return getLocalDayKey(addLocalDays(localMidnight, 1));
}

export function toEntryStat(entry: InsightSourceEntry): InsightsEntryStat {
  const wordCount = safeCount(entry.wordCount ?? countWords(entry.text));
  const audioDuration = safeNonNegative(entry.audioDuration);
  const transcriptionTime = safeNonNegative(entry.transcriptionTime);
  return {
    id: entry.id,
    timestamp: entry.timestamp,
    text: entry.text,
    wordCount,
    audioDuration,
    transcriptionTime,
    processingRatio: calcProcessingRatio(audioDuration, transcriptionTime),
  };
}

export function buildTrends(rows: DailyRollupRow[], range: InsightsRange, now: number): InsightsTrendPoint[] {
  const normalizedRows = rows.map(normalizeDailyRow);
  const rowMap = new Map(normalizedRows.map((row) => [row.day, row]));
  const activeRows = range === 'all'
    ? normalizedRows
    : buildRangeDayKeys(range, now).map((day) => rowMap.get(day) ?? emptyDailyRow(day));

  return activeRows.map((row) => ({
    date: row.day,
    label: formatTrendLabel(row.day),
    dictations: row.dictations,
    words: row.words,
    audioSeconds: row.audioSeconds,
    processingMs: row.processingMs,
    avgWpm: calcWordsPerMinute(row.words, row.audioSeconds),
    avgConfidence: safeConfidence(row.confidenceSum, row.confidenceCount),
    avgProcessingRatio: calcProcessingRatio(row.audioSeconds, row.processingMs),
  }));
}

export function buildSummary(rows: DailyRollupRow[]): InsightsSummary {
  const normalizedRows = rows.map(normalizeDailyRow);
  const totalDictations = normalizedRows.reduce((sum, row) => safeAdd(sum, row.dictations), 0);
  const totalWords = normalizedRows.reduce((sum, row) => safeAdd(sum, row.words), 0);
  const totalAudioSeconds = normalizedRows.reduce((sum, row) => safeAdd(sum, row.audioSeconds), 0);
  const totalProcessingMs = normalizedRows.reduce((sum, row) => safeAdd(sum, row.processingMs), 0);
  const confidenceSum = normalizedRows.reduce((sum, row) => safeAdd(sum, row.confidenceSum), 0);
  const confidenceCount = normalizedRows.reduce((sum, row) => safeAdd(sum, row.confidenceCount), 0);
  const busiest = [...normalizedRows].sort((a, b) => b.words - a.words || b.dictations - a.dictations)[0];

  return {
    totalDictations,
    totalWords,
    totalAudioSeconds,
    totalProcessingMs,
    avgConfidence: safeConfidence(confidenceSum, confidenceCount),
    // Weighted by recorded audio duration so a one-word clip cannot skew the speaking pace.
    avgWpm: calcWordsPerMinute(totalWords, totalAudioSeconds),
    avgProcessingRatio: calcProcessingRatio(totalAudioSeconds, totalProcessingMs),
    avgWordsPerDictation: totalDictations > 0 ? totalWords / totalDictations : 0,
    longestStreakDays: computeLongestStreak(rows),
    busiestDay: busiest && busiest.dictations > 0
      ? {
          date: busiest.day,
          label: formatTrendLabel(busiest.day),
          words: busiest.words,
          dictations: busiest.dictations,
        }
      : undefined,
  };
}
