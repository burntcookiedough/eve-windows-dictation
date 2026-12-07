import type { ChildProcess } from 'child_process';
import type { BrowserWindow } from 'electron';
import { IPC_CHANNELS } from '../../shared/constants.js';
import type { ServerLogEntry } from '../../shared/types.js';
import { BoundedLogDeliveryQueue, ServerLogFramer } from './server-log-transport.js';
import {
  MAX_LOG_ENTRIES,
  SERVER_LOG_DELIVERY_BATCH_SIZE,
  SERVER_LOG_DELIVERY_INTERVAL_MS,
} from './server-manager-contracts.js';

/**
 * Captures framed stdout/stderr output from the speech server child process
 * into a bounded ring buffer and delivers batches to the renderer window.
 */
export class ServerLogCapture {
  private logs: ServerLogEntry[] = [];
  private readonly pendingLogDelivery = new BoundedLogDeliveryQueue<ServerLogEntry>(MAX_LOG_ENTRIES);
  private logDeliveryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly getWindow: () => BrowserWindow | null) {}

  attach(child: ChildProcess): void {
    const stdoutFramer = new ServerLogFramer();
    const stderrFramer = new ServerLogFramer();
    const emitFramedLogs = (framer: ServerLogFramer, level: 'stdout' | 'stderr') => {
      for (const line of framer.flush()) {
        this.add(level, line);
      }
    };

    // Capture stdout
    child.stdout?.on('data', (data: Buffer) => {
      for (const line of stdoutFramer.push(data)) {
        this.add('stdout', line);
      }
    });
    child.stdout?.once('end', () => emitFramedLogs(stdoutFramer, 'stdout'));

    // Capture stderr
    child.stderr?.on('data', (data: Buffer) => {
      for (const line of stderrFramer.push(data)) {
        this.add('stderr', line);
      }
    });
    child.stderr?.once('end', () => emitFramedLogs(stderrFramer, 'stderr'));

    child.once('close', () => {
      emitFramedLogs(stdoutFramer, 'stdout');
      emitFramedLogs(stderrFramer, 'stderr');
    });
  }

  add(level: 'stdout' | 'stderr', message: string): void {
    const entry: ServerLogEntry = {
      timestamp: Date.now(),
      level,
      message: message.trimEnd(),
    };
    this.logs.push(entry);
    if (this.logs.length > MAX_LOG_ENTRIES) {
      this.logs.shift();
    }
    this.broadcastLog(entry);
  }

  clearPendingDelivery(): void {
    if (this.logDeliveryTimer !== null) {
      clearTimeout(this.logDeliveryTimer);
      this.logDeliveryTimer = null;
    }
    this.pendingLogDelivery.clear();
  }

  reset(): void {
    this.clearPendingDelivery();
    this.logs = [];
  }

  snapshot(): ServerLogEntry[] {
    return [...this.logs];
  }

  private broadcastLog(entry: ServerLogEntry): void {
    const mainWindow = this.getWindow();
    if (!mainWindow || mainWindow.isDestroyed()) return;
    this.pendingLogDelivery.enqueue(entry);
    this.scheduleLogDelivery();
  }

  private scheduleLogDelivery(): void {
    if (this.logDeliveryTimer !== null) return;

    this.logDeliveryTimer = setTimeout(() => {
      this.logDeliveryTimer = null;
      this.flushLogDelivery();
    }, SERVER_LOG_DELIVERY_INTERVAL_MS);
  }

  private flushLogDelivery(): void {
    const mainWindow = this.getWindow();
    if (!mainWindow || mainWindow.isDestroyed()) {
      this.pendingLogDelivery.clear();
      return;
    }

    for (const entry of this.pendingLogDelivery.drain(SERVER_LOG_DELIVERY_BATCH_SIZE)) {
      const currentWindow = this.getWindow();
      if (!currentWindow || currentWindow.isDestroyed()) {
        this.pendingLogDelivery.clear();
        return;
      }
      currentWindow.webContents.send(IPC_CHANNELS.SERVER_LOG, entry);
    }

    if (this.pendingLogDelivery.size > 0) {
      this.scheduleLogDelivery();
    }
  }
}
