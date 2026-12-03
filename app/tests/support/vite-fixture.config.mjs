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
    },
  ),
);
