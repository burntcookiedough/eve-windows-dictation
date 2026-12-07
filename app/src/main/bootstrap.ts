import { app, dialog } from 'electron';
import { readdirSync } from 'node:fs';
import { bootstrapApplication } from './bootstrap-core.js';
import { EVE_USER_DATA_DIRECTORY_NAME } from './identity.js';
import { addTransport, createLogger } from './lib/logger.js';
import { resolveQaProfileIsolation } from './qa-profile-isolation.js';
import { seedFreshCpuProfile } from './fresh-profile-model.js';
import { prepareUserDataRootSync } from './user-data-root.js';
import { applyDataReset, clearGpuPackData, isResetRelaunchArgument } from './data-reset.js';
import { createAppGpuPackManager } from './services/gpu-pack-manager.js';
import { applyLaunchOnBoot } from './login-item-policy.js';
import { createDiagnosticLogTransport } from './services/diagnostic-logs.js';

const log = createLogger('Bootstrap');

try {
  let freshProfile = false;
  const qaProfileIsolation = resolveQaProfileIsolation(process.argv);
  if (qaProfileIsolation) {
    app.setPath('appData', qaProfileIsolation.appDataPath);
  }

  await bootstrapApplication(app, async () => {
    const userData = app.getPath('userData');
    // Load settings after any reset and before importing the rest of main.
    const { getSetting } = await import('./services/settings.js');
    addTransport(createDiagnosticLogTransport(userData, () => getSetting('diagnosticLogs')));
    process.on('uncaughtExceptionMonitor', () => log.error('Uncaught main process exception'));
    if (seedFreshCpuProfile(userData, {
      freshProfile,
      packaged: app.isPackaged,
      platform: process.platform,
      modelOverride: process.env.MURMUR_WHISPER_MODEL,
    })) {
      log.info('Selected small speech model for fresh packaged profile');
    }
    return import('./index.js');
  }, {
    userDataDirectoryName: EVE_USER_DATA_DIRECTORY_NAME,
    beforeLoad: async (appDataPath) => {
      const failures = await applyDataReset(appDataPath, process.argv, async sharedPaths => {
        const auxiliaryFailures: ('gpu' | 'login')[] = [];
        const gpuCleared = await clearGpuPackData(appDataPath, process.env, async root =>
          (await createAppGpuPackManager(root).remove()).status === 'missing', sharedPaths).catch(() => false);
        if (!gpuCleared) auxiliaryFailures.push('gpu');
        if (app.isPackaged && process.platform === 'win32') {
          try {
            applyLaunchOnBoot(app, false);
          } catch {
            auxiliaryFailures.push('login');
          }
        }
        return auxiliaryFailures;
      });
      if (!failures) return;
      const profilePending = failures.includes('profile');
      freshProfile = !profilePending && !failures.includes('authorization');
      if (failures.length === 0) return;
      const details = {
        authorization: 'Eve could not verify the stored reset request.',
        profile: 'Some Eve profile files could not be safely removed. Check for locked files, redirected folders, or a custom Hugging Face cache location. Open Eve again to retry.',
        gpu: 'Some GPU pack files were kept because they are in use, could not be removed, or could not be verified as Eve-owned.',
        login: 'Eve could not turn off Open at login.',
      };
      void app.whenReady().then(() => dialog.showMessageBox({
        type: 'warning',
        title: 'Eve data reset incomplete',
        message: 'Eve could not finish deleting all data.',
        detail: failures.map(failure => details[failure]).join('\n\n'),
      })).catch(() => log.warn('Could not display the data reset result'))
        .finally(() => { if (profilePending) app.quit(); });
      // The pending marker will retry on reopen. Do not create new data first.
      if (profilePending) return false;
    },
    prepareUserDataRoot: (appDataPath, directoryName) => {
      const userDataPath = prepareUserDataRootSync(appDataPath, directoryName);
      // Electron can create cache files as soon as userData is assigned.
      freshProfile = readdirSync(userDataPath).length === 0;
      return userDataPath;
    },
  });
} catch (error: unknown) {
  const cause = error instanceof Error ? error : new Error(String(error));
  log.error('Application data bootstrap failed', { error: cause });
  const isReset = process.argv.some(isResetRelaunchArgument);
  dialog.showErrorBox(
    isReset ? 'Eve data reset incomplete' : 'Eve could not start',
    'Eve could not initialize its application data folder. Verify that the folder is a regular directory and that your account can write to it, then try again.'
  );
  app.quit();
}
