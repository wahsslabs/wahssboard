import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { withCsp } from './tools/csp.ts';
import en from './src/i18n/en.json' with { type: 'json' };

// Only in the build: the development server puts scripts of its own in the page.
const csp = { name: 'wahss-csp', apply: 'build', transformIndexHtml: { order: 'post', handler: withCsp } };

// The languages of the board, for the script in index.html that runs before the app.
const languages = {
  name: 'wahss-languages',
  transformIndexHtml: { order: 'pre', handler: html => html.replace('%LANGUAGES%', Object.keys(en.language).filter(l => l !== 'system').join("', '")) },
};

// What the dialog about the program shows (src/components/AboutDialog.tsx).
const file = name => readFileSync(new URL(name, import.meta.url), 'utf8');
const { version, repository } = JSON.parse(file('package.json'));
const program = { version, repo: repository.url.replace(/^git\+|\.git$/g, ''), license: file('LICENSE') };

export default defineConfig({
  define: { __PROGRAM__: JSON.stringify(program) },
  plugins: [react(), languages, csp],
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
