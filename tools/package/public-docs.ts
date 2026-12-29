// The documentation for people. tools/package/build.ts puts these files in the npm package, and
// the tests in server/ compare them with the code.
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const PUBLIC_DOCS = [
  'README.md', 'CONTRIBUTING.md', 'SECURITY.md',
  'docs/format.md', 'docs/cli.md', 'docs/mcp.md', 'docs/api.md',
  'docs/autostart.md', 'docs/claude-ai.md', 'docs/agent-guide/AGENTS-snippet.md',
  'docs/working-together.md', 'docs/working-on-its-own.md', 'docs/cloud-sessions.md',
  'docs/common-needs.md', 'docs/other-devices.md',
];

/** Where a document lies on disk. */
export function publicDoc(name: string): string {
  return join(ROOT, name);
}
