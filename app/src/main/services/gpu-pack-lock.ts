// Root mutation lock: exclusive lock acquisition, identity-checked release, and stale-lock reclaim.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  GpuPackError,
  isRecord,
  LOCK_FILE_NAME,
  LOCK_RECLAIM_NAME,
  type GpuPackContext,
  type MutationLockRecord,
} from './gpu-pack-contracts.js';
import { readBoundedUtf8File } from './gpu-pack-records.js';

export type MutationLock = { release(): Promise<void> };

/** Acquires the root mutation lock for a single lifecycle or lease operation. */
export async function acquireMutationLock(
  ctx: Pick<GpuPackContext, 'root' | 'isProcessAlive'>,
  operation: 'install' | 'repair' | 'remove' | 'lease',
): Promise<MutationLock> {
  const lockPath = path.join(ctx.root, LOCK_FILE_NAME);
  const reclaimLockPath = path.join(ctx.root, LOCK_RECLAIM_NAME);
  const lockId = randomUUID();
  const content: MutationLockRecord = {
    schemaVersion: 1,
    lockId,
    pid: process.pid,
    createdAt: Date.now(),
    operation,
  };
  const serialized = `${JSON.stringify(content)}\n`;

  const tryCreate = async (): Promise<boolean> => {
    try {
      await fs.promises.writeFile(lockPath, serialized, {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      });
      return true;
    } catch (error) {
      if (isRecord(error) && error.code === 'EEXIST') {
        return false;
      }
      throw error;
    }
  };

  const releaseIfOwned = async (): Promise<void> => {
    try {
      const currentRaw = await readBoundedUtf8File(lockPath);
      if (currentRaw) {
        const currentParsed = JSON.parse(currentRaw);
        if (isRecord(currentParsed) && currentParsed.lockId === lockId) {
          await fs.promises.unlink(lockPath);
        }
      }
    } catch {}
  };

  if (await tryCreate()) {
    return { release: releaseIfOwned };
  }

  // Lock file exists: inspect for stale lock
  try {
    const raw = await readBoundedUtf8File(lockPath);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (
        isRecord(parsed) &&
        parsed.schemaVersion === 1 &&
        Number.isSafeInteger(parsed.pid) && (parsed.pid as number) > 0 &&
        typeof parsed.lockId === 'string'
      ) {
        if (!ctx.isProcessAlive(parsed.pid as number)) {
          // Reclaim lock serialization prevents races where one process unlinks another process's new lock
          let reclaimAcquired = false;
          try {
            await fs.promises.writeFile(
              reclaimLockPath,
              JSON.stringify({ pid: process.pid, createdAt: Date.now() }),
              { encoding: 'utf8', flag: 'wx', mode: 0o600 },
            );
            reclaimAcquired = true;
          } catch {
            // Never unlink a competing recovery guard: two stale readers could
            // otherwise remove a newly acquired guard and both reclaim the lock.
            throw new GpuPackError('busy', 'GPU pack mutation lock reclamation in progress', true);
          }

          try {
            // Under reclaim lock: re-verify lockPath still contains the exact stale lockId
            const checkRaw = await readBoundedUtf8File(lockPath);
            if (checkRaw) {
              const checkParsed = JSON.parse(checkRaw);
              if (
                isRecord(checkParsed) &&
                checkParsed.lockId === parsed.lockId &&
                !ctx.isProcessAlive(checkParsed.pid as number)
              ) {
                await fs.promises.unlink(lockPath);
                if (await tryCreate()) {
                  return { release: releaseIfOwned };
                }
              }
            }
          } finally {
            if (reclaimAcquired) {
              try {
                await fs.promises.unlink(reclaimLockPath);
              } catch {}
            }
          }
        }
      }
    }
  } catch (err) {
    if (err instanceof GpuPackError) throw err;
  }

  throw new GpuPackError('busy', 'GPU pack mutation is in progress', true);
}
