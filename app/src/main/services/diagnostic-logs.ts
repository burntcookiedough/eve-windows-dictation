import fs from 'node:fs';
import path from 'node:path';
import type { Transport } from '../lib/logger.js';
import { formatDiagnosticLogEvent } from './diagnostics-report.js';

const MAX_FILE_BYTES = 1024 * 1024;
const LOG_FILES = ['eve.log', 'eve.1.log', 'eve.2.log'];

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

export function createDiagnosticLogTransport(userDataPath: string, isEnabled: () => boolean): Transport {
  return (entry) => {
    const line = formatDiagnosticLogEvent(entry);
    if (line === null || isEnabled() !== true) return;

    const directory = ensureDiagnosticLogDirectory(userDataPath);
    const files = LOG_FILES.map(name => path.join(directory, name));
    const current = files[0]!;
    if ((logFileSize(current) ?? 0) + Buffer.byteLength(line) > MAX_FILE_BYTES) {
      // Validate every file before shifting archives. A failed rotation skips
      // this entry through the logger's normal transport error handling.
      const sizes = files.map(logFileSize);
      for (let index = files.length - 1; index >= 0; index--) {
        const size = sizes[index];
        if (size === undefined) continue;
        if (index === files.length - 1 || size > MAX_FILE_BYTES) {
          fs.unlinkSync(files[index]!);
        } else {
          fs.renameSync(files[index]!, files[index + 1]!);
        }
      }
    }
    fs.appendFileSync(current, line, { mode: 0o600 });
  };
}
