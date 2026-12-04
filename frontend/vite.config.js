import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// The dev server proxies /api to the backend so the app is same-origin:
// HTTP-only SameSite=Strict auth cookies work without exposing tokens to JS.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const apiTarget = env.VITE_DEV_API_TARGET || 'http://localhost:3000';

  return {
    plugins: [react(), tailwindcss()],
    server: {
      port: 5173,
      proxy: {
        '/api': { target: apiTarget, changeOrigin: false },
      },
    },
    test: {
      environment: 'jsdom',
      globals: true,
      setupFiles: ['./src/test/setup.js'],
      css: false,
      // Headroom for CPU contention when every core runs a jsdom worker (a 50-row page's role
      // queries take ~0.7s alone, >5s under full parallel load). Assertions are unaffected.
      testTimeout: 15000,
    },
  };
});
