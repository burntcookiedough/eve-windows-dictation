import type Database from 'better-sqlite3';
import {
  addLocalDays,
  countWords,
  getInsightsRangeDayCount,
  getLocalDayKey,
  getRangeStart,
  sortWordStats,
  tokenizeInsightWords,
} from '../../shared/insights.js';
import type { InsightsRange, InsightsResponse, InsightsWordStat, TranscriptionEntry } from '../../shared/types.js';
import { normalizeDailyRow, safeCount, type DailyRollupRow } from './history-insights-math.js';
import { mapTranscriptionEntry, TRANSCRIPTION_COLUMNS } from './history-records.js';

const QUERY_CATCHUP_LIMIT = 1000;
const BACKGROUND_CATCHUP_LIMIT = 500;

export class InsightsLedger {
  private catchupTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly db: Database.Database) {}

  ensureTables(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS insights_daily_rollups (
        day TEXT PRIMARY KEY,
        dictations INTEGER NOT NULL,
        words INTEGER NOT NULL,
        audioSeconds REAL NOT NULL,
        processingMs INTEGER NOT NULL,
        confidenceSum REAL NOT NULL,
        confidenceCount INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS insights_word_counts (
        day TEXT NOT NULL,
        word TEXT NOT NULL,
        count INTEGER NOT NULL,
        PRIMARY KEY (day, word)
      );

      CREATE TABLE IF NOT EXISTS insights_processed_entries (
        id TEXT PRIMARY KEY,
        processedAt INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_insights_word_counts_word ON insights_word_counts(word);
    `);
  }

  prepareMigration(): void {
    const processed = this.db.prepare('SELECT COUNT(*) as count FROM insights_processed_entries').get() as { count: number };
    if (processed.count > 0) return;

    const rollups = this.db.prepare('SELECT COUNT(*) as count FROM insights_daily_rollups').get() as { count: number };
    const words = this.db.prepare('SELECT COUNT(*) as count FROM insights_word_counts').get() as { count: number };
    if (rollups.count === 0 && words.count === 0) return;

    this.db.prepare('DELETE FROM insights_daily_rollups').run();
    this.db.prepare('DELETE FROM insights_word_counts').run();
  }

  add(entry: TranscriptionEntry): void {
    const wordCount = entry.wordCount ?? countWords(entry.text);
    const day = getLocalDayKey(entry.timestamp);
    const confidence = Number.isFinite(entry.confidence) ? entry.confidence : 0;
    const confidenceCount = Number.isFinite(entry.confidence) ? 1 : 0;

    this.db.prepare(`
      INSERT INTO insights_daily_rollups (
        day,
        dictations,
        words,
        audioSeconds,
        processingMs,
        confidenceSum,
        confidenceCount
      )
      VALUES (@day, 1, @words, @audioSeconds, @processingMs, @confidenceSum, @confidenceCount)
      ON CONFLICT(day) DO UPDATE SET
        dictations = dictations + excluded.dictations,
        words = words + excluded.words,
        audioSeconds = audioSeconds + excluded.audioSeconds,
        processingMs = processingMs + excluded.processingMs,
        confidenceSum = confidenceSum + excluded.confidenceSum,
        confidenceCount = confidenceCount + excluded.confidenceCount
    `).run({
      day,
      words: wordCount,
      audioSeconds: entry.audioDuration || 0,
      processingMs: entry.transcriptionTime || 0,
      confidenceSum: confidence,
      confidenceCount,
    });

    const counts = new Map<string, number>();
    for (const word of tokenizeInsightWords(entry.text)) {
      counts.set(word, (counts.get(word) ?? 0) + 1);
    }

    const stmt = this.db.prepare(`
      INSERT INTO insights_word_counts (day, word, count)
      VALUES (@day, @word, @count)
      ON CONFLICT(day, word) DO UPDATE SET
        count = count + excluded.count
    `);

    for (const [word, count] of counts) {
      stmt.run({ day, word, count });
    }

    this.db.prepare(`
      INSERT INTO insights_processed_entries (id, processedAt)
      VALUES (@id, @processedAt)
      ON CONFLICT(id) DO UPDATE SET processedAt = excluded.processedAt
    `).run({
      id: entry.id,
      processedAt: Date.now(),
    });
  }

  removeWithinTransaction(entries: TranscriptionEntry[]): void {
    if (entries.length === 0) return;

    const wasProcessed = this.db.prepare(`
      SELECT 1 FROM insights_processed_entries WHERE id = @id
    `);

    const updateRollup = this.db.prepare(`
      UPDATE insights_daily_rollups
      SET
        dictations = MAX(dictations - 1, 0),
        words = MAX(words - @words, 0),
        audioSeconds = MAX(audioSeconds - @audioSeconds, 0),
        processingMs = MAX(processingMs - @processingMs, 0),
        confidenceSum = MAX(confidenceSum - @confidenceSum, 0),
        confidenceCount = MAX(confidenceCount - @confidenceCount, 0)
      WHERE day = @day
    `);

    const decrementWord = this.db.prepare(`
      UPDATE insights_word_counts
      SET count = MAX(count - @count, 0)
      WHERE day = @day AND word = @word
    `);

    const deleteZeroWords = this.db.prepare(
      'DELETE FROM insights_word_counts WHERE day = @day AND count <= 0'
    );
    const deleteZeroRollup = this.db.prepare(
      'DELETE FROM insights_daily_rollups WHERE day = @day AND dictations <= 0'
    );
    const deleteProcessed = this.db.prepare(
      'DELETE FROM insights_processed_entries WHERE id = @id'
    );

    for (const entry of entries) {
      if (!wasProcessed.get({ id: entry.id })) continue;

      const wordCount = entry.wordCount ?? countWords(entry.text);
      const day = getLocalDayKey(entry.timestamp);
      const confidence = Number.isFinite(entry.confidence) ? entry.confidence : 0;
      const confidenceCount = Number.isFinite(entry.confidence) ? 1 : 0;

      updateRollup.run({
        day,
        words: wordCount,
        audioSeconds: entry.audioDuration || 0,
        processingMs: entry.transcriptionTime || 0,
        confidenceSum: confidence,
        confidenceCount,
      });

      const counts = new Map<string, number>();
      for (const word of tokenizeInsightWords(entry.text)) {
        counts.set(word, (counts.get(word) ?? 0) + 1);
      }

      for (const [word, count] of counts) {
        decrementWord.run({ day, word, count });
      }

      deleteZeroWords.run({ day });
      deleteZeroRollup.run({ day });
      deleteProcessed.run({ id: entry.id });
    }
  }

  processPending(limit: number): number {
    if (limit <= 0) return 0;

    const rows = this.db.prepare(`
      SELECT
        t.id,
        t.timestamp,
        t.text,
        t.confidence,
        t.audioDuration,
        t.transcriptionTime,
        t.wordCount,
        t.sessionMode,
        t.engine,
        t.model,
        t.device,
        t.computeType,
        t.cudaActive,
        t.editedAt,
        t.originalText
      FROM transcriptions t
      LEFT JOIN insights_processed_entries p ON p.id = t.id
      WHERE p.id IS NULL
      ORDER BY t.timestamp ASC
      LIMIT @limit
    `).all({ limit }).map(mapTranscriptionEntry);

    if (rows.length === 0) return 0;

    const catchup = this.db.transaction((entries: TranscriptionEntry[]) => {
      const updateWords = this.db.prepare(`
        UPDATE transcriptions
        SET wordCount = @wordCount
        WHERE id = @id
      `);

      for (const entry of entries) {
        const wordCount = entry.wordCount ?? countWords(entry.text);
        if (entry.wordCount !== wordCount) {
          updateWords.run({ id: entry.id, wordCount });
        }
        this.add({ ...entry, wordCount });
      }
    });

    catchup(rows);
    return rows.length;
  }

  indexingStatus(): InsightsResponse['indexing'] {
    const total = this.db.prepare('SELECT COUNT(*) as count FROM transcriptions').get() as { count: number };
    const processed = this.db.prepare('SELECT COUNT(*) as count FROM insights_processed_entries').get() as { count: number };

    return {
      isIndexing: processed.count < total.count,
      processedEntries: Math.min(processed.count, total.count),
      totalEntries: total.count,
    };
  }

  scheduleCatchup(): void {
    if (this.catchupTimer) return;

    this.catchupTimer = setTimeout(() => {
      this.catchupTimer = null;

      try {
        const processed = this.processPending(BACKGROUND_CATCHUP_LIMIT);
        if (processed >= BACKGROUND_CATCHUP_LIMIT) {
          this.scheduleCatchup();
        }
      } catch {
        // A later explicit rebuild or insights query can retry catch-up.
      }
    }, 50);
  }

  dailyRows(dayStart: string | null): DailyRollupRow[] {
    if (dayStart === null) {
      return (this.db.prepare(`
        SELECT day, dictations, words, audioSeconds, processingMs, confidenceSum, confidenceCount
        FROM insights_daily_rollups
        ORDER BY day ASC
      `).all() as DailyRollupRow[]).map(normalizeDailyRow);
    }

    return (this.db.prepare(`
      SELECT day, dictations, words, audioSeconds, processingMs, confidenceSum, confidenceCount
      FROM insights_daily_rollups
      WHERE day >= @dayStart
      ORDER BY day ASC
    `).all({ dayStart }) as DailyRollupRow[]).map(normalizeDailyRow);
  }

  previousPeriodWords(range: Exclude<InsightsRange, 'all'>, now: number): number {
    const currentStart = getRangeStart(range, now);
    if (currentStart === null) return 0;
    const previousStart = getLocalDayKey(addLocalDays(currentStart, -getInsightsRangeDayCount(range)));
    const currentStartKey = getLocalDayKey(currentStart);
    const row = this.db.prepare(`
      SELECT COALESCE(SUM(words), 0) AS words
      FROM insights_daily_rollups
      WHERE day >= @previousStart AND day < @currentStart
    `).get({ previousStart, currentStart: currentStartKey }) as { words: number } | undefined;
    return safeCount(Number(row?.words ?? 0));
  }

  commonWords(dayStart: string | null, limit: number): InsightsWordStat[] {
    const rows = dayStart === null
      ? this.db.prepare(`
          SELECT word, SUM(count) as count
          FROM insights_word_counts
          GROUP BY word
          ORDER BY count DESC, word ASC
          LIMIT @limit
        `).all({ limit }) as Array<{ word: string; count: number }>
      : this.db.prepare(`
          SELECT word, SUM(count) as count
          FROM insights_word_counts
          WHERE day >= @dayStart
          GROUP BY word
          ORDER BY count DESC, word ASC
          LIMIT @limit
        `).all({ dayStart, limit }) as Array<{ word: string; count: number }>;

    return sortWordStats(new Map(rows.map((row) => [row.word, row.count])), limit);
  }

  rebuild(): void {

    const rows = this.db.prepare(`
      SELECT ${TRANSCRIPTION_COLUMNS}
      FROM transcriptions
    `).all().map(mapTranscriptionEntry);

    const reset = this.db.transaction((entries: TranscriptionEntry[]) => {
      this.db.prepare('DELETE FROM insights_daily_rollups').run();
      this.db.prepare('DELETE FROM insights_word_counts').run();
      this.db.prepare('DELETE FROM insights_processed_entries').run();

      const updateWords = this.db.prepare(`
        UPDATE transcriptions
        SET wordCount = @wordCount
        WHERE id = @id
      `);

      for (const entry of entries) {
        const wordCount = entry.wordCount ?? countWords(entry.text);
        if (entry.wordCount !== wordCount) {
          updateWords.run({ id: entry.id, wordCount });
        }
        this.add({ ...entry, wordCount });
      }
    });

    reset(rows);
  }

  catchUpForRead(): void {
    if (this.processPending(QUERY_CATCHUP_LIMIT) >= QUERY_CATCHUP_LIMIT) {
      this.scheduleCatchup();
    }
  }

  dispose(): void {
    if (this.catchupTimer) {
      clearTimeout(this.catchupTimer);
      this.catchupTimer = null;
    }
  }
}
