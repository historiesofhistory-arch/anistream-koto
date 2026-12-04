import path from 'path';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

import runtimeErrorOverlay from '@replit/vite-plugin-runtime-error-modal';

// PORT — required for `vite dev` / `vite preview` (the dev server).
// In production-only builds (CI / Docker) we don't need a real port — fall
// back to 3000 so `vite build` doesn't crash when PORT isn't set.
const rawPort = process.env.PORT ?? '3000';
const port = Number(rawPort);
if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

// BASE_PATH — where the app is mounted. Defaults to "/" so a plain
// `vite build` works out-of-the-box without env vars (Docker, CI, etc.).
// Override only if you're serving from a sub-path.
const basePath = process.env.BASE_PATH ?? '/';

// API target for the dev/preview proxy. When VITE_API_BASE_URL is set the
// frontend talks to that origin; otherwise it's the local Express backend.
const apiTarget = process.env.VITE_API_BASE_URL || 'http://localhost:8080';

// Backend routes that live OUTSIDE /api but are still served by the Express
// server — the stream relay pages the watch page embeds as its player iframe
// (`/koto.to`, `/abyss`). Without proxying these, `vite dev`
// and `vite preview` answer them with the SPA shell, and the app's own 404
// page renders INSIDE the video player ("the iframe loads the site itself" —
// user-reported 2026-10-11). Keep in sync with api-server/src/app.ts.
const backendRouteProxy: Record<string, { target: string; changeOrigin: true; secure: false }> = {
  '/api': { target: apiTarget, changeOrigin: true, secure: false },
  '/koto.to': { target: apiTarget, changeOrigin: true, secure: false },
  '/abyss': { target: apiTarget, changeOrigin: true, secure: false },
  '/test': { target: apiTarget, changeOrigin: true, secure: false },
};

export default defineConfig({
  base: basePath,
  // BUILD_ID / __BUILD_DATE__ — baked into the bundle so anyone can verify
  // WHICH build a device is actually running (Settings footer + console
  // banner + <html data-build>). CI passes BUILD_ID = git sha; local
  // builds get "dev". See src/lib/build-info.ts for the full story.
  define: {
    __BUILD_ID__: JSON.stringify(process.env.BUILD_ID || 'dev'),
    __BUILD_DATE__: JSON.stringify(new Date().toISOString()),
  },
  plugins: [
    react(),
    tailwindcss(),
    runtimeErrorOverlay(),
    ...(process.env.NODE_ENV !== 'production' &&
    process.env.REPL_ID !== undefined
      ? [
          await import('@replit/vite-plugin-cartographer').then((m) =>
            m.cartographer({
              root: path.resolve(import.meta.dirname, '..'),
            }),
          ),
          await import('@replit/vite-plugin-dev-banner').then((m) =>
            m.devBanner(),
          ),
        ]
      : []),
  ],
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, 'src'),
      '@assets': path.resolve(
        import.meta.dirname,
        '..',
        '..',
        'attached_assets',
      ),
    },
    dedupe: ['react', 'react-dom'],
  },
  root: path.resolve(import.meta.dirname),
  build: {
    outDir: path.resolve(import.meta.dirname, 'dist/public'),
    emptyOutDir: true,
  },
  server: {
    port,
    strictPort: true,
    host: '0.0.0.0',
    allowedHosts: true,
    fs: {
      strict: true,
    },
    // `/api` AND the relay pages (see backendRouteProxy above). If
    // VITE_API_BASE_URL is set, DON'T rewrite — we want requests to hit
    // `https://myapi.koyeb.app/...` directly. If it's NOT set (dev with local
    // backend), everything defaults to localhost:8080.
    proxy: backendRouteProxy,
  },
  preview: {
    port,
    host: '0.0.0.0',
    allowedHosts: true,
    // Dev parity: proxy /api + relay routes in `vite preview` too, so
    // production builds can be verified against a local backend AND the
    // player iframe gets the real relay pages (not the SPA 404 shell).
    proxy: backendRouteProxy,
  },
});
