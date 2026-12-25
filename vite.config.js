import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { withCsp } from './tools/csp.ts';

// Only in the build: the development server puts scripts of its own in the page.
const csp = { name: 'wahss-csp', apply: 'build', transformIndexHtml: { order: 'post', handler: withCsp } };

export default defineConfig({
  plugins: [react(), csp],
  // Relative, so that the board works at "/" and also behind a proxy at "/wahssboard/".
  base: './',
  // Only this computer: the proxy leads to your own board, and it has no login. The Host header goes
  // through as it is, so that the server can turn a foreign one away (server/host-guard.ts).
  server: {
    host: '127.0.0.1',
    port: 3000,
    proxy: {
      '/api': { target: process.env.WAHSS_URL || 'http://127.0.0.1:5004', changeOrigin: false }
    }
  }
});
