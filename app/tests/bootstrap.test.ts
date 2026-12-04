import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { bootstrapApplication, type BootstrapApp } from '../src/main/bootstrap-core';
import {
  EVE_IDENTITY,
  EVE_PRODUCT_NAME,
  EVE_USER_DATA_DIRECTORY_NAME,
  MURMUR_IDENTITY,
} from '../src/main/identity';

const APP_DATA_PATH = path.join('test-root', 'AppData', 'Roaming');

class FakeApp implements BootstrapApp {
  readonly events: string[] = [];
  lockGranted = true;

  requestSingleInstanceLock(): boolean {
    this.events.push('lock');
    return this.lockGranted;
  }

  quit(): void {
    this.events.push('quit');
  }

  getPath(name: 'appData'): string {
    this.events.push(`get:${name}`);
    return APP_DATA_PATH;
  }

  setPath(name: 'userData' | 'sessionData', value: string): void {
    this.events.push(`set:${name}:${value}`);
  }

  setAppUserModelId(id: string): void {
    this.events.push(`app-id:${id}`);
  }
}

describe('application identity bootstrap', () => {
  test('uses the approved Eve application ID with the frozen installer GUID', () => {
    expect(MURMUR_IDENTITY).toEqual({
      productName: 'Murmur',
      appId: 'com.murmur.app',
      userDataDirectoryName: 'murmur',
      nsisGuid: '0204d005-75b3-5b31-b1f6-ef2831e2b204',
    });
    expect(EVE_IDENTITY).toEqual({
      productName: 'Eve',
      appId: 'io.github.burntcookiedough.eve',
      userDataDirectoryName: 'Eve',
      nsisGuid: '0204d005-75b3-5b31-b1f6-ef2831e2b204',
    });
    expect(EVE_PRODUCT_NAME).toBe('Eve');
    expect(EVE_USER_DATA_DIRECTORY_NAME).toBe('Eve');
  });

  test('selects Eve paths before locking and loading application modules', async () => {
    const fakeApp = new FakeApp();

    const loaded = await bootstrapApplication(
      fakeApp,
      async () => {
        fakeApp.events.push('load');
      },
      {
        platform: 'win32',
        userDataDirectoryName: EVE_USER_DATA_DIRECTORY_NAME,
        prepareUserDataRoot: (appDataPath, directoryName) => {
          fakeApp.events.push(`prepare:${directoryName}`);
          return path.join(appDataPath, directoryName);
        },
        beforeLoad: () => { fakeApp.events.push('before-load'); },
      }
    );

    expect(loaded).toBeTrue();
    expect(fakeApp.events).toEqual([
      'get:appData',
      'prepare:Eve',
      `set:userData:${path.join(APP_DATA_PATH, 'Eve')}`,
      `set:sessionData:${path.join(APP_DATA_PATH, 'Eve')}`,
      'lock',
      'app-id:io.github.burntcookiedough.eve',
      'before-load',
      'load',
    ]);
  });

  test('selects Eve paths but does not load modules when another Eve instance owns the lock', async () => {
    const fakeApp = new FakeApp();
    fakeApp.lockGranted = false;

    const loaded = await bootstrapApplication(
      fakeApp,
      async () => {
        fakeApp.events.push('load');
      },
      {
        platform: 'win32',
        userDataDirectoryName: EVE_USER_DATA_DIRECTORY_NAME,
        prepareUserDataRoot: (appDataPath, directoryName) =>
          path.join(appDataPath, directoryName),
        beforeLoad: () => { fakeApp.events.push('before-load'); },
      }
    );

    expect(loaded).toBeFalse();
    expect(fakeApp.events).toEqual([
      'get:appData',
      `set:userData:${path.join(APP_DATA_PATH, 'Eve')}`,
      `set:sessionData:${path.join(APP_DATA_PATH, 'Eve')}`,
      'lock',
      'quit',
    ]);
  });

  test('does not set Electron paths or load modules when root preparation fails', async () => {
    const fakeApp = new FakeApp();

    await expect(
      bootstrapApplication(
        fakeApp,
        async () => {
          fakeApp.events.push('load');
        },
        {
          platform: 'win32',
          userDataDirectoryName: EVE_USER_DATA_DIRECTORY_NAME,
          prepareUserDataRoot: () => {
            fakeApp.events.push('prepare:failed');
            throw new Error('write denied');
          },
        }
      )
    ).rejects.toThrow('write denied');

    expect(fakeApp.events).toEqual([
      'get:appData',
      'prepare:failed',
    ]);
  });

  test('pending profile deletion prevents startup from writing new data', async () => {
    const fakeApp = new FakeApp();
    const cleanup = Promise.withResolvers<false>();
    const loaded = bootstrapApplication(fakeApp, async () => {
      fakeApp.events.push('load');
    }, {
      userDataDirectoryName: EVE_USER_DATA_DIRECTORY_NAME,
      prepareUserDataRoot: path.join,
      beforeLoad: () => cleanup.promise,
    });
    expect(fakeApp.events).not.toContain('load');
    cleanup.resolve(false);
    expect(await loaded).toBeFalse();
    expect(fakeApp.events).not.toContain('load');
  });
});
