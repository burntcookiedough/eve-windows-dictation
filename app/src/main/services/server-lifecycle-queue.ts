import type { LifecycleRequestKind } from './server-manager-contracts.js';

/**
 * Runs lifecycle requests one at a time. A request of the same kind as the last
 * one queued shares its run, except `cleanup`.
 */
export class LifecycleQueue {
  private tail: Promise<void> = Promise.resolve();
  private last: { kind: LifecycleRequestKind; promise: Promise<void> } | null = null;

  /** True while the most recently queued request has not settled. */
  get busy(): boolean {
    return this.last !== null;
  }

  enqueue(kind: LifecycleRequestKind, action: () => Promise<void>): Promise<void> {
    if (kind !== 'cleanup' && this.last?.kind === kind) {
      return this.last.promise;
    }
    const attempt = this.tail.then(action);
    this.last = { kind, promise: attempt };
    this.tail = attempt.then(() => {}, () => {});
    const clearLast = () => {
      if (this.last?.promise === attempt) this.last = null;
    };
    void attempt.then(clearLast, clearLast);
    return attempt;
  }
}
