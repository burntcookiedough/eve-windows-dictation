import type { SetupPracticeUpdate } from '../../shared/types.js';

/** Owns one visit's practice attempts. The renderer alone keeps the displayed text. */
export class SetupPractice {
  private state: 'waiting' | 'starting' | 'listening' | 'result' | 'closed' = 'waiting';

  constructor(private readonly report: (update: SetupPracticeUpdate) => void) {}

  isOpen(): boolean {
    return this.state !== 'closed';
  }

  start(): boolean {
    if (this.state === 'closed') return false;
    this.state = 'starting';
    this.report({ phase: 'starting' });
    return true;
  }

  listening(): void {
    if (this.state !== 'starting') return;
    this.state = 'listening';
    this.report({ phase: 'listening' });
  }

  finish(text: string): boolean {
    if (this.state !== 'starting' && this.state !== 'listening') return false;
    const sentence = text.trim();
    if (!sentence) {
      this.fail('audio');
      return false;
    }
    this.state = 'result';
    this.report({ phase: 'result', text: sentence });
    return true;
  }

  /** `engine`: readiness, connection or server failure. `audio`: silence or capture failure. */
  fail(reason: 'engine' | 'audio'): void {
    if (this.state !== 'starting' && this.state !== 'listening') return;
    this.state = 'waiting';
    this.report({ phase: 'retry', reason });
  }

  complete(persist: () => void): void {
    if (this.state !== 'result') throw new Error('Setup requires a completed practice dictation');
    persist();
    this.cancel();
  }

  cancel(): void {
    this.state = 'closed';
  }
}
