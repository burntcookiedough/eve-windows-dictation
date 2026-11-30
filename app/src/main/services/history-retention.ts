import { randomBytes } from 'node:crypto';
import {
  getRetentionCutoffTimestamp,
  isHistoryRetention,
  isHistoryRetentionSetRequest,
  isRetentionLengthening,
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
  getRetentionStatus(retention: HistoryRetention, now?: number): HistoryRetentionStatus;
  previewRetention(retention: HistoryRetention, now?: number): HistoryRetentionDryRun;
  pruneExpiredEntries(
    retention: HistoryRetention,
    now?: number,
    options?: { automatic?: boolean; cutoffTimestamp?: number | null },
  ): HistoryRetentionPruneResult;
  clearAutoRetentionState(): void;
}

/**
 * Main-process-owned one-time confirmation gate bound to a specific previewed
 * retention window, cutoff timestamp, and short expiry.
 *
 * The renderer is trusted application code, so this token is an anti-mistake
 * guard against unconfirmed or stale updates rather than a security boundary
 * against a compromised renderer.
 */
export class HistoryRetentionConfirmationGate {
  private pending: {
    token: string;
    retention: HistoryRetention;
    cutoffTimestamp: number | null;
    expiresAt: number;
  } | null = null;

  issue(retention: HistoryRetention, cutoffTimestamp: number | null, now = Date.now()): string {
    const token = randomBytes(16).toString('hex');
    this.pending = {
      token,
      retention,
      cutoffTimestamp,
      expiresAt: now + RETENTION_CONFIRMATION_TTL_MS,
    };
    return token;
  }

  verify(
    token: unknown,
    retention: HistoryRetention,
    now = Date.now(),
  ): { valid: true; cutoffTimestamp: number | null } | { valid: false } {
    const current = this.pending;
    if (!current || typeof token !== 'string' || token.length === 0) {
      this.pending = null;
      return { valid: false };
    }
    if (current.retention !== retention || !Number.isFinite(now) || now > current.expiresAt || current.token !== token) {
      this.pending = null;
      return { valid: false };
    }
    return { valid: true, cutoffTimestamp: current.cutoffTimestamp };
  }

  consume(
    token: unknown,
    retention: HistoryRetention,
    now = Date.now(),
  ): { valid: true; cutoffTimestamp: number | null } | { valid: false } {
    const result = this.verify(token, retention, now);
    this.pending = null;
    return result;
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
  const current = store.getRetention();
  const status = historyService.getRetentionStatus(current, now);
  const preview = historyService.previewRetention(retention, now);
  if (requiresRetentionConfirmation(current, retention, status.paused)) {
    if (preview.cutoffTimestamp === null) {
      throw new Error('Could not compute History retention cutoff from the current system clock');
    }
    return {
      ...preview,
      confirmationToken: tokenGate.issue(retention, preview.cutoffTimestamp, now),
    };
  }
  return preview;
}

/**
 * Validate a main-process confirmation token bound to the previewed cutoff
 * when enabling, shortening, or re-confirming paused retention; reject stale
 * future preview cutoffs if the clock was corrected; keep the persisted setting
 * and SQLite DB/checkpoint consistent across failures; and skip pruning when
 * lengthening retention (e.g. 7d -> 30d).
 */
export function applyHistoryRetentionSetting(
  store: HistoryRetentionStore,
  historyService: Pick<HistoryRetentionServicePort, 'pruneExpiredEntries' | 'clearAutoRetentionState' | 'getRetentionStatus'> | null,
  tokenGate: HistoryRetentionConfirmationGate,
  request: HistoryRetentionSetRequest,
  now = Date.now(),
): HistoryRetentionSetResult {
  if (!isHistoryRetention(request.retention)) {
    throw new TypeError('Invalid history retention');
  }

  const current = store.getRetention();
  const currentStatus = historyService?.getRetentionStatus(current, now) ?? null;
  const isPaused = currentStatus?.paused ?? false;
  const needsConfirmation = requiresRetentionConfirmation(current, request.retention, isPaused);

  if (needsConfirmation && !historyService) {
    throw new Error('History service is unavailable; try again.');
  }

  if (request.retention === 'forever') {
    store.setRetention('forever');
    try {
      historyService?.clearAutoRetentionState();
    } catch {
      // Checkpoint cleanup is best-effort once 'forever' is durably stored; re-enabling overwrites it.
    }
    return {
      settings: store.getSettings(),
      pruned: {
        retention: 'forever',
        deletedCount: 0,
        deletedIds: [],
        effectiveCutoff: null,
        targetCutoff: null,
        catchingUp: false,
        paused: false,
        skippedReason: 'retention_forever',
      },
    };
  }

  if (isRetentionLengthening(current, request.retention)) {
    // Lengthening can never expire anything new; keep existing lastAutoCutoff and skip pruning.
    store.setRetention(request.retention);
    return {
      settings: store.getSettings(),
      pruned: {
        retention: request.retention,
        deletedCount: 0,
        deletedIds: [],
        effectiveCutoff: currentStatus?.lastAutoCutoff ?? null,
        targetCutoff: getRetentionCutoffTimestamp(request.retention, now),
        catchingUp: false,
        paused: currentStatus?.paused ?? false,
        ...(currentStatus?.pauseReason ? { pauseReason: currentStatus.pauseReason } : {}),
        skippedReason: 'lengthened',
      },
    };
  }

  if (!needsConfirmation) {
    return {
      settings: store.getSettings(),
      pruned: {
        retention: request.retention,
        deletedCount: 0,
        deletedIds: [],
        effectiveCutoff: currentStatus?.lastAutoCutoff ?? null,
        targetCutoff: getRetentionCutoffTimestamp(request.retention, now),
        catchingUp: currentStatus?.catchingUp ?? false,
        paused: currentStatus?.paused ?? false,
        ...(currentStatus?.pauseReason ? { pauseReason: currentStatus.pauseReason } : {}),
      },
    };
  }

  const verification = tokenGate.verify(request.confirmationToken, request.retention, now);
  if (!verification.valid) {
    throw new Error('Explicit confirmation with a valid preview token is required to enable History retention');
  }

  const currentCutoff = getRetentionCutoffTimestamp(request.retention, now);
  if (
    verification.cutoffTimestamp === null ||
    currentCutoff === null ||
    verification.cutoffTimestamp > currentCutoff
  ) {
    tokenGate.consume(request.confirmationToken, request.retention, now);
    throw new Error('Confirmation preview is out of date; preview History retention again.');
  }

  // Persist the active policy before committing DB deletions; if pruning fails or skips,
  // roll back the setting so the stored policy and SQLite checkpoint never disagree.
  store.setRetention(request.retention);
  let pruned: HistoryRetentionPruneResult;
  try {
    pruned = historyService!.pruneExpiredEntries(request.retention, now, {
      automatic: false,
      cutoffTimestamp: verification.cutoffTimestamp,
    });
    if (pruned.skippedReason) {
      throw new Error(`Could not apply History retention cleanup (${pruned.skippedReason})`);
    }
  } catch (error) {
    try {
      store.setRetention(current);
    } catch {
      // Preserve the original failure when rollback also cannot write settings.
    }
    throw error;
  }

  tokenGate.consume(request.confirmationToken, request.retention, now);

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

    status(now = Date.now()): HistoryRetentionStatus {
      const retention = deps.getRetention();
      const historyService = deps.getHistoryService();
      if (!historyService) {
        return {
          retention,
          lastAutoCutoff: null,
          lastAutoRunAt: null,
          catchingUp: false,
          paused: retention !== 'forever',
          ...(retention !== 'forever' ? { pauseReason: 'missing_cutoff' as const } : {}),
        };
      }
      return historyService.getRetentionStatus(retention, now);
    },

    set(request: unknown, now = Date.now()): HistoryRetentionSetResult {
      if (!isHistoryRetentionSetRequest(request)) {
        throw new TypeError('Invalid history retention request');
      }
      const historyService = deps.getHistoryService();
      const result = applyHistoryRetentionSetting(deps, historyService, tokenGate, request, now);
      let status: HistoryRetentionStatus;
      try {
        status = historyService
          ? historyService.getRetentionStatus(result.settings.historyRetention, now)
          : {
              retention: result.settings.historyRetention,
              lastAutoCutoff: null,
              lastAutoRunAt: null,
              catchingUp: false,
              paused: false,
            };
      } catch {
        status = {
          retention: result.settings.historyRetention,
          lastAutoCutoff: result.pruned.effectiveCutoff,
          lastAutoRunAt: null,
          catchingUp: result.pruned.catchingUp,
          paused: result.pruned.paused,
          ...(result.pruned.pauseReason ? { pauseReason: result.pruned.pauseReason } : {}),
        };
      }
      deps.onUpdated?.(result.settings, status);
      return result;
    },
  };
}
