import { app } from 'electron';
import fs from 'fs';
import path from 'path';
import type { ValidatedGpuRuntime } from './gpu-pack-manager.js';
import { buildChildEnvironment } from './server-environment.js';
import { serverManagerLog, type ServerCommand } from './server-manager-contracts.js';
import { CPU_FALLBACK_MODEL } from './server-startup.js';

/**
 * Get the command and arguments to spawn the packaged server.
 * Returns null if server path cannot be determined or in development mode.
 */
export function resolvePackagedServerCommand(gpuRuntime: ValidatedGpuRuntime | null): ServerCommand | null {
  // In production, the server is bundled with the app
  // The exact path depends on how the app is packaged

  // For now, assume the server is in resources/server relative to app path
  const isPackaged = app.isPackaged;

  if (isPackaged) {
    // Production: server is in resources
    const resourcesPath = process.resourcesPath;
    const serverDir = path.join(resourcesPath, 'server');
    const runtimePython = path.join(serverDir, '.runtime', 'python.exe');
    const legacyPython = path.join(serverDir, '.venv', 'Scripts', 'python.exe');
    const sitePackages = path.join(serverDir, '.venv', 'Lib', 'site-packages');
    const mainPy = path.join(serverDir, 'src', 'main.py');

    let pythonExe = runtimePython;
    if (!fs.existsSync(runtimePython)) {
      if (!fs.existsSync(legacyPython)) {
        serverManagerLog.error('Server Python runtime not found', {
          runtimePath: runtimePython,
          legacyPath: legacyPython,
        });
        return null;
      }
      pythonExe = legacyPython;
      serverManagerLog.warn('Using legacy virtual-environment Python; packaged builds should include .runtime', {
        path: legacyPython,
      });
    } else if (!fs.existsSync(sitePackages)) {
      serverManagerLog.error('Bundled server site-packages not found', { path: sitePackages });
      return null;
    }

    const systemPath = Object.entries(process.env).find(
      ([key]) => key.toLowerCase() === 'path',
    )?.[1];
    const bundledRuntimePath = gpuRuntime
      ? [gpuRuntime.directory, systemPath].filter(Boolean).join(path.delimiter)
      : systemPath;

    return {
      command: pythonExe,
      directRuntimeProcess: pythonExe === runtimePython,
      args: [mainPy],
      cwd: serverDir,
      env: {
        PYTHONNOUSERSITE: '1',
        PYTHONUTF8: '1',
        PYTHONPATH: fs.existsSync(sitePackages)
          ? [sitePackages, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter)
          : process.env.PYTHONPATH,
        PATH: bundledRuntimePath,
        MURMUR_APP_BUILD_ID: app.getVersion(),
        MURMUR_GPU_RUNTIME_DIR: gpuRuntime?.directory,
        MURMUR_GPU_PACK_ID: gpuRuntime?.packId,
      },
    };
  }

  // Development mode - this shouldn't be called, but provide fallback
  // In dev, run Python manually with the matching MURMUR_PID_FILE override.
  serverManagerLog.warn('getServerCommand called in development mode');
  return null;
}

/**
 * Build the synchronous child process environment for launching the server.
 */
export function buildServerLaunchEnvironment(options: {
  cmdEnv: NodeJS.ProcessEnv;
  pidFilePath: string;
  settingsFilePath: string;
  cpuFallback: boolean;
  gpuRuntime: ValidatedGpuRuntime | null;
}): NodeJS.ProcessEnv {
  const sessionOverrides: NodeJS.ProcessEnv = {
    MURMUR_PID_FILE: options.pidFilePath,
    MURMUR_SETTINGS_FILE: options.settingsFilePath,
    MURMUR_HOST: '127.0.0.1',
    MURMUR_PORT: '0',
  };
  if (options.cpuFallback) {
    sessionOverrides.MURMUR_WHISPER_DEVICE = 'cpu';
    sessionOverrides.MURMUR_WHISPER_MODEL = CPU_FALLBACK_MODEL;
  }
  const childEnv = buildChildEnvironment(process.env, options.cmdEnv, sessionOverrides);
  if (!options.gpuRuntime) {
    // Never inherit a user-supplied DLL path or pack ID into the CPU server.
    for (const key of Object.keys(childEnv)) {
      const upper = key.toUpperCase();
      if (upper === 'MURMUR_GPU_RUNTIME_DIR' || upper === 'MURMUR_GPU_PACK_ID') {
        delete childEnv[key];
      }
    }
  }
  // Transformers v5 removes this deprecated variable. HF_HOME and the
  // standard Hugging Face cache discovery continue to work normally.
  delete childEnv.TRANSFORMERS_CACHE;
  return childEnv;
}
