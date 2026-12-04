import { expect, test } from 'bun:test';
import { SetupPractice } from '../src/main/services/setup-practice';
import type { SetupPracticeUpdate } from '../src/shared/types';

test('Done becomes available only after a nonblank practice result and can retry a failed save', () => {
  const updates: SetupPracticeUpdate[] = [];
  let saved = false;
  const persist = () => { saved = true; };
  const practice = new SetupPractice(update => updates.push(update));

  expect(() => practice.complete(persist)).toThrow();
  expect(practice.start()).toBeTrue();
  practice.listening();
  expect(practice.finish('  ')).toBeFalse();
  expect(() => practice.complete(persist)).toThrow();
  expect(saved).toBeFalse();
  expect(updates).toEqual([{ phase: 'starting' }, { phase: 'listening' }, { phase: 'retry' }]);

  expect(practice.start()).toBeTrue();
  expect(practice.finish('  This is my first dictation.  ')).toBeTrue();
  practice.fail();
  expect(updates.at(-1)).toEqual({ phase: 'result', text: 'This is my first dictation.' });
  expect(() => practice.complete(() => { throw new Error('Settings write failed'); })).toThrow('Settings write failed');
  practice.complete(persist);
  expect(saved).toBeTrue();
  expect(practice.start()).toBeFalse();
});

test('leaving during a recording drops its late result and prevents queued practice from starting', () => {
  const updates: SetupPracticeUpdate[] = [];
  const practice = new SetupPractice(update => updates.push(update));
  expect(practice.start()).toBeTrue();
  practice.cancel();
  expect(practice.finish('A late test sentence.')).toBeFalse();
  expect(practice.start()).toBeFalse();
  expect(updates).toEqual([{ phase: 'starting' }]);
});
