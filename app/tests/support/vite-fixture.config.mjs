import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, mergeConfig } from 'vite';
import baseConfig from '../../vite.config.ts';

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export default defineConfig((env) =>
  mergeConfig(
    typeof baseConfig === 'function' ? baseConfig(env) : baseConfig,
    {
      root: appRoot,
      publicDir: resolve(appRoot, 'src/renderer/public'),
      ...(process.env.EVE_VITE_CACHE_DIR ? { cacheDir: resolve(process.env.EVE_VITE_CACHE_DIR) } : {}),
      optimizeDeps: {
        entries: [
          resolve(appRoot, 'src/renderer/overlay/index.html'),
          resolve(appRoot, 'src/renderer/app/index.html'),
          resolve(appRoot, 'tests/fixtures/ui/*.html'),
        ],
      },
      server: {
        hmr: false,
        watch: null,
      },
    },
  ),
);
