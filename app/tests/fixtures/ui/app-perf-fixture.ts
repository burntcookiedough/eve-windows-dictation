// Mounts the full production App with synthetic IPC for headless page-switch
// performance traces (scripts/perf/ui-switch-trace.mjs). No real data is read.
import {
  DEFAULT_SETTINGS,
  type HistoryEntryWithGroup,
  type InsightsRange,
  type InsightsResponse,
  type InsightsTrendPoint,
  type ServerStatePayload,
} from '$shared/types';
import { LAUNCH_INTRO_SEEN_KEY } from '../../../src/renderer/app/launch-intro';

const params = new URLSearchParams(location.search);
const entryCount = Math.max(0, Number(params.get('entries') ?? 600));
const DAY_MS = 86_400_000;
const WORDS = 'the quick model listens while a calm river carries every spoken idea toward a bright quiet harbour where notes become clear text for later review and gentle editing'.split(' ');

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

const random = seeded(42);
const now = Date.now();

function sentence(words: number): string {
  return Array.from({ length: words }, () => WORDS[Math.floor(random() * WORDS.length)]).join(' ');
}

const history: HistoryEntryWithGroup[] = Array.from({ length: entryCount }, (_, index) => {
  const words = 8 + Math.floor(random() * 60);
  const audioDuration = words / 2.4;
  return {
    id: `fixture-${index}`,
    timestamp: now - index * (DAY_MS / 9) - Math.floor(random() * 60_000),
    text: sentence(words),
    audioDuration,
    confidence: 0.8 + random() * 0.2,
    transcriptionTime: audioDuration * 120,
    wordCount: words,
    sessionMode: index % 5 === 0 ? 'long' : 'quick',
    dateGroup: 'fixture',
  };
});

function dayKey(time: number): string {
  const date = new Date(time);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

const rangeDays: Record<InsightsRange, number> = { today: 1, '7d': 7, '30d': 30, '90d': 90, '1y': 365, all: 365 };

function insightsFor(range: InsightsRange): InsightsResponse {
  const days = rangeDays[range];
  const trends: InsightsTrendPoint[] = Array.from({ length: days }, (_, index) => {
    const time = now - (days - 1 - index) * DAY_MS;
    const words = Math.floor(random() * 900);
    return {
      date: dayKey(time),
      label: new Date(time).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
      dictations: Math.floor(words / 40),
      words,
      audioSeconds: words / 2.4,
      processingMs: words * 50,
      avgWpm: 140,
      avgConfidence: 0.92,
      avgProcessingRatio: 8,
    };
  });
  const totalWords = trends.reduce((sum, point) => sum + point.words, 0);
  const entries = history.slice(0, 5).map((entry) => ({
    id: entry.id,
    timestamp: entry.timestamp,
    text: entry.text,
    wordCount: entry.wordCount ?? 0,
    audioDuration: entry.audioDuration,
    transcriptionTime: entry.transcriptionTime,
    processingRatio: 8,
  }));
  return {
    range,
    generatedAt: now,
    hasData: entryCount > 0,
    indexing: { isIndexing: false, processedEntries: entryCount, totalEntries: entryCount },
    summary: {
      totalDictations: Math.floor(totalWords / 40),
      totalWords,
      totalAudioSeconds: totalWords / 2.4,
      totalProcessingMs: totalWords * 50,
      avgConfidence: 0.92,
      avgWpm: 140,
      avgProcessingRatio: 8,
      avgWordsPerDictation: 40,
      longestStreakDays: 12,
      busiestDay: { date: trends[0]?.date ?? dayKey(now), label: trends[0]?.label ?? 'today', words: 900, dictations: 22 },
    },
    trends,
    commonWords: WORDS.slice(0, 12).map((text, index) => ({ text, count: 400 - index * 25 })),
    commonPhrases: WORDS.slice(0, 8).map((text, index) => ({ text: `${text} ${WORDS[index + 1]}`, count: 90 - index * 7 })),
    longestEntries: entries,
    slowestEntries: entries,
    yearActivity: Array.from({ length: 365 }, (_, index) => {
      const words = Math.floor(random() * 900);
      return { date: dayKey(now - (364 - index) * DAY_MS), words, dictations: Math.floor(words / 40) };
    }),
    currentStreakDays: 4,
    hourlyDictations: Array.from({ length: 24 }, () => Math.floor(random() * 30)),
    previousPeriodWords: Math.floor(totalWords * 0.8),
  };
}

const serverState: ServerStatePayload = {
  status: 'running',
  managed: true,
  port: 51717,
  engineStatus: {
    current: 'whisper',
    status: 'ready',
    info: { id: 'whisper', name: 'Faster-Whisper', model: 'large-v3-turbo', supports_hotwords: true, languages: ['en'], model_size_gb: 1.5 },
  },
  modelDownload: { model: 'large-v3-turbo', size_gb: 1.5, status: 'ready', phase: 'ready', cached: true },
};

const api: Partial<Window['murmurMain']> = {
  getSettings: async () => ({ ...structuredClone(DEFAULT_SETTINGS), firstRunCompleted: true }),
  getAppVersion: async () => 'fixture',
  getHotkeyDisplayName: async (hotkey) => (hotkey.shiftKey ? 'Ctrl+Shift+Win' : 'Ctrl+Win'),
  getServerStatus: async () => serverState,
  getServerSettings: async () => { throw new Error('Synthetic offline server settings'); },
  getServerLogs: async () => [],
  getGpuPackState: async () => ({ status: 'missing', packId: 'a'.repeat(64), downloadBytes: 100 }),
  getRecordingDebugState: async () => ({ recording: { state: 'idle', isRecording: false } }) as never,
  getInsights: async (range) => insightsFor(range),
  getHistoryEntries: async (offset, limit) => ({
    entries: history.slice(offset, offset + limit),
    hasMore: offset + limit < history.length,
  }),
  getHistoryRetentionStatus: async () => ({ retention: 'forever', paused: false }) as never,
  getReleaseUpdateNotice: async () => null,
};

window.murmurMain = new Proxy(api, {
  get(target, key) {
    if (key in target) return target[key as keyof typeof target];
    if (String(key).startsWith('on')) return () => () => {};
    return async () => null;
  },
}) as Window['murmurMain'];

Object.defineProperty(navigator, 'mediaDevices', {
  value: {
    getUserMedia: async () => ({ getTracks: () => [] }),
    enumerateDevices: async () => [],
  },
});

try {
  localStorage.setItem(LAUNCH_INTRO_SEEN_KEY, params.get('intro') === '1' ? '' : '1');
} catch {
  // The intro then plays; the trace script waits for it.
}

await import('../../../src/renderer/app/main');
