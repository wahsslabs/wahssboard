// The remote MCP server: bin/wahss-mcp-http.ts as a real process behind a local stand-in for
// Cloudflare Access (an RSA key pair and a JWKS server on loopback), with a stub in place of
// the board's server.
//
// Part A: units, the config schema and hostNameOf.
//
// Part B: the check. Host, Origin and the token in every negative form, the identity from its
// claims, 503 when JWKS cannot be reached, and never a 401. For every refused call the stub
// must not have seen a single request.
//
// Part C: an accepted call. initialize, the list of tools (only the read ones when writes is
// off), and a tool call that reaches the stub with X-Wahss-Client: chat and none of the
// client's headers.
//
// Part D: writes to a real server on temporary projects. The card is written to PLAN.md by the
// server, the card history says chat, and the access log has one line per tool call with the
// identity from the token. A shutdown waits for a call in progress, and a process that cannot
// keep an access log does not start.
//
// Ports come from `listen(0)`, and every child process is killed in `finally`.

import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import type { Server, IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { RemoteConfigSchema } from '../bin/lib/remote-config.ts';
import { hostNameOf, isAllowedHost } from './host-guard.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BIN = resolve(__dirname, '..', 'bin/wahss-mcp-http.ts');
const SERVER = resolve(__dirname, 'index.ts');

let failed = 0, passed = 0;
function eq(got: unknown, expected: unknown, label: string) {
  if (JSON.stringify(got) === JSON.stringify(expected)) { passed++; } else {
    failed++;
    console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`);
  }
}
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

function listen(server: Server): Promise<number> {
  return new Promise(r => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)));
}
function freePort(): Promise<number> {
  const probe = createServer();
  return listen(probe).then(port => new Promise(r => probe.close(() => r(port))));
}

// ── Part A: units ──

const BASE = {
  port: 5999,
  wahssboardUrl: 'http://127.0.0.1:5004',
  hostnames: ['board.example.org'],
  access: { issuer: 'https://team.cloudflareaccess.com', audience: ['aud-1'] },
  allow: { emails: ['me@example.org'] },
};
const isValid = (c: object) => RemoteConfigSchema.safeParse(c).success;
eq(isValid(BASE), true, 'config: the basic form is accepted');
eq(isValid({ ...BASE, unknown: 1 }), false, 'config: an unknown key is rejected');
eq(isValid({ ...BASE, access: { ...BASE.access, extra: 1 } }), false, 'config: an unknown key in access is rejected');
eq(isValid({ ...BASE, access: { ...BASE.access, issuer: 'http://team.cloudflareaccess.com' } }), false, 'config: an http issuer outside loopback is rejected');
eq(isValid({ ...BASE, access: { ...BASE.access, issuer: 'https://team.cloudflareaccess.com/x' } }), false, 'config: an issuer with a path is rejected');
eq(isValid({ ...BASE, access: { ...BASE.access, audience: [] } }), false, 'config: an empty audience is rejected');
eq(isValid({ ...BASE, allow: { emails: [] } }), false, 'config: no allowed identity is rejected');
eq(isValid({ ...BASE, wahssboardUrl: 'http://10.0.0.5:5004' }), false, 'config: a wahssboardUrl outside loopback is rejected');
eq(isValid({ ...BASE, hostnames: ['Board.example.org'] }), false, 'config: a host name with capitals is rejected');
eq(isValid({ ...BASE, hostnames: ['board.example.org:443'] }), false, 'config: a host name with a port is rejected');
eq(isValid({ ...BASE, allowedOrigins: ['https://claude.ai/'] }), false, 'config: an origin with a slash is rejected');
eq(RemoteConfigSchema.parse(BASE).writes, false, 'config: the write tools are off by default');

eq(hostNameOf('board.example.org'), 'board.example.org', 'hostNameOf: a plain name');
eq(hostNameOf('BOARD.example.org:443'), 'board.example.org', 'hostNameOf: lower case, the port removed');
eq(hostNameOf('evil.example@board.example.org'), null, 'hostNameOf: a user part is rejected');
eq(hostNameOf('board.example.org#x'), null, 'hostNameOf: a fragment is rejected');
eq(hostNameOf(undefined), null, 'hostNameOf: a missing header');
// The board's own server never accepts a public name, so the remote host name does not reach
// it even if the tunnel points there by mistake.
eq(isAllowedHost('board.example.org'), false, 'the board\'s server: a public name is refused (421)');

// ── Parts B and C: a real process ──

const HOST = 'board.example.org';
const AUD = 'aud-test-1';
const EMAIL = 'ada@example.org';
const TOKEN_ID = 'abc123.access';
const ORIGIN_OK = 'https://claude.ai';

type Answer = { status: number; headers: IncomingHttpHeaders; body: string; };
function post(port: number, path: string, headers: Record<string, string>, body: string, method = 'POST'): Promise<Answer> {
  return new Promise((res, rej) => {
    const r = httpRequest({ host: '127.0.0.1', port, path, method, headers: { ...headers, 'content-length': Buffer.byteLength(body) } }, s => {
      let data = '';
      s.setEncoding('utf8');
      s.on('data', d => { data += d; });
      s.on('end', () => res({ status: s.statusCode ?? 0, headers: s.headers, body: data }));
    });
    r.on('error', rej);
    r.end(body);
  });
}

// SSE or JSON, since the SDK answers with either.
function jsonrpc(s: Answer): any {
  if (String(s.headers['content-type']).startsWith('text/event-stream')) {
    const line = s.body.split('\n').find(l => l.startsWith('data: '));
    return line ? JSON.parse(line.slice(6)) : null;
  }
  try { return JSON.parse(s.body); } catch { return null; }
}

const MCP_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const initBody = (name = 'claude-ai') => JSON.stringify({
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name, version: '1.0.0' } },
});
const callBody = (name: string, args: object = {}) => JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } });
const listBody = JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });

const b64url = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');

const children: ChildProcess[] = [];
const servers: Server[] = [];
const tmp = mkdtempSync(join(tmpdir(), 'wahss-remote-test-'));
// HOME is empty, or ~/.wahss/skills and instructions.md would replace the ones that ship.
process.env.HOME = tmp;

// Every process gets its own WAHSS_STATE_DIR in the temporary folder. Otherwise the access log
// ends up in ~/.wahss, beside the real one.
async function startRemote(config: object, env: Record<string, string> = {}): Promise<{ port: number; stderr: () => string; proc: ChildProcess; stateDir: string; }> {
  const port = await freePort();
  const path = join(tmp, `remote-${port}.json`);
  const stateDir = join(tmp, `state-${port}`);
  writeFileSync(path, JSON.stringify({ ...config, port }));
  const proc = spawn('node', [BIN], { env: { ...process.env, WAHSS_REMOTE_CONFIG: path, WAHSS_STATE_DIR: stateDir, ...env }, stdio: ['ignore', 'ignore', 'pipe'] });
  children.push(proc);
  let stderr = '';
  proc.stderr!.on('data', d => { stderr += d; });
  const end = Date.now() + 120_000;
  while (!stderr.includes('listening on') && Date.now() < end && proc.exitCode === null) await sleep(50);
  if (!stderr.includes('listening on')) throw new Error(`the remote process did not start: ${stderr}`);
  return { port, stderr: () => stderr, proc, stateDir };
}

try {
  // The stand-in for Access: a key pair, with JWKS on loopback.
  const KID = 'kid-1';
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const foreign = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: KID, alg: 'RS256', use: 'sig' };
  let jwksCalls = 0;
  const jwksServer = createServer((req, res) => {
    jwksCalls++;
    if (req.url !== '/cdn-cgi/access/certs') { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  servers.push(jwksServer);
  const ISSUER = `http://127.0.0.1:${await listen(jwksServer)}`;

  // The stub in place of the board's server: counts the calls and keeps their headers.
  const stubCalls: { url: string; headers: IncomingHttpHeaders; }[] = [];
  const stub = createServer((req, res) => {
    stubCalls.push({ url: req.url || '', headers: req.headers });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/api/projects') return res.end(JSON.stringify({ projects: [{ name: 'Sandbox', exists: true, counts: { backlog: 1 } }], allowedHtmlTags: ['strong'] }));
    res.end('{}');
  });
  servers.push(stub);
  const STUB_URL = `http://127.0.0.1:${await listen(stub)}`;

  const config = {
    wahssboardUrl: STUB_URL,
    hostnames: [HOST],
    access: { issuer: ISSUER, audience: [AUD] },
    allow: { emails: [EMAIL], serviceTokens: [TOKEN_ID] },
    allowedOrigins: [ORIGIN_OK],
  };

  const now = () => Math.floor(Date.now() / 1000);
  async function token(claims: Record<string, unknown> = {}, { key = privateKey, kid = KID, iss = ISSUER, aud = [AUD] as string[] | string, exp = now() + 600 } = {}) {
    const jwt = new SignJWT({ email: EMAIL, type: 'app', ...claims })
      .setProtectedHeader({ alg: 'RS256', kid })
      .setIssuer(iss).setAudience(aud).setIssuedAt().setExpirationTime(exp);
    return jwt.sign(key);
  }

  const remote = await startRemote(config);
  const P = remote.port;
  const withHeaders = async (extra: Record<string, string>, body = initBody()) => post(P, '/mcp', { ...MCP_HEADERS, host: HOST, ...extra }, body);

  // Part B: refused, and the stub untouched.
  const refusedCalls: [string, Record<string, string>, number][] = [
    ['no token', {}, 403],
    ['an empty token', { [`cf-access-jwt-assertion`]: '' }, 403],
    ['rubbish as a token', { 'cf-access-jwt-assertion': 'not.one.jwt' }, 403],
    ['only the email header, no token', { 'cf-access-authenticated-user-email': EMAIL }, 403],
    ['a wrong signature (another key, the same kid)', { 'cf-access-jwt-assertion': await token({}, { key: foreign.privateKey }) }, 403],
    ['a wrong aud', { 'cf-access-jwt-assertion': await token({}, { aud: ['other-app'] }) }, 403],
    ['a wrong iss', { 'cf-access-jwt-assertion': await token({}, { iss: 'https://evil.cloudflareaccess.com' }) }, 403],
    ['expired', { 'cf-access-jwt-assertion': await token({}, { exp: now() - 3600 }) }, 403],
    ['nbf in the future', { 'cf-access-jwt-assertion': await token({ nbf: now() + 3600 }) }, 403],
    ['an unknown kid', { 'cf-access-jwt-assertion': await token({}, { kid: 'kid-unknown' }) }, 403],
    ['a wrong email', { 'cf-access-jwt-assertion': await token({ email: 'other@example.org' }) }, 403],
    ['a service token that is not allowed', { 'cf-access-jwt-assertion': await token({ email: undefined, common_name: 'foreign.access' }) }, 403],
    ['a token without an identity', { 'cf-access-jwt-assertion': await token({ email: undefined }) }, 403],
    ['a strange Origin', { 'cf-access-jwt-assertion': await token(), origin: 'https://evil.example' }, 403],
    ['a wrong host name', { 'cf-access-jwt-assertion': await token(), host: 'other.example.org' }, 421],
    ['a user part in Host', { 'cf-access-jwt-assertion': await token(), host: `evil.example@${HOST}` }, 421],
    ['fragment in Host', { 'cf-access-jwt-assertion': await token(), host: `${HOST}#x` }, 421],
    ['loopback as Host', { 'cf-access-jwt-assertion': await token(), host: '127.0.0.1' }, 421],
  ];
  // alg: none and HS256 are built by hand, since jose does not sign them with an RSA key.
  const claimsBase = { email: EMAIL, iss: ISSUER, aud: [AUD], exp: now() + 600, iat: now() };
  refusedCalls.push(['alg: none', { 'cf-access-jwt-assertion': `${b64url({ alg: 'none', kid: KID })}.${b64url(claimsBase)}.` }, 403]);
  const hs = await new SignJWT(claimsBase).setProtectedHeader({ alg: 'HS256', kid: KID }).sign(new TextEncoder().encode(JSON.stringify(jwk)));
  refusedCalls.push(['HS256 with the public key as the secret', { 'cf-access-jwt-assertion': hs }, 403]);

  // A token without exp: jose only requires it when requiredClaims says so.
  refusedCalls.push(['a token without exp', { 'cf-access-jwt-assertion': await new SignJWT({ email: EMAIL }).setProtectedHeader({ alg: 'RS256', kid: KID }).setIssuer(ISSUER).setAudience([AUD]).sign(privateKey) }, 403]);

  // The reason in the log says WHICH check refused. Two of them have another one behind them
  // (jose also rejects an empty token and an HS256 key that is not RSA), so the status alone
  // cannot tell them apart.
  const expectedReasons: Record<string, string> = {
    'no token': 'no-assertion',
    'an empty token': 'no-assertion',
    'alg: none': 'assertion:ERR_JOSE_ALG_NOT_ALLOWED',
    'HS256 with the public key as the secret': 'assertion:ERR_JOSE_ALG_NOT_ALLOWED',
    'a token without exp': 'assertion:ERR_JWT_CLAIM_VALIDATION_FAILED',
  };
  for (const [name, headers, expected] of refusedCalls) {
    const before = stubCalls.length;
    const logBefore = remote.stderr().length;
    const s = await withHeaders(headers);
    eq(s.status, expected, `refused: ${name} → ${expected}`);
    if (expectedReasons[name]) {
      await sleep(50);
      const line = remote.stderr().slice(logBefore);
      eq(line.includes(`→ ${expected} (${expectedReasons[name]})`), true, `refused: ${name}, the reason ${expectedReasons[name]} in the log (got ${JSON.stringify(line.trim())})`);
    }
    eq(s.headers['www-authenticate'], undefined, `refused: ${name}, no WWW-Authenticate`);
    eq(stubCalls.length - before, 0, `refused: ${name}, the stub saw no call`);
  }
  // A tool call with a made-up token never reaches the tool.
  {
    const before = stubCalls.length;
    const s = await withHeaders({ 'cf-access-jwt-assertion': await token({}, { key: foreign.privateKey }) }, callBody('wahssboard_list_projects'));
    eq([s.status, stubCalls.length - before], [403, 0], 'refused: tools/call with a made-up token does not reach the tool');
  }

  // Part C: accepted.
  const ok = { 'cf-access-jwt-assertion': await token() };
  {
    const s = await withHeaders(ok);
    eq(s.status, 200, 'accepted: initialize → 200');
    eq(jsonrpc(s)?.result?.serverInfo?.name, 'wahssboard', 'accepted: serverInfo');
  }
  {
    const s = await withHeaders(ok, listBody);
    const name = (jsonrpc(s)?.result?.tools || []).map((t: { name: string }) => t.name).sort();
    eq(name, ['wahssboard_list_cards', 'wahssboard_list_projects', 'wahssboard_search_cards', 'wahssboard_show_card'], 'accepted: only the read tools when writes is off');
  }
  {
    const before = stubCalls.length;
    const s = await withHeaders({
      ...ok,
      authorization: 'Bearer secret', cookie: 'CF_Authorization=x', 'x-wahss-client': 'cli', 'x-wahss-defer': '0',
      'cf-access-authenticated-user-email': 'other@example.org',
    }, callBody('wahssboard_list_projects'));
    eq(s.status, 200, 'accepted: tools/call → 200');
    eq(jsonrpc(s)?.result?.structuredContent?.projects?.[0]?.name, 'Sandbox', 'accepted: the answer comes from the server');
    const newCalls = stubCalls.slice(before);
    eq(newCalls.map(a => a.url), ['/api/projects'], 'accepted: exactly one call to the server, with a fixed path');
    const h = newCalls[0]?.headers || {};
    eq(h['x-wahss-client'], 'chat', 'accepted: writes as chat, the client\'s X-Wahss-Client is not passed on');
    eq([h.authorization, h.cookie, h['cf-access-jwt-assertion'], h['cf-access-authenticated-user-email'], h['x-wahss-defer']],
      [undefined, undefined, undefined, undefined, undefined], 'accepted: none of the client\'s headers reach the server');
  }
  {
    // A client that calls itself claude-code is still chat.
    const before = stubCalls.length;
    await withHeaders(ok, initBody('claude-code'));
    await withHeaders(ok, callBody('wahssboard_list_projects'));
    eq(stubCalls.slice(before).map(a => a.headers['x-wahss-client']), ['chat'], 'accepted: claude-code in the handshake still gives chat');
  }
  {
    // The 2026 protocol: claude.ai tries server/discover first, and the header Mcp-Method must
    // reach the SDK, which answers 400 without it.
    const s = await post(P, '/', { ...MCP_HEADERS, host: HOST, ...ok, 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'server/discover' },
      JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'server/discover', params: { _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
        'io.modelcontextprotocol/clientInfo': { name: 'claude-code', version: '1.0.0' },
      } } }));
    eq([s.status, jsonrpc(s)?.error ?? null], [200, null], 'accepted: server/discover from a 2026 client with Mcp-Method → 200');
  }
  {
    // The server sends its instructions: server/discover has them and the Skills extension,
    // and skills/list gives the skill board, behind the same check as the tools.
    const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {},
      'io.modelcontextprotocol/clientInfo': { name: 'claude-ai', version: '1.0.0' } };
    // Mcp-Name has the uri for resources/read: the 2026 protocol requires header and body to
    // match.
    const invoke = (h: Record<string, string>, method: string, params: { uri?: string } = {}, port = P) => post(port, '/', { ...MCP_HEADERS, host: HOST, ...h, 'mcp-protocol-version': '2026-07-28', 'mcp-method': method, ...(params.uri ? { 'mcp-name': params.uri } : {}) },
      JSON.stringify({ jsonrpc: '2.0', id: 11, method: method, params: { ...params, _meta: meta } }));
    const d = jsonrpc(await invoke(ok, 'server/discover'))?.result;
    eq([typeof d?.instructions, d?.instructions?.includes('prependBody')], ['string', true], 'accepted: server/discover has the instructions');
    eq(d?.capabilities?.extensions?.['io.modelcontextprotocol/skills'] !== undefined, true, 'accepted: server/discover declares the Skills extension');
    const l = jsonrpc(await invoke(ok, 'skills/list'))?.result;
    eq((l?.skills || []).map((k: { uri: string }) => k.uri), ['skill://board/SKILL.md'], 'accepted: skills/list gives the skill board');
    const r = jsonrpc(await invoke(ok, 'resources/read', { uri: 'skill://board/SKILL.md' }))?.result;
    eq(r?.contents?.[0]?.text, readFileSync(resolve(__dirname, '..', 'skills/board/SKILL.md'), 'utf8'), 'accepted: SKILL.md is served unchanged');
    const before = stubCalls.length;
    const n = await invoke({ 'cf-access-jwt-assertion': await token({}, { key: foreign.privateKey }) }, 'skills/list');
    eq([n.status, stubCalls.length - before], [403, 0], 'refused: skills/list with a made-up token → 403');
    // Texts of one's own in ~/.wahss reach claude.ai too.
    const HOME = join(tmp, 'own-home');
    mkdirSync(join(HOME, '.wahss', 'skills', 'own'), { recursive: true });
    writeFileSync(join(HOME, '.wahss', 'skills', 'own', 'SKILL.md'), '---\nname: own\ndescription: My own.\n---\nText.\n');
    writeFileSync(join(HOME, '.wahss', 'instructions.md'), 'Do it like this.\n');
    const own = await startRemote(config, { HOME });
    const found = jsonrpc(await invoke(ok, 'server/discover', {}, own.port))?.result?.instructions;
    const list = jsonrpc(await invoke(ok, 'skills/list', {}, own.port))?.result?.skills?.map((k: { uri: string }) => k.uri);
    eq([found, list], ['Do it like this.', ['skill://own/SKILL.md']], 'remote: own texts replace the shipped ones');
  }
  {
    // A tool call in the 2026 protocol from a client that calls itself claude-code in the
    // envelope: still writes as chat.
    const before = stubCalls.length;
    const s = await post(P, '/', { ...MCP_HEADERS, host: HOST, ...ok, 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'wahssboard_list_projects' },
      JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'wahssboard_list_projects', arguments: {}, _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
        'io.modelcontextprotocol/clientInfo': { name: 'claude-code', version: '1.0.0' },
      } } }));
    eq([s.status, jsonrpc(s)?.result?.structuredContent?.projects?.[0]?.name ?? null], [200, 'Sandbox'], 'accepted: tools/call from a 2026 client → 200 with the answer');
    eq(stubCalls.slice(before).map(a => a.headers['x-wahss-client']), ['chat'], 'accepted: claude-code in the 2026 envelope still gives chat');
  }
  eq((await withHeaders({ ...ok, host: `${HOST.toUpperCase()}:443` })).status, 200, 'accepted: Host in capitals and with a port');
  eq((await withHeaders({ ...ok, origin: ORIGIN_OK })).status, 200, 'accepted: an allowed Origin');
  eq((await withHeaders({ 'cf-access-jwt-assertion': await token({ email: undefined, common_name: TOKEN_ID }) })).status, 200, 'accepted: an allowed service token');
  eq((await withHeaders({ 'cf-access-jwt-assertion': await token({ email: EMAIL.toUpperCase() }) })).status, 200, 'accepted: the email is compared without regard to case');
  eq((await post(P, '/mcp', { ...ok, host: HOST, 'content-type': 'text/plain', accept: MCP_HEADERS.accept }, initBody())).status, 415, 'accepted, but text/plain → 415');
  eq((await post(P, '/mcp', { ...ok, host: HOST, accept: MCP_HEADERS.accept }, '', 'GET')).status, 405, 'accepted, but GET → 405');
  {
    // A client that disconnects aborts the SDK's stream. Without the signal in the adapter's
    // Request every abandoned subscriptions/listen stream would stay, and at the SDK's limit
    // of 1024 all new ones are refused until the process is restarted.
    const listen = (id: number) => new Promise<string>(done => {
      const r = httpRequest({ host: '127.0.0.1', port: P, path: '/', method: 'POST', headers: {
        ...MCP_HEADERS, host: HOST, ...ok, 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'subscriptions/listen',
      } }, s => {
        let d = '';
        s.setEncoding('utf8');
        s.on('data', c => { d += c; if (d.includes('\n\n')) { r.destroy(); done(d); } });
        s.on('end', () => done(d));
      });
      r.on('error', () => done(''));
      r.end(JSON.stringify({ jsonrpc: '2.0', id, method: 'subscriptions/listen', params: { notifications: { toolsListChanged: true }, _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
      } } }));
    });
    let last = '';
    for (let i = 0; i < 1030; i++) last = await listen(1000 + i);
    eq([/limit/i.test(last), /-32603/.test(last), last.length > 0], [false, false, true], 'disconnect: 1030 abandoned listen streams do not reach the SDK\'s limit');
    eq(remote.proc.exitCode, null, 'disconnect: the process is alive after the aborted streams');
  }
  eq(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z wahssboard-mcp-http: /m.test(remote.stderr()), true, 'the log lines start with an ISO time');
  eq(remote.stderr().includes(ok['cf-access-jwt-assertion'].slice(-20)), false, 'the log never has the token');

  // Writes on: the write tools are registered.
  {
    const r2 = await startRemote({ ...config, writes: true });
    const s = await post(r2.port, '/mcp', { ...MCP_HEADERS, host: HOST, ...ok }, listBody);
    eq((jsonrpc(s)?.result?.tools || []).length, 12, 'writes on: all twelve tools');
  }

  // JWKS cannot be reached: 503, and nothing reaches the server.
  {
    const dead = await freePort();
    const r3 = await startRemote({ ...config, access: { issuer: `http://127.0.0.1:${dead}`, audience: [AUD] } });
    const before = stubCalls.length;
    const s = await post(r3.port, '/mcp', { ...MCP_HEADERS, host: HOST, 'cf-access-jwt-assertion': await token({}, { iss: `http://127.0.0.1:${dead}` }) }, initBody());
    eq([s.status, stubCalls.length - before], [503, 0], 'JWKS not reachable → 503 without a call to the server');
  }

  // An invalid config: the process refuses to start.
  {
    const path = join(tmp, 'broken.json');
    writeFileSync(path, JSON.stringify({ ...config, port: 5999, writes: 'yes' }));
    const p = spawn('node', [BIN], { env: { ...process.env, WAHSS_REMOTE_CONFIG: path }, stdio: 'ignore' });
    children.push(p);
    const code = await new Promise(r => p.on('exit', r));
    eq(code, 1, 'invalid config → exit 1');
  }

  // ── Part D: writes to a real server ──
  {
    const projDir = join(tmp, 'Remote');
    mkdirSync(projDir, { recursive: true });
    const planPath = join(projDir, 'PLAN.md');
    writeFileSync(planPath, ['# Remote – Plan', '', '## Backlog', '', '### Existing card', '- **Id:** k-existing', '- **Type:** task', '',
      '## Doing', '', '## Review', '', '## Done', '', '## Waiting', ''].join('\n') + '\n', 'utf8');
    const serverState = join(tmp, 'server-state');
    const serverConfig = join(tmp, 'server-config.json');
    writeFileSync(serverConfig, JSON.stringify({ projects: [{ name: 'Remote', path: planPath }] }));
    const sPort = await freePort();
    const server = spawn('node', [SERVER], {
      env: { ...process.env, PORT: String(sPort), WAHSS_CONFIG: serverConfig, WAHSS_STATE_DIR: serverState, XPC_SERVICE_NAME: '' },
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    children.push(server);
    const sUrl = `http://127.0.0.1:${sPort}`;
    const end = Date.now() + 120_000;
    let up = false;
    while (!up && Date.now() < end) { try { up = (await fetch(`${sUrl}/api/projects`)).ok; } catch { await sleep(100); } }
    eq(up, true, 'write: the board\'s server started on the temporary project');

    const rw = await startRemote({ ...config, wahssboardUrl: sUrl, writes: true });
    const access = () => {
      const f = join(rw.stateDir, 'remote-access.jsonl');
      return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
    };
    eq([existsSync(join(rw.stateDir, 'remote-access.jsonl')), access().length], [true, 0], 'access log: created at the start, empty before the first call');
    const invoke = async (name: string, args: object, extra: Record<string, string> = ok, client = 'claude-code') =>
      jsonrpc(await post(rw.port, '/', { ...MCP_HEADERS, host: HOST, ...extra, 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': name },
        JSON.stringify({ jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: name, arguments: args, _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': { name: client, version: '1.0.0' },
        } } })))?.result;

    // A 2026 client that calls itself claude-code creates a card.
    const created = await invoke('wahssboard_create_card', { project: 'Remote', title: 'From the remote path', body: 'SECRET-BODY-123', type: 'task' });
    const id = created?.structuredContent?.card?.id;
    eq(created?.structuredContent?.outcome, 'written', 'write: create_card through the remote server writes');
    eq(typeof id === 'string' && readFileSync(planPath, 'utf8').includes(`- **Id:** ${id}`), true, 'write: the card is in PLAN.md, written by the board\'s server');
    const history = () => {
      const f = join(serverState, 'card-history.jsonl');
      return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
    };
    eq(history().filter(h => h.cardId === id).map(h => [h.action, h.writer]), [['create', 'chat']], 'write: the card history says chat although the client calls itself claude-code');

    const moved = await invoke('wahssboard_move_card', { project: 'Remote', id, column: 'doing' });
    eq(moved?.structuredContent?.outcome, 'written', 'write: move_card through the remote server writes');
    eq(history().filter(h => h.cardId === id).map(h => h.writer), ['chat', 'chat'], 'write: the move as chat too');

    // The access log: one line per tool call, with the identity from the token.
    const lines = access();
    eq(lines.map(r => [r.tool, r.project, r.card, r.outcome, r.identity, r.kind]), [
      ['wahssboard_create_card', 'Remote', id, 'written', EMAIL, 'email'],
      ['wahssboard_move_card', 'Remote', id, 'written', EMAIL, 'email'],
    ], 'access log: tool, project, card, outcome and identity per call');
    eq(lines.every(r => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(r.time) && typeof r.ms === 'number'), true, 'access log: time and ms on every line');
    const logText = readFileSync(join(rw.stateDir, 'remote-access.jsonl'), 'utf8');
    eq([logText.includes('SECRET-BODY-123'), logText.includes(ok['cf-access-jwt-assertion'].slice(-20))], [false, false], 'access log: neither body nor token');

    // A service token and a read: the identity and the outcome follow the call.
    await invoke('wahssboard_list_projects', {}, { 'cf-access-jwt-assertion': await token({ email: undefined, common_name: TOKEN_ID }) });
    const last = access().at(-1);
    eq([last?.tool, last?.outcome, last?.identity, last?.kind, last?.project, last?.card], ['wahssboard_list_projects', 'ok', TOKEN_ID, 'service-token', null, null], 'access log: a read with a service token');

    // An error from the tool is logged as an error, not ok.
    await invoke('wahssboard_show_card', { project: 'Remote', id: 'no-such' });
    eq([access().at(-1)?.outcome, access().at(-1)?.card], ['not-read', 'no-such'], 'access log: a failed call is logged with its outcome and the given card');

    // Calls that the SDK rejects before the tool's handler, a missing title and an unknown
    // tool, are logged too, as rejected.
    {
      const before = access().length;
      await invoke('wahssboard_create_card', { project: 'Remote', type: 'task' });
      await invoke('wahssboard_exists_not', { project: 'Remote', id: 'k-x' });
      eq(access().slice(before).map(r => [r.tool, r.project, r.card, r.outcome, r.identity, r.kind]), [
        ['wahssboard_create_card', 'Remote', null, 'rejected', EMAIL, 'email'],
        ['wahssboard_exists_not', 'Remote', 'k-x', 'rejected', EMAIL, 'email'],
      ], 'access log: a call rejected by the schema and an unknown tool get a line (rejected)');
      eq(readFileSync(planPath, 'utf8').includes('### undefined'), false, 'access log: the rejected call wrote nothing');
    }
    // An accepted tool call in the 2025 protocol gives exactly one line, not two.
    {
      const before = access().length;
      await post(rw.port, '/mcp', { ...MCP_HEADERS, host: HOST, ...ok }, callBody('wahssboard_list_projects'));
      eq(access().slice(before).map(r => [r.tool, r.outcome, r.identity]), [['wahssboard_list_projects', 'ok', EMAIL]], 'access log: a 2025 call gives one line with the identity');
    }

    // Refused calls never reach the tool and so give no line.
    const before = access().length;
    await invoke('wahssboard_list_projects', {}, { 'cf-access-jwt-assertion': await token({}, { key: foreign.privateKey }) });
    eq(access().length, before, 'access log: a refused call gives no line');
  }

  // A process that cannot keep the access log does not start.
  {
    const port = await freePort();
    const path = join(tmp, `without-log-${port}.json`);
    writeFileSync(path, JSON.stringify({ ...config, port }));
    const blocked = join(tmp, 'a-file');
    writeFileSync(blocked, 'not a folder');
    const p = spawn('node', [BIN], { env: { ...process.env, WAHSS_REMOTE_CONFIG: path, WAHSS_STATE_DIR: blocked }, stdio: ['ignore', 'ignore', 'pipe'] });
    children.push(p);
    let error = '';
    p.stderr!.on('data', d => { error += d; });
    // Wait against a time limit: a process that starts anyway should fail the test, not hang
    // the suite. The limit is wide, since node is slow to start and exit on a loaded computer.
    const code = await Promise.race([new Promise(r => p.on('exit', r)), sleep(120_000).then(() => 'started anyway')]);
    eq([code, /access log .* cannot be opened/.test(error)], [1, true], 'access log: if it cannot be opened the process does not start');
  }

  // The log file cannot be opened (a folder in its place): no start.
  {
    const port = await freePort();
    const path = join(tmp, `log-folder-${port}.json`);
    writeFileSync(path, JSON.stringify({ ...config, port }));
    const stateDir = join(tmp, `log-folder-${port}`);
    mkdirSync(join(stateDir, 'remote-access.jsonl'), { recursive: true });
    const p = spawn('node', [BIN], { env: { ...process.env, WAHSS_REMOTE_CONFIG: path, WAHSS_STATE_DIR: stateDir }, stdio: 'ignore' });
    children.push(p);
    const code = await Promise.race([new Promise(r => p.on('exit', r)), sleep(120_000).then(() => 'started anyway')]);
    eq(code, 1, 'access log: the log file cannot be opened → exit 1');
  }

  // The shutdown waits for a call in progress.
  {
    let arrived: () => void = () => {};
    const arrival = new Promise<void>(r => { arrived = r; });
    const slow = createServer((req, res) => {
      arrived();
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ projects: [{ name: 'Slow', exists: true, counts: {} }], allowedHtmlTags: [] }));
      }, 1500);
    });
    servers.push(slow);
    const lUrl = `http://127.0.0.1:${await listen(slow)}`;
    const r4 = await startRemote({ ...config, wahssboardUrl: lUrl });
    const answer = post(r4.port, '/mcp', { ...MCP_HEADERS, host: HOST, ...ok }, callBody('wahssboard_list_projects'));
    await arrival; // the call has reached the server: SIGTERM now, not after a guessed pause
    const expiry = new Promise(r => r4.proc.on('exit', r));
    r4.proc.kill('SIGTERM');
    const s = await answer;
    eq([s.status, jsonrpc(s)?.result?.structuredContent?.projects?.[0]?.name ?? null], [200, 'Slow'], 'shutdown: the call in progress gets its answer');
    eq(await expiry, 0, 'shutdown: the process then exits with 0');
    const f = join(r4.stateDir, 'remote-access.jsonl');
    eq(readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).map((r: any) => [r.tool, r.outcome, r.identity]),
      [['wahssboard_list_projects', 'ok', EMAIL]], 'shutdown: the call is in the access log as ok');
  }

  // The limit: a call that does not finish is logged as interrupted before the exit.
  {
    let arrived: () => void = () => {};
    const arrival = new Promise<void>(r => { arrived = r; });
    const hangs = createServer(() => { arrived(); });
    servers.push(hangs);
    const hUrl = `http://127.0.0.1:${await listen(hangs)}`;
    const r6 = await startRemote({ ...config, wahssboardUrl: hUrl }, { WAHSS_REMOTE_STOP_MS: '800' });
    post(r6.port, '/mcp', { ...MCP_HEADERS, host: HOST, ...ok }, callBody('wahssboard_list_projects')).catch(() => null);
    await arrival;
    const expiry = new Promise(r => r6.proc.on('exit', r));
    const t0 = Date.now();
    r6.proc.kill('SIGTERM');
    const code = await Promise.race([expiry, sleep(60_000).then(() => 'hung')]);
    eq([code, Date.now() - t0 < 9_000], [0, true], 'the limit: the process exits with 0 when it is reached');
    const f = join(r6.stateDir, 'remote-access.jsonl');
    eq(readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).map((r: any) => [r.tool, r.outcome, r.identity, r.kind]),
      [['wahssboard_list_projects', 'interrupted', EMAIL, 'email']], 'the limit: the call in progress is logged as interrupted');
  }

  // A client that disconnects in the middle of a call: the tool logs its own line when it is
  // done, and there is no false "rejected" line for the aborted answer.
  {
    let arrived: () => void = () => {};
    const arrival = new Promise<void>(r => { arrived = r; });
    const slowly = createServer((req, res) => {
      arrived();
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ projects: [], allowedHtmlTags: [] }));
      }, 800);
    });
    servers.push(slowly);
    const sUrl2 = `http://127.0.0.1:${await listen(slowly)}`;
    const r7 = await startRemote({ ...config, wahssboardUrl: sUrl2 });
    const f = join(r7.stateDir, 'remote-access.jsonl');
    const lines = () => readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
    const client = httpRequest({ host: '127.0.0.1', port: r7.port, path: '/mcp', method: 'POST', headers: { ...MCP_HEADERS, host: HOST, ...ok } });
    client.on('error', () => {});
    client.end(callBody('wahssboard_list_projects'));
    await arrival;
    client.destroy();
    const end = Date.now() + 120_000;
    while (lines().length === 0 && Date.now() < end) await sleep(50);
    await sleep(300); // time for a second line, if there is one
    eq(lines().map(r => [r.tool, r.outcome]), [['wahssboard_list_projects', 'ok']], 'disconnect: one line from the tool, no false rejected');
  }
  eq(jwksCalls > 0, true, 'CONTROL JWKS was fetched: the token was really checked');
} catch (e) {
  failed++;
  console.log(`FAIL  unexpected error: ${(e as Error).stack}`);
} finally {
  for (const p of children) p.kill();
  for (const s of servers) s.close();
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nmcp-remote-test: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
