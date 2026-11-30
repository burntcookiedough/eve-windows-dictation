import type { HistoryRetention, HistoryRetentionSetRequest } from './types.js';

export const MS_PER_DAY = 24 * 60 * 60 * 1000;
export const AUTO_RETENTION_MIN_THRESHOLD = 20;

export const HISTORY_RETENTION_DAYS: Readonly<Record<Exclude<HistoryRetention, 'forever'>, number>> = {
  '90d': 90,
  '30d': 30,
  '7d': 7,
};

export const HISTORY_RETENTION_LABELS: Readonly<Record<HistoryRetention, string>> = {
  forever: 'Keep forever',
  '90d': '90 days',
  '30d': '30 days',
  '7d': '7 days',
};

export const HISTORY_RETENTION_SHORT_LABELS: Readonly<Record<HistoryRetention, string>> = {
  forever: 'keep forever',
  '90d': 'keep 90d',
  '30d': 'keep 30d',
  '7d': 'keep 7d',
};

export function isHistoryRetention(value: unknown): value is HistoryRetention {
  return value === 'forever' || value === '90d' || value === '30d' || value === '7d';
}

export function getRetentionDays(retention: HistoryRetention): number | null {
  if (retention === 'forever') return null;
  return HISTORY_RETENTION_DAYS[retention];
}

/**
 * Compute the exclusive upper-bound timestamp (`now - retention`) for entries
 * strictly older than the selected retention window.
 */
export function getRetentionCutoffTimestamp(
  retention: HistoryRetention,
  now = Date.now(),
): number | null {
  const days = getRetentionDays(retention);
  if (days === null || !Number.isFinite(now) || now <= 0) return null;
  const cutoff = now - days * MS_PER_DAY;
  return Number.isFinite(cutoff) ? cutoff : null;
}

/**
 * Maximum number of entries an automatic (startup or scheduled) retention pass
 * may delete without pausing for user review: `max(20, 2 * maxPreviousAutoDeleted)`.
 */
export function getAutoRetentionThreshold(maxAutoDeletedCount: number): number {
  const safeMax = Number.isFinite(maxAutoDeletedCount) && maxAutoDeletedCount > 0
    ? Math.floor(maxAutoDeletedCount)
    : 0;
  return Math.max(AUTO_RETENTION_MIN_THRESHOLD, 2 * safeMax);
}

/**
 * Confirmation is required whenever enabling finite retention for the first time
 * or shortening an existing finite retention window, because either can remove
 * existing or future History entries.
 */
export function requiresRetentionConfirmation(current: HistoryRetention, next: HistoryRetention): boolean {
  if (next === 'forever' || next === current) return false;
  const currentDays = getRetentionDays(current);
  const nextDays = getRetentionDays(next);
  if (currentDays === null) return true;
  return nextDays !== null && nextDays < currentDays;
}

export function isHistoryRetentionSetRequest(value: unknown): value is HistoryRetentionSetRequest {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (Object.keys(candidate).some((key) => key !== 'retention' && key !== 'confirmationToken')) return false;
  if (!isHistoryRetention(candidate.retention)) return false;
  return candidate.confirmationToken === undefined || typeof candidate.confirmationToken === 'string';
}
