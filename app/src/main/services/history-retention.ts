import { randomBytes } from 'node:crypto';
import {
  isHistoryRetention,
  isHistoryRetentionSetRequest,
  requiresRetentionConfirmation,
} from '../../shared/history-retention.js';
import {
  DEFAULT_SETTINGS,
  DELIVERY_MODES,
  type DeliveryMode,
  type HistoryRetention,
  type HistoryRetentionDryRun,
  type HistoryRetentionPruneResult,
  type HistoryRetentionSetRequest,
  type HistoryRetentionSetResult,
  type HistoryRetentionStatus,
  type Settings,
} from '../../shared/types.js';

export const RETENTION_CONFIRMATION_TTL_MS = 5 * 60 * 1000;

export interface HistoryRetentionStore {
  getRetention(): HistoryRetention;
  setRetention(retention: HistoryRetention): void;
  getSettings(): Settings;
}

export interface HistoryRetentionServicePort {
  getRetentionStatus(retention: HistoryRetention): HistoryRetentionStatus;
  previewRetention(retention: HistoryRetention, now?: number): HistoryRetentionDryRun;
  pruneExpiredEntries(
    retention: HistoryRetention,
    now?: number,
    options?: { automatic?: boolean },
  ): HistoryRetentionPruneResult;
  clearPausedRetention(): void;
}

/**
 * Main-process-owned one-time confirmation gate bound to a specific previewed
 * retention window and short expiry.
 *
 * The renderer is trusted application code, so this token is an anti-mistake
 * guard against unconfirmed or stale updates rather than a security boundary
 * against a compromised renderer.
 */
export class HistoryRetentionConfirmationGate {
  private pending: { token: string; retention: HistoryRetention; expiresAt: number } | null = null;

  issue(retention: HistoryRetention, now = Date.now()): string {
    const token = randomBytes(16).toString('hex');
    this.pending = {
      token,
      retention,
      expiresAt: now + RETENTION_CONFIRMATION_TTL_MS,
    };
    return token;
  }

  verify(token: unknown, retention: HistoryRetention, now = Date.now()): boolean {
    const current = this.pending;
    if (!current || typeof token !== 'string' || token.length === 0) {
      this.pending = null;
      return false;
    }
    if (current.retention !== retention || !Number.isFinite(now) || now > current.expiresAt || current.token !== token) {
      this.pending = null;
      return false;
    }
    return true;
  }

  consume(token: unknown, retention: HistoryRetention, now = Date.now()): boolean {
    const valid = this.verify(token, retention, now);
    this.pending = null;
    return valid;
  }
}

export function validateSettingUpdate(
  key: keyof Settings,
  value: Settings[keyof Settings],
  getCurrentRetention: () => HistoryRetention,
): void {
  // Removed settings must not reappear in the store.
  if (!Object.hasOwn(DEFAULT_SETTINGS, key)) {
    throw new TypeError('Unknown setting');
  }
  if (key === 'delivery' && !DELIVERY_MODES.includes(value as DeliveryMode)) {
    throw new TypeError('Invalid delivery');
  }
  if (key === 'appearance' && value !== 'dark' && value !== 'light') {
    throw new TypeError('Invalid appearance');
  }
  if (key === 'historyRetention') {
    if (!isHistoryRetention(value)) {
      throw new TypeError('Invalid history retention');
    }
    if (requiresRetentionConfirmation(getCurrentRetention(), value)) {
      throw new Error('Explicit confirmation is required to enable History retention');
    }
  }
}

function isConfirmingPausedCleanup(
  current: HistoryRetention,
  next: HistoryRetention,
  historyService: Pick<HistoryRetentionServicePort, 'getRetentionStatus'> | null,
): boolean {
  if (next === 'forever' || current !== next || !historyService) return false;
  return historyService.getRetentionStatus(current).pausedCount > 0;
}

export function previewHistoryRetentionSetting(
  store: Pick<HistoryRetentionStore, 'getRetention'>,
  historyService: Pick<HistoryRetentionServicePort, 'previewRetention' | 'getRetentionStatus'>,
  tokenGate: HistoryRetentionConfirmationGate,
  retention: HistoryRetention,
  now = Date.now(),
): HistoryRetentionDryRun {
  if (!isHistoryRetention(retention)) {
    throw new TypeError('Invalid history retention');
  }
  const preview = historyService.previewRetention(retention, now);
  const current = store.getRetention();
  if (
    requiresRetentionConfirmation(current, retention) ||
    isConfirmingPausedCleanup(current, retention, historyService)
  ) {
    return {
      ...preview,
      confirmationToken: tokenGate.issue(retention, now),
    };
  }
  return preview;
}

/**
 * Validate a main-process confirmation token when enabling, tightening, or
 * confirming a paused retention cleanup, run the initial cleanup first, and
 * persist the setting only after cleanup succeeds so failures leave settings unchanged.
 */
export function applyHistoryRetentionSetting(
  store: HistoryRetentionStore,
  historyService: Pick<HistoryRetentionServicePort, 'pruneExpiredEntries' | 'getRetentionStatus' | 'clearPausedRetention'> | null,
  tokenGate: HistoryRetentionConfirmationGate,
  request: HistoryRetentionSetRequest,
  now = Date.now(),
): HistoryRetentionSetResult {
  if (!isHistoryRetention(request.retention)) {
    throw new TypeError('Invalid history retention');
  }

  const current = store.getRetention();
  const needsConfirmation =
    requiresRetentionConfirmation(current, request.retention) ||
    isConfirmingPausedCleanup(current, request.retention, historyService);

  if (needsConfirmation && !historyService) {
    throw new Error('History service is unavailable; try again.');
  }
  if (needsConfirmation && !tokenGate.verify(request.confirmationToken, request.retention, now)) {
    throw new Error('Explicit confirmation with a valid preview token is required to enable History retention');
  }

  const pruned: HistoryRetentionPruneResult =
    request.retention !== 'forever' && historyService
      ? historyService.pruneExpiredEntries(request.retention, now, { automatic: false })
      : {
          retention: request.retention,
          deletedCount: 0,
          deletedIds: [],
          ...(request.retention === 'forever' ? { skippedReason: 'retention_forever' as const } : {}),
        };

  if (request.retention === 'forever' || current !== request.retention) {
    historyService?.clearPausedRetention();
  }

  if (needsConfirmation) {
    tokenGate.consume(request.confirmationToken, request.retention, now);
  }
  store.setRetention(request.retention);

  return {
    settings: store.getSettings(),
    pruned,
  };
}

export interface HistoryRetentionIpcDependencies extends HistoryRetentionStore {
  getHistoryService(): HistoryRetentionServicePort | null;
  onUpdated?(settings: Settings, status: HistoryRetentionStatus): void;
}

export function createHistoryRetentionIpcHandlers(
  deps: HistoryRetentionIpcDependencies,
  tokenGate = new HistoryRetentionConfirmationGate(),
) {
  return {
    preview(retention: unknown, now = Date.now()): HistoryRetentionDryRun {
      if (!isHistoryRetention(retention)) {
        throw new TypeError('Invalid history retention');
      }
      const historyService = deps.getHistoryService();
      if (!historyService) {
        throw new Error('History service is unavailable; try again.');
      }
      return previewHistoryRetentionSetting(deps, historyService, tokenGate, retention, now);
    },

    status(): HistoryRetentionStatus {
      const retention = deps.getRetention();
      const historyService = deps.getHistoryService();
      if (!historyService) {
        return { retention, pausedCount: 0, maxAutoDeletedCount: 0, threshold: 20 };
      }
      return historyService.getRetentionStatus(retention);
    },

    set(request: unknown, now = Date.now()): HistoryRetentionSetResult {
      if (!isHistoryRetentionSetRequest(request)) {
        throw new TypeError('Invalid history retention request');
      }
      const historyService = deps.getHistoryService();
      const result = applyHistoryRetentionSetting(deps, historyService, tokenGate, request, now);
      const status = historyService
        ? historyService.getRetentionStatus(result.settings.historyRetention)
        : { retention: result.settings.historyRetention, pausedCount: 0, maxAutoDeletedCount: 0, threshold: 20 };
      deps.onUpdated?.(result.settings, status);
      return result;
    },
  };
}
