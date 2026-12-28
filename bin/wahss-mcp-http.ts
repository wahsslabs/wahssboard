#!/usr/bin/env node
// Wahssboard's MCP tools over HTTP, for claude.ai, behind Cloudflare Tunnel and Access
// (docs/claude-ai.md). The same tools as in wahss-mcp.ts. Settings: lib/remote-config.ts.
//
// Every call passes lib/remote-auth.ts first. The headers of a call are never logged, and
// never passed on to the Wahssboard server: the assertion proves who the caller is, and
// Authorization can hold a secret.

import '../server/visible-output.ts';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { budgetFromEnv } from './lib/mcp-http.ts';
import { registerTools } from './lib/mcp-tools.ts';
import { loadRemoteConfig, remoteConfigPath } from './lib/remote-config.ts';
import type { RemoteConfig } from './lib/remote-config.ts';
import { createRemoteAuth, ASSERTION_HEADER } from './lib/remote-auth.ts';
import { accessLogPath, callIdentity, logRefused, logRunningAsInterrupted, openAccessLog, withAccessLog } from './lib/remote-audit.ts';
import type { RemoteCall } from './lib/remote-audit.ts';
import { loadInstructions, loadBoardSkills } from './lib/mcp-skills.ts';

const MAX_BODY_BYTES = 1024 * 1024;
const log = (msg: string) => process.stderr.write(`${new Date().toISOString()} wahssboard-mcp-http: ${msg}\n`);

function version() {
  try {
    const pkg = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
    return JSON.parse(readFileSync(pkg, 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

// In the first line of the log, to see if the process runs the code that is checked out.
function commit() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 5000 }).trim();
  } catch {
    return 'unknown';
  }
}

const configPath = remoteConfigPath(process.env);
let config: RemoteConfig;
try {
  config = loadRemoteConfig(configPath);
} catch (e) {
  log((e as Error).message);
  process.exit(1);
}
const budgetMs = budgetFromEnv(process.env);
const check = createRemoteAuth(config);

// A process that cannot keep the access log does not start.
const logPath = accessLogPath(process.env);
let writeAccess: (entry: object) => void;
try {
  writeAccess = openAccessLog(logPath);
} catch (e) {
  log(`the access log ${logPath} cannot be opened: ${(e as Error).message}`);
  process.exit(1);
}

// Always the same name, so that a change is recorded as `chat` whatever the client calls
// itself.
const REMOTE_CLIENT = 'claude-ai-remote';

const skills = await loadBoardSkills(log);
const instructions = loadInstructions(log);

const handler = createMcpHandler(() => {
  const server = withAccessLog(new McpServer({ name: 'wahssboard', version: version() }, { instructions }), writeAccess, log);
  registerTools(server, { baseUrl: config.wahssboardUrl, budgetMs, clientName: () => REMOTE_CLIENT, log, writes: config.writes });
  skills?.attach(server);
  return server;
}, { onerror: e => log(`mcp error: ${e.message}`) });

function single(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v.join(', ') : v;
}

function deny(res: ServerResponse, status: number) {
  const text = status === 503 ? 'Service Unavailable' : status === 421 ? 'Misdirected Request' : 'Forbidden';
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(`${text}\n`);
}

async function readBody(req: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function serve(req: IncomingMessage, res: ServerResponse) {
  const started = Date.now();
  const result = await check({
    host: single(req.headers.host),
    origin: single(req.headers.origin),
    assertion: single(req.headers[ASSERTION_HEADER]),
  });
  if (!result.ok) {
    log(`${req.method} ${req.url?.split('?')[0]} → ${result.status} (${result.reason})`);
    req.resume();
    return deny(res, result.status);
  }
  const body = req.method === 'GET' || req.method === 'HEAD' ? null : await readBody(req);
  if (body === null && req.method !== 'GET' && req.method !== 'HEAD') {
    log(`${req.method} ${req.url?.split('?')[0]} → 413 (${result.kind})`);
    res.writeHead(413, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Payload Too Large\n');
  }
  // Only the headers of the protocol. The assertion, cookies and Authorization stay here.
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (!(name.startsWith('mcp-') || name === 'content-type' || name === 'accept' || name === 'last-event-id')) continue;
    const v = single(value);
    if (v !== undefined) headers.set(name, v);
  }
  const url = `http://${config.hostnames[0]}${req.url || '/'}`;
  const request = new Request(url, { method: req.method, headers, body: body && body.length ? new Uint8Array(body) : undefined });
  const call: RemoteCall = { identity: result.identity, kind: result.kind, logged: [] };
  // After the answer but before end(), so that the line is in the log when the client has
  // its answer. Only when all of it was sent: a broken answer does not say what was refused.
  const afterAnswer = () => logRefused(body, call, writeAccess, log, started);
  let response: Response;
  try {
    response = await callIdentity.run(call, () => handler.fetch(request));
  } catch (e) {
    log(`the request failed: ${(e as Error).message}`);
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Internal Server Error\n');
  }
  const outHeaders: Record<string, string> = {};
  response.headers.forEach((v, k) => { outHeaders[k] = v; });
  res.writeHead(response.status, outHeaders);
  log(`${req.method} ${req.url?.split('?')[0]} → ${response.status} (${result.kind}, ${Date.now() - started} ms)`);
  if (!response.body) return res.end();
  // pipeline and not pipe: when the client hangs up, the source is closed too. With pipe
  // every abandoned stream stayed open, until the SDK's limit stopped new ones. An error in
  // the source also needs a listener, or the process dies.
  const delivered = await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream), res, { end: false })
    .then(() => true, () => false);
  if (!delivered) {
    // Cut off and not ended, so that half an answer does not look like a whole one.
    if (!res.destroyed) res.destroy();
    return;
  }
  afterAnswer();
  res.end();
}

const httpServer = createServer((req, res) => {
  serve(req, res).catch(e => {
    log(`unexpected error: ${(e as Error).message}`);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
});

httpServer.listen(config.port, '127.0.0.1', () => {
  log(`started: HEAD ${commit()}, node ${process.version}, listening on 127.0.0.1:${config.port}, server ${config.wahssboardUrl}, `
    + `${config.hostnames.length} host names, write tools ${config.writes ? 'on' : 'off'}, ${budgetMs} ms per call, access log ${logPath}`);
});

// Calls that are running may finish first: if a change has reached the server and the client
// gets no answer, it may send it again. After the limit they are logged as interrupted.
// WAHSS_REMOTE_STOP_MS is for tests. A service manager must wait longer than this before it
// kills the process.
const STOP_MS = Number(process.env.WAHSS_REMOTE_STOP_MS) > 0 ? Number(process.env.WAHSS_REMOTE_STOP_MS) : 10_000;
let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  log('stopping, waiting for the calls that are running');
  const finish = () => { void handler.close().finally(() => process.exit(0)); };
  const limit = setTimeout(() => {
    const interrupted = logRunningAsInterrupted();
    log(`stopping after ${STOP_MS} ms with calls left (${interrupted} tool calls logged as interrupted)`);
    httpServer.closeAllConnections();
    finish();
  }, STOP_MS);
  httpServer.close(() => { clearTimeout(limit); finish(); });
  httpServer.closeIdleConnections();
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
