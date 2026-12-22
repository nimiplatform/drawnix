/// <reference types='vitest' />
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { nxViteTsPaths } from '@nx/vite/plugins/nx-tsconfig-paths.plugin';
import { nimiAppVitePlugin } from '@nimiplatform/app-tools/vite';

const webRoot = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(webRoot, '../..');

function readRootPackageVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
      version?: unknown;
    };
    return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export default defineConfig(({ mode }) => {
  const isWebRelease = mode === 'web-release';
  const isWebCarrier =
    mode === 'web' || isWebRelease || process.env.NIMI_APP_CARRIER === 'web';
  const outDir = path.resolve(repoRoot, isWebCarrier ? 'dist-web' : 'dist/renderer');
  const releaseVersion = process.env.NIMI_WEB_VERSION?.trim() || readRootPackageVersion();
  const assetsDir = isWebRelease ? `_releases/${releaseVersion}/assets` : 'assets';
  const pluginEnv: Record<string, string> = {};
  if (isWebCarrier) {
    pluginEnv.NIMI_APP_CARRIER = 'web';
  }
  if (process.env.NIMI_WEB_ARCHIVE?.trim()) {
    pluginEnv.NIMI_WEB_ARCHIVE = path.resolve(repoRoot, process.env.NIMI_WEB_ARCHIVE.trim());
  }

  return {
    root: webRoot,
    base: isWebRelease ? '/' : './',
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
        ...(isWebRelease ? { release: true } : {}),
        ...(Object.keys(pluginEnv).length > 0 ? { env: pluginEnv } : {}),
      }),
      react(),
      nxViteTsPaths(),
    ],

    build: {
      outDir,
      emptyOutDir: true,
      assetsDir,
      minify: true,
      sourcemap: false,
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
