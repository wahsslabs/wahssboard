#!/usr/bin/env node
// The entry for `wahss`. It chooses between the server, the MCP server and the commands
// before bin/wahss.ts is loaded: that module ends the process with 0 when stdout closes,
// which is wrong for a server.

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';

// Before any import of our own code: an older Node would otherwise fail with a stack
// trace that does not say why.
const { engines } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const [minMajor, minMinor] = engines.node.match(/\d+/g).map(Number);
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < minMajor || (major === minMajor && minor < minMinor)) {
  process.stderr.write(`wahss: Wahssboard needs Node ${minMajor}.${minMinor} or newer, and this is ${process.versions.node}. Install a newer version and try again.\n`);
  process.exit(1);
}

await import('../server/visible-output.ts');

const [command, ...rest] = process.argv.slice(2);

// `wahss start --port 5005` would otherwise start on the usual port without a word.
function noArguments(advice: string) {
  if (rest.length === 0) return;
  process.stderr.write(`wahss: ${command} takes no arguments (got: ${rest.join(' ')}). ${advice}\n`);
  process.exit(1);
}

if (command === 'start') {
  noArguments('To use another port: PORT=5005 wahss start');
  // The service in docs/autostart.md runs `wahss start` itself, and must get through.
  const { SERVICE_LABELS, serviceAdvice } = await import('./lib/client-rules.ts');
  const advice = SERVICE_LABELS.includes(process.env.XPC_SERVICE_NAME ?? '') ? null : serviceAdvice(homedir(), existsSync);
  if (advice) {
    process.stderr.write(`wahss: nothing was started – ${advice}\n`);
    process.exit(1);
  }
  await import('../server/index.ts');
} else if (command === 'mcp') {
  noArguments('It is started by your MCP client and talks over stdin and stdout.');
  await import('./wahss-mcp.ts');
} else {
  await import('./wahss.ts');
}
