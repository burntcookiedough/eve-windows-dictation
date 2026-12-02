import { join } from 'node:path';
import {
  ELECTRON_LAUNCH_REFUSED_MESSAGE,
  appRoot,
  isElectronLaunchAllowed,
  spawnElectronSync,
} from './support/launch-electron.mjs';

if (!isElectronLaunchAllowed()) {
  console.log(`SKIP: ${ELECTRON_LAUNCH_REFUSED_MESSAGE}`);
  process.exit(0);
}

const result = spawnElectronSync([join(appRoot, 'tests', 'history-insights.node-check.mjs')], {
  cwd: appRoot,
  runAsNode: true,
  stdio: 'inherit',
});

if (result.error) throw result.error;
process.exit(result.exitCode ?? 1);
