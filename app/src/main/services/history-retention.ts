import {
  isHistoryRetention,
  requiresRetentionConfirmation,
} from '../../shared/history-retention.js';
import type {
  HistoryRetention,
  HistoryRetentionPruneResult,
  HistoryRetentionSetRequest,
  HistoryRetentionSetResult,
  Settings,
} from '../../shared/types.js';

export interface HistoryRetentionStore {
  getRetention(): HistoryRetention;
  setRetention(retention: HistoryRetention): void;
  getSettings(): Settings;
}

export interface HistoryRetentionServicePort {
  pruneExpiredEntries(retention: HistoryRetention, now?: number): HistoryRetentionPruneResult;
}

/**
 * Validate confirmation before enabling or tightening History retention,
 * persist the choice, and immediately prune entries past the cutoff.
 */
export function applyHistoryRetentionSetting(
  store: HistoryRetentionStore,
  historyService: HistoryRetentionServicePort | null,
  request: HistoryRetentionSetRequest,
  now = Date.now(),
): HistoryRetentionSetResult {
  if (!isHistoryRetention(request.retention)) {
    throw new TypeError('Invalid history retention');
  }

  const current = store.getRetention();
  if (requiresRetentionConfirmation(current, request.retention) && request.confirmed !== true) {
    throw new Error('Explicit confirmation is required to enable History retention');
  }

  store.setRetention(request.retention);
  const pruned: HistoryRetentionPruneResult =
    request.retention !== 'forever' && historyService
      ? historyService.pruneExpiredEntries(request.retention, now)
      : {
          retention: request.retention,
          deletedCount: 0,
          deletedIds: [],
          ...(request.retention === 'forever' ? { skippedReason: 'retention_forever' as const } : {}),
        };

  return {
    settings: store.getSettings(),
    pruned,
  };
}
