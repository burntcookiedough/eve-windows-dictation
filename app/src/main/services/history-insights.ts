import type Database from 'better-sqlite3';
import {
  addLocalDays,
  buildPhraseStats,
  getLocalDayKey,
  getLocalDayStart,
  getRangeStart,
} from '../../shared/insights.js';
import type { InsightSourceEntry, InsightsEntryStat, InsightsRange, InsightsResponse } from '../../shared/types.js';
import type { InsightsLedger } from './history-insights-ledger.js';
import {
  buildSummary,
  buildTrends,
  computeCurrentStreak,
  emptyDailyRow,
  safeCount,
  toEntryStat,
} from './history-insights-math.js';
import { mapInsightSourceEntry } from './history-records.js';

const INSIGHTS_PHRASE_ENTRY_LIMIT = 5000;

export function buildInsights(db: Database.Database, ledger: InsightsLedger, range: InsightsRange, now: number): InsightsResponse {
  ledger.catchUpForRead();

  const generatedAt = Number.isFinite(now) ? now : Date.now();
  const rangeStart = getRangeStart(range, generatedAt);
  const dayStart = rangeStart === null ? null : getLocalDayKey(rangeStart);
  const rows = ledger.dailyRows(dayStart);
  const trends = buildTrends(rows, range, generatedAt);
  const summary = buildSummary(rows);
  const indexing = ledger.indexingStatus();
  const commonWords = ledger.commonWords(dayStart, 18);
  const sourceEntries = getSourceEntries(db, rangeStart, INSIGHTS_PHRASE_ENTRY_LIMIT);
  const commonPhrases = buildPhraseStats(sourceEntries, 12);
  const longestEntries = getLongestEntries(db, rangeStart, 5);
  const slowestEntries = getSlowestEntries(db, rangeStart, 5);

  const response: InsightsResponse = {
    range,
    generatedAt,
    hasData: summary.totalDictations > 0,
    indexing,
    summary,
    trends,
    commonWords,
    commonPhrases,
    longestEntries,
    slowestEntries,
  };

  if (!indexing.isIndexing) {
    response.hourlyDictations = getHourlyDictations(db, rangeStart);
    response.yearActivity = getYearActivity(ledger, generatedAt);
    response.currentStreakDays = computeCurrentStreak(ledger.dailyRows(null), generatedAt);
    if (range !== 'all') {
      response.previousPeriodWords = ledger.previousPeriodWords(range, generatedAt);
    }
    const fastestEntry = getFastestEntry(db, rangeStart);
    if (fastestEntry) response.fastestEntry = fastestEntry;
  }

  return response;
}

function getYearActivity(ledger: InsightsLedger, now: number): Array<{ date: string; words: number; dictations: number }> {
  const today = getLocalDayStart(now);
  const mondayOffset = (new Date(today).getDay() + 6) % 7;
  const start = addLocalDays(addLocalDays(today, -52 * 7), -mondayOffset);
  const rows = ledger.dailyRows(getLocalDayKey(start));
  const rowByDay = new Map(rows.map((row) => [row.day, row]));
  const activity: Array<{ date: string; words: number; dictations: number }> = [];

  for (let day = start; day <= today; day = addLocalDays(day, 1)) {
    const date = getLocalDayKey(day);
    const row = rowByDay.get(date) ?? emptyDailyRow(date);
    activity.push({ date, words: row.words, dictations: row.dictations });
  }

  return activity;
}

function getHourlyDictations(db: Database.Database, rangeStart: number | null): number[] {
  const whereClause = rangeStart === null ? '' : 'WHERE timestamp >= @rangeStart';
  const params = rangeStart === null ? {} : { rangeStart };
  const rows = db.prepare(`
    SELECT
      CAST(strftime('%H', timestamp / 1000.0, 'unixepoch', 'localtime') AS INTEGER) AS hour,
      COUNT(*) AS dictations
    FROM transcriptions
    ${whereClause}
    GROUP BY hour
  `).all(params) as Array<{ hour: number | null; dictations: number }>;
  const counts = Array.from({ length: 24 }, () => 0);

  for (const row of rows) {
    if (row.hour !== null && row.hour >= 0 && row.hour < counts.length) {
      counts[row.hour] = safeCount(row.dictations);
    }
  }

  return counts;
}

function getFastestEntry(db: Database.Database, rangeStart: number | null): InsightsEntryStat | undefined {
  const whereClause = rangeStart === null ? '' : 'AND timestamp >= @rangeStart';
  const params = rangeStart === null ? {} : { rangeStart };
  const row = db.prepare(`
    SELECT id, timestamp, text, confidence, audioDuration, transcriptionTime, wordCount
    FROM transcriptions
    WHERE COALESCE(wordCount, 0) > 0
      AND COALESCE(audioDuration, 0) > 0
      ${whereClause}
    ORDER BY (wordCount / (audioDuration / 60.0)) DESC, timestamp DESC, id DESC
    LIMIT 1
  `).get(params);
  return row ? toEntryStat(mapInsightSourceEntry(row)) : undefined;
}

function getSourceEntries(db: Database.Database, rangeStart: number | null, limit: number): InsightSourceEntry[] {
  if (rangeStart === null) {
    return db.prepare(`
      SELECT id, timestamp, text, confidence, audioDuration, transcriptionTime, wordCount
      FROM transcriptions
      ORDER BY timestamp DESC, id DESC
      LIMIT @limit
    `).all({ limit }).map(mapInsightSourceEntry);
  }

  return db.prepare(`
      SELECT id, timestamp, text, confidence, audioDuration, transcriptionTime, wordCount
      FROM transcriptions
      WHERE timestamp >= @rangeStart
      ORDER BY timestamp DESC, id DESC
      LIMIT @limit
    `).all({ rangeStart, limit }).map(mapInsightSourceEntry);
}

function getLongestEntries(db: Database.Database, rangeStart: number | null, limit: number): InsightsEntryStat[] {
  const whereClause = rangeStart === null ? '' : 'WHERE timestamp >= @rangeStart';
  return db.prepare(`
    SELECT id, timestamp, text, confidence, audioDuration, transcriptionTime, wordCount
    FROM transcriptions
    ${whereClause}
    ORDER BY COALESCE(audioDuration, 0) DESC, COALESCE(wordCount, 0) DESC
    LIMIT @limit
  `).all({ rangeStart, limit }).map(mapInsightSourceEntry).map(toEntryStat);
}

function getSlowestEntries(db: Database.Database, rangeStart: number | null, limit: number): InsightsEntryStat[] {
  const whereClause = rangeStart === null ? '' : 'AND timestamp >= @rangeStart';
  return db.prepare(`
    SELECT id, timestamp, text, confidence, audioDuration, transcriptionTime, wordCount
    FROM transcriptions
    WHERE COALESCE(audioDuration, 0) > 0
      AND COALESCE(transcriptionTime, 0) > 0
      ${whereClause}
    ORDER BY (COALESCE(audioDuration, 0) / (COALESCE(transcriptionTime, 0) / 1000.0)) ASC,
      transcriptionTime DESC
    LIMIT @limit
  `).all({ rangeStart, limit }).map(mapInsightSourceEntry).map(toEntryStat);
}
