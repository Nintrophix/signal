import { resolve } from 'node:path';
import { defineConfig } from 'vite';

// App bundle → dist/client/app, served by the local server.
export default defineConfig({
  root: resolve(__dirname, 'src/client/app'),
  base: '/',
  publicDir: false,
  build: {
    outDir: resolve(__dirname, 'dist/client/app'),
    emptyOutDir: true,
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    sourcemap: false,
    target: 'es2022',
  },
});
