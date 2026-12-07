// Runtime lease liveness checks and durable lease lifecycle.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  isRecord,
  type GpuPackContext,
  type RuntimeLease,
  type RuntimeLeaseRecord,
  type ValidatedGpuRuntime,
} from './gpu-pack-contracts.js';
import { readBoundedUtf8File } from './gpu-pack-records.js';
import { ensureRoot } from './gpu-pack-storage.js';

/** Checks whether a pack currently has an active or unprovably expired lease; fails closed. */
export async function isPackLeased(
  ctx: Pick<GpuPackContext, 'root' | 'rootIsAbsolute' | 'isProcessAlive'>,
  targetPackId: string,
): Promise<boolean> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(ctx.root, { withFileTypes: true });
  } catch {
    // Fail closed: if root cannot be read, assume pack is leased to protect files
    return true;
  }

  for (const entry of entries) {
    const match = entry.name.match(/^\.gpu-lease-([a-f0-9]{64})-(.+)\.json$/);
    if (!match) continue;
    const entryPackId = match[1];
    if (entryPackId !== targetPackId) continue;
    if (!entry.isFile() || entry.isSymbolicLink()) return true;

    const leasePath = path.join(ctx.root, entry.name);
    try {
      const raw = await readBoundedUtf8File(leasePath);
      if (!raw) {
        // Fail closed on unreadable or oversized matching lease file
        return true;
      }
      const parsed = JSON.parse(raw);
      if (
        !isRecord(parsed) ||
        parsed.schemaVersion !== 1 ||
        Object.keys(parsed).some(
          (key) =>
            !['schemaVersion', 'packId', 'leaseId', 'pid', 'serverPid', 'serverPids', 'serverBound', 'createdAt'].includes(key),
        ) ||
        (parsed.serverBound !== undefined && typeof parsed.serverBound !== 'boolean') ||
        parsed.packId !== entryPackId ||
        !Number.isSafeInteger(parsed.createdAt) || (parsed.createdAt as number) <= 0 ||
        !Number.isSafeInteger(parsed.pid) || (parsed.pid as number) <= 0 ||
        parsed.leaseId !== match[2] ||
        (parsed.serverPid !== null && (!Number.isSafeInteger(parsed.serverPid) || (parsed.serverPid as number) <= 0)) ||
        (parsed.serverPids !== undefined &&
          (!Array.isArray(parsed.serverPids) ||
            parsed.serverPids.length > 16 ||
            parsed.serverPids.some((pid) => !Number.isSafeInteger(pid) || pid <= 0)))
      ) {
        // Fail closed on malformed matching lease JSON
        return true;
      }

      const appAlive = ctx.isProcessAlive(parsed.pid as number);
      const serverPid = typeof parsed.serverPid === 'number' ? parsed.serverPid : null;
      const serverPids = Array.isArray(parsed.serverPids) ? (parsed.serverPids as number[]) : [];
      const serverAlive =
        (serverPid !== null && ctx.isProcessAlive(serverPid)) || serverPids.some(ctx.isProcessAlive);

      // An app can die between spawn and the first durable bind. Without a
      // recorded child identity, absence of a live server cannot be proven.
      if (
        appAlive ||
        serverAlive ||
        parsed.serverBound === false ||
        (serverPid === null && serverPids.length === 0)
      ) {
        return true;
      } else {
        // Both app and server confirmed dead -> expired lease
        try {
          await ensureRoot(ctx);
          if ((await readBoundedUtf8File(leasePath)) !== raw) return true;
          await fs.promises.unlink(leasePath);
        } catch {}
      }
    } catch {
      // Fail closed on any parse / file read error for matching lease
      return true;
    }
  }
  return false;
}

/** Writes an exclusive durable lease record and returns the handle for binding PIDs and releasing. */
export async function openRuntimeLease(
  ctx: Pick<GpuPackContext, 'root' | 'rootIsAbsolute' | 'descriptor'>,
  runtime: ValidatedGpuRuntime,
): Promise<RuntimeLease> {
  const leaseId = randomUUID();
  const leaseFileName = `.gpu-lease-${ctx.descriptor.packId}-${leaseId}.json`;
  const leasePath = path.join(ctx.root, leaseFileName);
  const leaseData: RuntimeLeaseRecord = {
    schemaVersion: 1,
    packId: ctx.descriptor.packId,
    leaseId,
    pid: process.pid,
    serverPid: null,
    serverPids: [],
    serverBound: false,
    createdAt: Date.now(),
  };

  await fs.promises.writeFile(leasePath, `${JSON.stringify(leaseData)}\n`, {
    encoding: 'utf8',
    flag: 'wx',
    mode: 0o600,
  });

  let released = false;
  let leaseWrites: Promise<void> = Promise.resolve();

  return {
    runtime,
    async bindServerPid(serverPid: number, role: 'wrapper' | 'server' = 'server'): Promise<void> {
      if (released) throw new Error('Runtime lease has been released');
      if (!Number.isSafeInteger(serverPid) || serverPid <= 0) {
        throw new Error('Invalid server PID');
      }
      const write = leaseWrites.then(async () => {
        await ensureRoot(ctx);
        if (!leaseData.serverPids.includes(serverPid)) {
          if (leaseData.serverPids.length >= 16) throw new Error('Runtime lease PID bound exceeded');
          leaseData.serverPids.push(serverPid);
        }
        leaseData.serverPid = serverPid;
        if (role === 'server') leaseData.serverBound = true;
        const tmpPath = path.join(ctx.root, `${leaseFileName}.tmp-${randomUUID()}`);
        await fs.promises.writeFile(tmpPath, `${JSON.stringify(leaseData)}\n`, {
          encoding: 'utf8',
          flag: 'wx',
          mode: 0o600,
        });
        await fs.promises.rename(tmpPath, leasePath);
      });
      leaseWrites = write.catch(() => {});
      await write;
    },
    async release(): Promise<void> {
      released = true;
      await leaseWrites;
      try {
        await ensureRoot(ctx);
        const raw = await readBoundedUtf8File(leasePath, { throwOnIoFailure: true });
        if (!raw) return;
        const record = JSON.parse(raw);
        if (
          !isRecord(record) ||
          record.packId !== leaseData.packId ||
          record.leaseId !== leaseData.leaseId ||
          record.pid !== leaseData.pid
        ) {
          return;
        }
        await fs.promises.unlink(leasePath);
      } catch (error) {
        // An absent or replaced record cannot be released by this owner.
        if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    },
  };
}
