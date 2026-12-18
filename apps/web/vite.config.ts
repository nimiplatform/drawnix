/// <reference types='vitest' />
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { nxViteTsPaths } from '@nx/vite/plugins/nx-tsconfig-paths.plugin';
import { nimiAppVitePlugin } from '@nimiplatform/app-tools/vite';

const webRoot = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(webRoot, '../..');

export default defineConfig(({ mode }) => {
  const isWebCarrier =
    mode === 'web' || mode === 'web-release' || process.env.NIMI_APP_CARRIER === 'web';
  const outDir = path.resolve(repoRoot, isWebCarrier ? 'dist-web' : 'dist/renderer');

  return {
    root: webRoot,
    base: './',
    cacheDir: '../../node_modules/.vite/apps/web',

    define: {
      'import.meta.env.VITE_NIMI_MODE': JSON.stringify('1'),
    },

    server: {
      port: 4407,
      host: '127.0.0.1',
    },

    preview: {
      port: 4300,
      host: '127.0.0.1',
    },

    plugins: [
      nimiAppVitePlugin({
        root: repoRoot,
        ...(isWebCarrier ? { env: { NIMI_APP_CARRIER: 'web' } } : {}),
      }),
      react(),
      nxViteTsPaths(),
    ],

    build: {
      outDir,
      emptyOutDir: true,
      reportCompressedSize: true,
      commonjsOptions: {
        transformMixedEsModules: true,
      },
    },

    test: {
      watch: false,
      globals: true,
      environment: 'jsdom',
      include: ['src/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}'],
      coverage: {
        reportsDirectory: '../../coverage/apps/web',
        provider: 'v8',
      },
    },
  };
});
