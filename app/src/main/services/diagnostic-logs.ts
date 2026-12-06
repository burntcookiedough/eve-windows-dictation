import fs from 'node:fs';
import path from 'node:path';
import type { Transport } from '../lib/logger.js';
import { formatDiagnosticLogEvent } from './diagnostics-report.js';

const MAX_FILE_BYTES = 1024 * 1024;
const LOG_FILES = ['eve.log', 'eve.1.log', 'eve.2.log'];
const ROTATING_LOG_FILE = 'eve.log.rotating';

export function ensureDiagnosticLogDirectory(userDataPath: string): string {
  const directory = path.join(userDataPath, 'logs');
  fs.mkdirSync(directory, { recursive: true });
  if (!fs.lstatSync(directory).isDirectory()) throw new Error('Unsafe Eve log directory');
  return directory;
}

function logFileSize(file: string): number | undefined {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe Eve log file');
  return stat.size;
}

function finishStagedRotation(files: readonly string[], staging: string): void {
  const sizes = files.map(logFileSize);
  const stagingSize = logFileSize(staging);
  if (stagingSize === undefined) return;

  if (stagingSize > MAX_FILE_BYTES) {
    fs.unlinkSync(staging);
    return;
  }

  if (sizes[1] !== undefined && sizes[1] <= MAX_FILE_BYTES) {
    fs.renameSync(files[1]!, files[2]!);
  } else if (sizes[2] !== undefined && sizes[2] > MAX_FILE_BYTES) {
    fs.unlinkSync(files[2]!);
  }
  fs.renameSync(staging, files[1]!);
}

function rotateDiagnosticLogs(files: readonly string[], staging: string): void {
  const current = files[0]!;
  // Validate every file before touching anything so symlinks or hardlinks abort cleanly.
  const sizes = files.map(logFileSize);
  if (logFileSize(staging) !== undefined) {
    throw new Error('Staged diagnostic log rotation still pending');
  }

  const currentSize = sizes[0];
  if (currentSize === undefined) return;

  // Move eve.log aside first; if a viewer holds it open without delete sharing (EBUSY),
  // existing archives remain untouched and the caller drops this entry.
  fs.renameSync(current, staging);
  try {
    finishStagedRotation(files, staging);
  } catch (error) {
    try {
      if (fs.lstatSync(staging, { throwIfNoEntry: false }) && !fs.lstatSync(current, { throwIfNoEntry: false })) {
        fs.renameSync(staging, current);
      }
    } catch {
      // Preserve the original rotation failure for the logger transport handler.
    }
    throw error;
  }
}

export function createDiagnosticLogTransport(userDataPath: string, isEnabled: () => boolean): Transport {
  return (entry) => {
    const line = formatDiagnosticLogEvent(entry);
    if (line === null || isEnabled() !== true) return;

    const directory = ensureDiagnosticLogDirectory(userDataPath);
    const files = LOG_FILES.map(name => path.join(directory, name));
    const current = files[0]!;
    const staging = path.join(directory, ROTATING_LOG_FILE);
    if (logFileSize(staging) !== undefined) {
      finishStagedRotation(files, staging);
    }
    if ((logFileSize(current) ?? 0) + Buffer.byteLength(line) > MAX_FILE_BYTES) {
      rotateDiagnosticLogs(files, staging);
    }
    fs.appendFileSync(current, line, { mode: 0o600 });
  };
}
