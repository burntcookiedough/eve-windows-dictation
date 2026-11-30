import type { HistoryRetention, HistoryRetentionSetRequest } from './types.js';

export const MS_PER_DAY = 24 * 60 * 60 * 1000;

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
 * Compute the exclusive upper-bound timestamp for expired entries.
 *
 * When entries exist, the reference time is `min(now, newestTimestamp)` so a
 * forward system-clock jump never deletes dictations within the retention
 * window of the newest entry. Backward clock skew (`now < newestTimestamp`) is
 * handled separately by skipping cleanup altogether.
 */
export function getRetentionCutoffTimestamp(
  retention: HistoryRetention,
  now = Date.now(),
  newestTimestamp: number | null = null,
): number | null {
  const days = getRetentionDays(retention);
  if (days === null || !Number.isFinite(now) || now <= 0) return null;
  const referenceNow =
    newestTimestamp !== null && Number.isFinite(newestTimestamp)
      ? Math.min(now, newestTimestamp)
      : now;
  const cutoff = referenceNow - days * MS_PER_DAY;
  return Number.isFinite(cutoff) ? cutoff : null;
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
