#!/usr/bin/env node
// Wahssboard as an MCP server over stdio. A thin client of the Wahssboard server
// (WAHSS_URL), like `wahss`. The tools are in lib/mcp-tools.ts.
//
// stdout is the protocol. Everything else goes to stderr, which the host logs. The
// Wahssboard server is not called at the start: if it is down the tools say so, and the
// host still gets the list of them.

import '../server/visible-output.ts';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer, CLIENT_INFO_META_KEY } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { addressFromEnv, budgetFromEnv } from './lib/mcp-http.ts';
import { registerTools } from './lib/mcp-tools.ts';
import { loadInstructions, loadBoardSkills } from './lib/mcp-skills.ts';

const log = (msg: string) => process.stderr.write(`wahssboard-mcp: ${msg}\n`);

function version() {
  try {
    const pkg = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
    return JSON.parse(readFileSync(pkg, 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

const baseUrl = addressFromEnv(process.env);
const budgetMs = budgetFromEnv(process.env);
// Claude Desktop runs this in a Node of its own. If its log says that type stripping is
// `missing`, that Node is too old for .ts files.
log(`started: node ${process.version}, type stripping ${process.features.typescript || 'missing'}, server ${baseUrl}, ${budgetMs} ms per call`);

const skills = await loadBoardSkills(log);
const instructions = loadInstructions(log);

const handle = serveStdio(() => {
  const server = new McpServer({ name: 'wahssboard', version: version() }, { instructions });
  // Per call in the 2026 protocol, else from the handshake. `any`: the SDK types the
  // envelope as `{}`.
  const clientName = (ctx: any) => ctx?.mcpReq?.envelope?.[CLIENT_INFO_META_KEY]?.name
    ?? server.server.getClientVersion()?.name;
  registerTools(server, { baseUrl, budgetMs, clientName, log });
  skills?.attach(server);
  return server;
}, { onerror: e => log(`error: ${e.message}`) });

const stop = () => { void handle.close().finally(() => process.exit(0)); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
