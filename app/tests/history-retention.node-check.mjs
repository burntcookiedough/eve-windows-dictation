import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';

const testDir = dirname(fileURLToPath(import.meta.url));
const workDir = mkdtempSync(join(testDir, '.history-retention-check-'));
const bundlePath = join(workDir, 'history-service.mjs');

await build({
  entryPoints: [fileURLToPath(new URL('../src/main/services/history.ts', import.meta.url))],
  outfile: bundlePath,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  external: ['better-sqlite3'],
  plugins: [
    {
      name: 'electron-test-stub',
      setup(buildApi) {
        buildApi.onResolve({ filter: /^electron$/ }, () => ({
          path: 'electron',
          namespace: 'electron-test-stub',
        }));
        buildApi.onLoad({ filter: /.*/, namespace: 'electron-test-stub' }, () => ({
          contents: `export const app = { getPath: () => ${JSON.stringify(workDir)} };`,
          loader: 'js',
        }));
      },
    },
  ],
});

const { HistoryService } = await import(pathToFileURL(bundlePath).href);

const DAY_MS = 24 * 60 * 60 * 1000;

function transcription(id, timestamp, text, audioDuration = 10, transcriptionTime = 1000) {
  return {
    id,
    timestamp,
    text,
    audioDuration,
    transcriptionTime,
    confidence: 0.9,
    sessionMode: 'quick',
  };
}

try {
  const now = new Date(2026, 10, 30, 12, 0, 0, 0).getTime();

  // 1. Default ('forever') keeps everything.
  {
    const dbPath = join(workDir, 'default-forever.db');
    const service = new HistoryService(dbPath);
    service.initialize();
    service.save(transcription('old-5y', now - 5 * 365 * DAY_MS, 'Five years ago'));
    service.save(transcription('old-40d', now - 40 * DAY_MS, 'Forty days ago'));
    service.save(transcription('today', now, 'Today entry'));

    assert.deepEqual(service.previewRetention('forever', now), {
      retention: 'forever',
      cutoffTimestamp: null,
      expiredCount: 0,
      clockSkewDetected: false,
      newestTimestamp: now,
    });
    assert.deepEqual(service.pruneExpiredEntries('forever', now), {
      retention: 'forever',
      deletedCount: 0,
      deletedIds: [],
      skippedReason: 'retention_forever',
    });
    service.startRetentionSchedule(() => 'forever');
    assert.equal(service.getEntryIds().length, 3);
    service.close();
  }

  // 2. 30 / 90 / 365 day cutoffs at exact millisecond boundaries.
  for (const [retention, days] of [
    ['30d', 30],
    ['90d', 90],
    ['1y', 365],
  ]) {
    const dbPath = join(workDir, `boundary-${retention}.db`);
    const service = new HistoryService(dbPath);
    service.initialize();
    const cutoff = now - days * DAY_MS;

    service.save(transcription('expired-1ms', cutoff - 1, 'Expired by one millisecond'));
    service.save(transcription('exact-cutoff', cutoff, 'Exact cutoff boundary'));
    service.save(transcription('fresh-1ms', cutoff + 1, 'Fresh by one millisecond'));
    service.save(transcription('newest', now, 'Newest entry'));

    const preview = service.previewRetention(retention, now);
    assert.equal(preview.clockSkewDetected, false);
    assert.equal(preview.cutoffTimestamp, cutoff);
    assert.equal(preview.expiredCount, 1);

    const pruned = service.pruneExpiredEntries(retention, now);
    assert.equal(pruned.deletedCount, 1);
    assert.deepEqual(pruned.deletedIds, ['expired-1ms']);
    assert.equal(service.getById('expired-1ms'), null);
    assert.ok(service.getById('exact-cutoff'));
    assert.ok(service.getById('fresh-1ms'));
    assert.ok(service.getById('newest'));
    service.close();
  }

  // 3. Clock-skew protection: never delete when now < newest entry timestamp.
  {
    const dbPath = join(workDir, 'clock-skew.db');
    const service = new HistoryService(dbPath);
    service.initialize();
    const newestTimestamp = now;
    const skewedNow = newestTimestamp - 1;
    // Even if an older entry would fall below skewedNow - 30d, clock skew must block deletion.
    const olderThanSkewedCutoff = skewedNow - 40 * DAY_MS;

    service.save(transcription('very-old', olderThanSkewedCutoff, 'Very old entry'));
    service.save(transcription('newest-entry', newestTimestamp, 'Newest entry'));

    const preview = service.previewRetention('30d', skewedNow);
    assert.equal(preview.clockSkewDetected, true);
    assert.equal(preview.expiredCount, 0);
    assert.equal(preview.newestTimestamp, newestTimestamp);

    const pruned = service.pruneExpiredEntries('30d', skewedNow);
    assert.equal(pruned.deletedCount, 0);
    assert.deepEqual(pruned.deletedIds, []);
    assert.equal(pruned.skippedReason, 'clock_skew');
    assert.equal(service.getEntryIds().length, 2);

    const invalidPruned = service.pruneExpiredEntries('30d', Number.NaN);
    assert.equal(invalidPruned.deletedCount, 0);
    assert.equal(invalidPruned.skippedReason, 'invalid_clock');
    assert.equal(service.getEntryIds().length, 2);
    service.close();
  }

  // 4. Rollup consistency + search/Insights accuracy after pruning.
  {
    const dbPath = join(workDir, 'rollup-consistency.db');
    const service = new HistoryService(dbPath);
    service.initialize();
    const cutoff = now - 30 * DAY_MS;

    // An older day that will be completely emptied.
    service.save(transcription('old-day', cutoff - 5 * DAY_MS, 'ancient gamma words', 15, 1500));
    // Boundary day with one expired entry (1ms before cutoff) and one retained entry (at cutoff).
    service.save(transcription('shared-expired', cutoff - 1, 'expired alpha words', 20, 2000));
    service.save(transcription('shared-retained', cutoff, 'retained beta words', 25, 2500));
    // Current day entry.
    service.save(transcription('current-retained', now, 'today delta words', 10, 1000));

    const pruned = service.pruneExpiredEntries('30d', now);
    assert.equal(pruned.deletedCount, 2);
    assert.deepEqual(pruned.deletedIds, ['old-day', 'shared-expired']);

    // Search reflects only retained entries.
    assert.deepEqual(service.getEntryIds({ text: 'gamma' }), []);
    assert.deepEqual(service.getEntryIds({ text: 'alpha' }), []);
    assert.deepEqual(service.getEntryIds({ text: 'beta' }), ['shared-retained']);
    assert.deepEqual(service.getEntryIds({ text: 'delta' }), ['current-retained']);

    const afterPruneInsights = service.getInsights('all', now);
    assert.equal(afterPruneInsights.summary.totalDictations, 2);
    assert.equal(afterPruneInsights.summary.totalWords, 6);
    assert.equal(afterPruneInsights.summary.totalAudioSeconds, 35);
    assert.equal(afterPruneInsights.summary.totalProcessingMs, 3500);
    assert.equal(afterPruneInsights.indexing.isIndexing, false);
    assert.equal(afterPruneInsights.indexing.processedEntries, 2);
    assert.equal(afterPruneInsights.indexing.totalEntries, 2);

    // Check raw SQLite tables directly.
    const db = new Database(dbPath, { readonly: true });
    const rollups = db.prepare('SELECT * FROM insights_daily_rollups ORDER BY day').all();
    const wordRows = db.prepare('SELECT word, SUM(count) AS count FROM insights_word_counts GROUP BY word ORDER BY word').all();
    const processedRows = db.prepare('SELECT id FROM insights_processed_entries ORDER BY id').all();
    db.close();

    assert.equal(rollups.length, 2);
    assert.deepEqual(processedRows.map((row) => row.id), ['current-retained', 'shared-retained']);
    assert.deepEqual(wordRows, [
      { word: 'beta', count: 1 },
      { word: 'delta', count: 1 },
      { word: 'retained', count: 1 },
      { word: 'today', count: 1 },
      { word: 'words', count: 2 },
    ]);

    // Rebuild must produce identical Insights to incremental retention pruning.
    service.rebuildInsights();
    const rebuiltInsights = service.getInsights('all', now);
    assert.deepEqual(afterPruneInsights.summary, rebuiltInsights.summary);
    assert.deepEqual(afterPruneInsights.commonWords, rebuiltInsights.commonWords);
    assert.deepEqual(afterPruneInsights.trends, rebuiltInsights.trends);
    service.close();
  }

  // 5. Large batch (> 500 chunk size) and scheduled startup + periodic cleanup.
  {
    const dbPath = join(workDir, 'chunk-and-schedule.db');
    const service = new HistoryService(dbPath);
    service.initialize();
    const realNow = Date.now();
    for (let i = 0; i < 505; i += 1) {
      service.save(transcription(`exp-${i}`, realNow - 35 * DAY_MS - i * 1000, `expired batch ${i}`));
    }
    service.save(transcription('keep-1', realNow - 5 * DAY_MS, 'kept entry'));

    const prunedEvents = [];
    let activeRetention = '30d';
    service.startRetentionSchedule(() => activeRetention, (res) => prunedEvents.push(res), 25);

    // Startup run happens synchronously.
    assert.equal(service.getEntryIds().length, 1);
    assert.equal(service.getById('keep-1')?.text, 'kept entry');
    assert.equal(prunedEvents.length, 1);
    assert.equal(prunedEvents[0].deletedCount, 505);

    // Simulate an entry aging past the cutoff before the next scheduled tick.
    service.save(transcription('aged-later', realNow - 31 * DAY_MS, 'aged out'));
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(service.getById('aged-later'), null);
    assert.ok(prunedEvents.length >= 2);
    activeRetention = 'forever';
    service.close();
  }

  console.log('history retention node check passed');
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
