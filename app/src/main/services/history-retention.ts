import { randomBytes } from 'node:crypto';
import {
  getRetentionCutoffTimestamp,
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
  historyService: Pick<HistoryRetentionServicePort, 'previewRetention'>,
  tokenGate: HistoryRetentionConfirmationGate,
  retention: HistoryRetention,
  now = Date.now(),
): HistoryRetentionDryRun {
  if (!isHistoryRetention(retention)) {
    throw new TypeError('Invalid history retention');
  }
  const preview = historyService.previewRetention(retention, now);
  if (requiresRetentionConfirmation(store.getRetention(), retention)) {
    return {
      ...preview,
      confirmationToken: tokenGate.issue(retention, preview.cutoffTimestamp, now),
    };
  }
  return preview;
}

/**
 * Validate a main-process confirmation token bound to the previewed cutoff
 * when enabling or tightening retention, delete only entries <= that previewed
 * cutoff, and persist the setting only after cleanup succeeds.
 */
export function applyHistoryRetentionSetting(
  store: HistoryRetentionStore,
  historyService: Pick<HistoryRetentionServicePort, 'pruneExpiredEntries' | 'clearAutoRetentionState'> | null,
  tokenGate: HistoryRetentionConfirmationGate,
  request: HistoryRetentionSetRequest,
  now = Date.now(),
): HistoryRetentionSetResult {
  if (!isHistoryRetention(request.retention)) {
    throw new TypeError('Invalid history retention');
  }

  const current = store.getRetention();
  const needsConfirmation = requiresRetentionConfirmation(current, request.retention);

  if (needsConfirmation && !historyService) {
    throw new Error('History service is unavailable; try again.');
  }

  let confirmedCutoff: number | null = null;
  if (needsConfirmation) {
    const verification = tokenGate.verify(request.confirmationToken, request.retention, now);
    if (!verification.valid) {
      throw new Error('Explicit confirmation with a valid preview token is required to enable History retention');
    }
    confirmedCutoff = verification.cutoffTimestamp;
  }

  const cutoffToApply = needsConfirmation
    ? confirmedCutoff
    : getRetentionCutoffTimestamp(request.retention, now);

  const pruned: HistoryRetentionPruneResult =
    request.retention !== 'forever' && historyService
      ? historyService.pruneExpiredEntries(request.retention, now, {
          automatic: false,
          cutoffTimestamp: cutoffToApply,
        })
      : {
          retention: request.retention,
          deletedCount: 0,
          deletedIds: [],
          effectiveCutoff: null,
          targetCutoff: null,
          catchingUp: false,
          ...(request.retention === 'forever' ? { skippedReason: 'retention_forever' as const } : {}),
        };

  if (request.retention === 'forever') {
    historyService?.clearAutoRetentionState();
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

    status(now = Date.now()): HistoryRetentionStatus {
      const retention = deps.getRetention();
      const historyService = deps.getHistoryService();
      if (!historyService) {
        return { retention, lastAutoCutoff: null, catchingUp: false };
      }
      return historyService.getRetentionStatus(retention, now);
    },

    set(request: unknown, now = Date.now()): HistoryRetentionSetResult {
      if (!isHistoryRetentionSetRequest(request)) {
        throw new TypeError('Invalid history retention request');
      }
      const historyService = deps.getHistoryService();
      const result = applyHistoryRetentionSetting(deps, historyService, tokenGate, request, now);
      const status = historyService
        ? historyService.getRetentionStatus(result.settings.historyRetention, now)
        : { retention: result.settings.historyRetention, lastAutoCutoff: null, catchingUp: false };
      deps.onUpdated?.(result.settings, status);
      return result;
    },
  };
}
