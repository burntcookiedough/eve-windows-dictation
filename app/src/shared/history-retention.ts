import type { HistoryRetention, HistoryRetentionSetRequest } from './types.js';

export const MS_PER_DAY = 24 * 60 * 60 * 1000;

export const HISTORY_RETENTION_DAYS: Readonly<Record<Exclude<HistoryRetention, 'forever'>, number>> = {
  '30d': 30,
  '90d': 90,
  '1y': 365,
};

export const HISTORY_RETENTION_LABELS: Readonly<Record<HistoryRetention, string>> = {
  forever: 'Keep forever',
  '30d': '30 days',
  '90d': '90 days',
  '1y': '1 year',
};

export const HISTORY_RETENTION_SHORT_LABELS: Readonly<Record<HistoryRetention, string>> = {
  forever: 'keep forever',
  '30d': 'keep 30d',
  '90d': 'keep 90d',
  '1y': 'keep 1y',
};

export function isHistoryRetention(value: unknown): value is HistoryRetention {
  return value === 'forever' || value === '30d' || value === '90d' || value === '1y';
}

export function getRetentionDays(retention: HistoryRetention): number | null {
  if (retention === 'forever') return null;
  return HISTORY_RETENTION_DAYS[retention];
}

export function getRetentionCutoffTimestamp(retention: HistoryRetention, now = Date.now()): number | null {
  const days = getRetentionDays(retention);
  if (days === null || !Number.isFinite(now) || now <= 0) return null;
  const cutoff = now - days * MS_PER_DAY;
  return Number.isFinite(cutoff) ? cutoff : null;
}

/**
 * Confirmation is required whenever enabling finite retention for the first time
 * or shortening an existing finite retention window, because either can permanently
 * delete existing or future History entries.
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
  if (Object.keys(candidate).some((key) => key !== 'retention' && key !== 'confirmed')) return false;
  if (!isHistoryRetention(candidate.retention)) return false;
  return candidate.confirmed === undefined || typeof candidate.confirmed === 'boolean';
}
