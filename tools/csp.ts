// The Content Security Policy of the board's page, as a <meta> in index.html.
//
// It is the second protection. The first is src/lib/safeHtml.ts: no text from a
// card becomes anything but a few tags without attributes. If that ever fails,
// the browser still runs only the board's own script files and the two scripts
// in index.html, which are allowed by the hash of their text.
//
// It is a <meta> and not a header since the hash belongs to the text of the
// page: whoever writes the page writes the policy (vite.config.js, and
// tools/package/build.ts, which changes the scripts). `frame-ancestors` does not
// work in a <meta>, and the server sends it as a header (server/index.ts).
import { createHash } from 'node:crypto';

const META = /\s*<meta http-equiv="Content-Security-Policy"[^>]*>/;

/** The page with the policy for the scripts it has now, first in <head>. */
export function withCsp(html: string): string {
  const page = html.replace(META, '');
  const hashes = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map(([, code]) => `'sha256-${createHash('sha256').update(code).digest('base64')}'`);
  const policy = `script-src 'self' ${hashes.join(' ')}; object-src 'none'; base-uri 'none'`;
  return page.replace('<head>', () => `<head>\n    <meta http-equiv="Content-Security-Policy" content="${policy}" />`);
}
