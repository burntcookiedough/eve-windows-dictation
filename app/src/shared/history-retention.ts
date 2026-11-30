import type { HistoryRetention, HistoryRetentionSetRequest } from './types.js';

export const MS_PER_HOUR = 60 * 60 * 1000;
export const MS_PER_DAY = 24 * MS_PER_HOUR;
export const AUTO_RETENTION_MAX_ADVANCE_MS = 48 * MS_PER_HOUR;
export const AUTO_RETENTION_MIN_INTERVAL_MS = 20 * MS_PER_HOUR;
export const AUTO_RETENTION_MAX_CONSECUTIVE_CATCHUPS = 3;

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
 * Compute the inclusive upper-bound timestamp (`now - retention`) for entries
 * older than the selected retention window.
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
 * Bound an automatic retention pass so `effectiveCutoff` advances at most 48h
 * beyond `lastAutoCutoff`, protecting recent entries against clock jumps and
 * catching up gradually after offline gaps.
 */
export function computeBoundedAutoCutoff(
  targetCutoff: number,
  lastAutoCutoff: number | null,
): { effectiveCutoff: number; catchingUp: boolean } {
  if (lastAutoCutoff === null || !Number.isFinite(lastAutoCutoff)) {
    return { effectiveCutoff: targetCutoff, catchingUp: false };
  }
  const boundedCutoff = lastAutoCutoff + AUTO_RETENTION_MAX_ADVANCE_MS;
  const effectiveCutoff = Math.min(targetCutoff, boundedCutoff);
  return {
    effectiveCutoff,
    catchingUp: targetCutoff > effectiveCutoff,
  };
}

/**
 * Lengthening switches from a shorter finite window (e.g. 7d) to a longer finite
 * window (e.g. 30d); it cannot expire anything new.
 */
export function isRetentionLengthening(current: HistoryRetention, next: HistoryRetention): boolean {
  const currentDays = getRetentionDays(current);
  const nextDays = getRetentionDays(next);
  return currentDays !== null && nextDays !== null && nextDays > currentDays;
}

/**
 * Confirmation is required whenever enabling finite retention for the first time,
 * shortening an existing finite retention window, or re-confirming the current
 * window after automatic cleanup has paused.
 */
export function requiresRetentionConfirmation(
  current: HistoryRetention,
  next: HistoryRetention,
  paused = false,
): boolean {
  if (next === 'forever') return false;
  if (next === current) return paused;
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
