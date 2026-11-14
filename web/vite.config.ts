import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

// The playground imports the Calendizer library's TYPES directly from ../src.
// API/feed requests are proxied to the Worker (`wrangler dev` on :8790) in
// development; in production the Worker serves this built SPA and the API itself.
export default defineConfig({
  plugins: [react()],
  // The solve worker lazy-loads the HiGHS WASM (dynamic import) → the worker
  // bundle must be an ES module (the default iife can't code-split).
  worker: { format: 'es' },
  resolve: {
    alias: {
      calendizer: path.resolve(__dirname, '../src/index.ts'),
    },
  },
  server: {
    fs: { allow: [path.resolve(__dirname, '..')] },
    // As if the page were on the Worker's origin (its APP_ORIGIN in .dev.vars), which
    // sign-in requires: the session cookie and the Origin check belong to it.
    proxy: Object.fromEntries(
      ['/api', '/auth', '/feed'].map((p) => [
        p,
        { target: 'http://localhost:8790', changeOrigin: true, headers: { origin: 'http://localhost:8790' } },
      ])
    ),
  },
});
