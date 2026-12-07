import { describe, expect, test } from 'bun:test';
import * as crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import * as url from 'node:url';
import {
  isElectronLaunchAllowed,
  spawnElectronSync,
} from './support/launch-electron.mjs';
import { loadWithFakes } from './support/load-with-fakes';

const APP_ROOT = path.resolve(import.meta.dir, '..');
const REQUIRED_ICO_SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256];
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function read(relativePath: string): Buffer {
  return readFileSync(path.join(APP_ROOT, relativePath));
}

function pngSize(buffer: Buffer): { width: number; height: number } {
  expect(buffer.subarray(0, 8)).toEqual(PNG_SIGNATURE);
  expect(buffer.toString('ascii', 12, 16)).toBe('IHDR');
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  };
}

function icoSizes(buffer: Buffer): number[] {
  expect(buffer.readUInt16LE(0)).toBe(0);
  expect(buffer.readUInt16LE(2)).toBe(1);
  const count = buffer.readUInt16LE(4);
  const sizes: number[] = [];

  for (let index = 0; index < count; index += 1) {
    const entry = 6 + index * 16;
    const width = buffer.readUInt8(entry) || 256;
    const height = buffer.readUInt8(entry + 1) || 256;
    expect(height).toBe(width);
    expect(buffer.readUInt16LE(entry + 4)).toBe(1);
    expect(buffer.readUInt16LE(entry + 6)).toBe(32);

    const length = buffer.readUInt32LE(entry + 8);
    const offset = buffer.readUInt32LE(entry + 12);
    expect(pngSize(buffer.subarray(offset, offset + length))).toEqual({
      width,
      height,
    });
    sizes.push(width);
  }

  return sizes;
}

/**
 * Run `scripts/build-icons.mjs` with a synthetic master and in-memory outputs.
 * It may import only Electron and Node, so no other image library can creep in.
 */
function runIconBuild(files: Map<string, Buffer>, args: string[] = [], masterSize = 2048) {
  const pngHeader = (width: number, height: number) => {
    const header = Buffer.concat([PNG_SIGNATURE, Buffer.alloc(16)]);
    header.write('IHDR', 12, 'ascii');
    header.writeUInt32BE(width, 16);
    header.writeUInt32BE(height, 20);
    return header;
  };
  const image = (width: number, height: number, bitmap = () => Buffer.alloc(width * height * 4, 255)) => ({
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    toBitmap: bitmap,
    resize: (size: { width: number; height: number }) => image(size.width, size.height),
    toPNG: () => pngHeader(width, height),
  });
  // An opaque square on a transparent canvas, with 12% padding on every side.
  const master = image(masterSize, masterSize, () => {
    const bitmap = Buffer.alloc(masterSize * masterSize * 4);
    const padding = Math.round(masterSize * 0.12);
    for (let y = padding; y < masterSize - padding; y += 1) {
      bitmap.fill(255, (y * masterSize + padding) * 4, ((y + 1) * masterSize - padding) * 4);
    }
    return bitmap;
  });
  const result = { exitCode: -1, written: [] as string[] };
  loadWithFakes('scripts/build-icons.mjs', {
    electron: {
      app: { exit: (code: number) => { result.exitCode = code; } },
      nativeImage: {
        createFromPath: () => master,
        createFromBitmap: (_bitmap: Buffer, size: { width: number; height: number }) => image(size.width, size.height),
      },
    },
    'node:crypto': crypto,
    'node:path': path,
    'node:url': url,
    'node:fs': {
      existsSync: (file: string) => files.has(file),
      readFileSync: (file: string) => files.get(file),
      writeFileSync: (file: string, data: Buffer) => { files.set(file, data); result.written.push(file); },
      mkdirSync: () => {},
    },
  }, { process: { argv: args }, console: { log: () => {}, error: () => {} } });
  return result;
}

describe('Gate 5B cactus resources', () => {
  // The committed images ship as they are, so their bytes are checked directly.
  test('keeps one 2048px alpha master and identical runtime PNG copies', () => {
    const master = read('resources/eve-cactus-master.png');
    expect(pngSize(master)).toEqual({ width: 2048, height: 2048 });

    const runtime = read('resources/icon.png');
    const renderer = read('src/renderer/public/icon.png');
    expect(pngSize(runtime)).toEqual({ width: 512, height: 512 });
    expect(crypto.createHash('sha256').update(runtime).digest('hex')).toBe(
      crypto.createHash('sha256').update(renderer).digest('hex')
    );
  });

  test('includes every required Windows size in application and tray ICOs', () => {
    for (const relativePath of [
      'resources/icon.ico',
      'resources/tray-light.ico',
      'resources/tray-dark.ico',
      'resources/tray-high-contrast.ico',
    ]) {
      expect(icoSizes(read(relativePath))).toEqual(REQUIRED_ICO_SIZES);
    }
  });

  test('builds every icon from the master, and --check only compares', () => {
    const { scripts } = JSON.parse(read('package.json').toString('utf8')) as { scripts: Record<string, string> };
    expect(scripts['build:icons']).toBe('electron scripts/build-icons.mjs');

    const files = new Map<string, Buffer>();
    const built = runIconBuild(files);
    expect(built.exitCode).toBe(0);
    expect(built.written.map((file) => path.relative(APP_ROOT, file).split(path.sep).join('/')).sort()).toEqual([
      'resources/icon.ico', 'resources/icon.png', 'resources/tray-dark.ico', 'resources/tray-high-contrast.ico',
      'resources/tray-light.ico', 'src/renderer/public/icon.png',
    ]);
    for (const [file, data] of files) {
      if (file.endsWith('.ico')) expect(icoSizes(data)).toEqual(REQUIRED_ICO_SIZES);
      else expect(pngSize(data)).toEqual({ width: 512, height: 512 });
    }

    const [output] = built.written as [string];
    expect(runIconBuild(files, ['--check'])).toEqual({ exitCode: 0, written: [] });
    files.set(output, Buffer.from('stale'));
    expect(runIconBuild(files, ['--check'])).toEqual({ exitCode: 1, written: [] });
    files.delete(output);
    expect(runIconBuild(files, ['--check'])).toEqual({ exitCode: 1, written: [] });
    expect(runIconBuild(new Map(), [], 1024)).toEqual({ exitCode: 1, written: [] });
  });

  test.skipIf(!isElectronLaunchAllowed())('keeps all derivatives reproducible from the tracked master', () => {
    const result = spawnElectronSync([path.join(APP_ROOT, 'scripts', 'build-icons.mjs'), '--check'], {
      cwd: APP_ROOT,
      timeoutMs: 30_000,
    });
    const output = `${result.stderr}${result.stdout}`;
    expect(result.exitCode, output).toBe(0);
  });
});
