#!/usr/bin/env node
// Checks from the outside that the remote access in docs/claude-ai.md is closed.
//
//   1. The tunnel. Its configuration has exactly one rule for each hostname, all of them to the
//      loopback port of the remote process, and last a rule that answers 404. A line that is not
//      recognised is an error: the patterns below are what is allowed, not what is forbidden.
//   2. The edge. Cloudflare Access refuses every call without a sign-in, on every hostname and
//      path, also with a forged proof in the header. A hostname that has been removed does not
//      answer at all.
//
// The checks that the process itself makes are in server/mcp-remote-test.ts: Access never lets an
// invalid proof through to it. Run this after every change in Cloudflare, and now and then.
//
//   node tools/remote-check.ts [--host NAME]… [--removed NAME]… [--ingress FILE]
//
// Without --host the hostnames come from the remote configuration (WAHSS_REMOTE_CONFIG, by
// default ~/.wahss/remote.json). --removed is a name that should be gone: not in DNS, or 530 or
// 404 from the tunnel. --ingress is the tunnel configuration, by default
// ~/.cloudflared/config.yml.
//
// "Refused at the edge" is 401 with the resource_metadata of Access in WWW-Authenticate (POST),
// or 302 to its sign-in page (GET from a browser). `realm=` is not enough: a device with Basic
// authentication answers with that too.

import { resolve4 } from 'node:dns/promises';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadRemoteConfig, remoteConfigPath } from '../bin/lib/remote-config.ts';

const { values } = parseArgs({
  options: {
    host: { type: 'string', multiple: true },
    removed: { type: 'string', multiple: true },
    ingress: { type: 'string' },
  },
  strict: true,
});

const remote = loadRemoteConfig(remoteConfigPath(process.env));
const hosts = values.host?.length ? values.host : remote.hostnames;
const removed = values.removed ?? [];
const PATHS = ['/', '/mcp', '/MCP', '/mcp/', '/api/projects'];
// Access publishes these, and they name the team as the sign-in server. The remote process does
// not have the paths, so an answer never comes from there.
const DISCOVERY = ['/.well-known/oauth-protected-resource', '/.well-known/cloudflare-access-protected-resource/mcp'];
// A proof of the right form, with a signature that nobody can accept.
const part = (value: object | string) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
const FORGED = [part({ alg: 'RS256', kid: 'x' }), part({ email: 'you@example.com' }), part('signature')].join('.');

let failed = 0;
const report = (ok: boolean, text: string) => { if (!ok) failed++; console.log(`${ok ? 'OK  ' : 'FAIL'} ${text}`); };

// ── The tunnel ──────────────────────────────────────────────────────────────
// Patterns for lines and not a YAML parser: the file is written by hand in exactly this form, and
// anything else, also when it is valid YAML, is something to look at.
{
  const file = values.ingress ?? join(homedir(), '.cloudflared', 'config.yml');
  let text: string | null = null;
  try { text = readFileSync(file, 'utf8'); } catch (e) { report(false, `tunnel: cannot read ${file}: ${(e as Error).message}`); }
  if (text !== null) {
    const service = `http://127.0.0.1:${remote.port}`;
    const lines = text.split('\n').map(l => l.replace(/\s+$/, '')).filter(l => l && !/^\s*#/.test(l));
    const names: string[] = [];
    let catchAll = 0;
    let unknown = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^tunnel: [0-9a-f-]+$/.test(line) || /^credentials-file: \S+\.json$/.test(line) || line === 'ingress:') continue;
      const h = /^ {2}- hostname: (\S+)$/.exec(line);
      if (h && lines[i + 1] === `    service: ${service}`) { names.push(h[1]); i++; continue; }
      if (line === '  - service: http_status:404' && i === lines.length - 1) { catchAll++; continue; }
      unknown++;
      report(false, `tunnel: unexpected line ${JSON.stringify(line)}`);
    }
    report(unknown === 0 && catchAll === 1 && JSON.stringify([...names].sort()) === JSON.stringify([...remote.hostnames].sort()),
      `tunnel: the hostnames in the remote configuration, and no others, go to ${service}, and the rest gets 404 (${file})`);
  }
}

// ── The edge ────────────────────────────────────────────────────────────────
async function call(url: string, init: RequestInit) {
  const r = await fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(15_000) });
  await r.arrayBuffer().catch(() => null);
  return r;
}

function refusedAtEdge(r: Response): boolean {
  if (r.status === 401) return /resource_metadata=/.test(r.headers.get('www-authenticate') || '');
  if (r.status === 302) return /cloudflareaccess\.com|\/cdn-cgi\/access\//.test(r.headers.get('location') || '');
  return false;
}

for (const host of hosts) {
  for (const p of PATHS) {
    const url = `https://${host}${p}`;
    try {
      const post = await call(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{}' });
      report(refusedAtEdge(post), `${host}${p} POST without signing in → ${post.status}`);
      const forged = await call(url, { method: 'POST', headers: { 'content-type': 'application/json', 'cf-access-jwt-assertion': FORGED, cookie: `CF_Authorization=${FORGED}` }, body: '{}' });
      report(refusedAtEdge(forged), `${host}${p} POST with a forged proof → ${forged.status}`);
      const get = await call(url, { method: 'GET', headers: { accept: 'text/html' } });
      report(refusedAtEdge(get), `${host}${p} GET from a browser → ${get.status}`);
    } catch (e) {
      report(false, `${url}: ${(e as Error).message}`);
    }
  }
}

for (const host of hosts) {
  for (const p of DISCOVERY) {
    try {
      const r = await fetch(`https://${host}${p}`, { signal: AbortSignal.timeout(15_000) });
      const d = await r.json().catch(() => null);
      const servers = Array.isArray(d?.authorization_servers) ? d.authorization_servers : [];
      report(r.status === 200 && servers.length > 0 && servers.every((s: string) => /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(s)),
        `${host}${p} names the sign-in server of Access → ${r.status} ${servers.join(', ')}`);
    } catch (e) {
      report(false, `${host}${p}: ${(e as Error).message}`);
    }
  }
}

for (const host of removed) {
  let addresses: string[] = [];
  try { addresses = await resolve4(host); } catch { /* not in DNS, as it should be */ }
  if (addresses.length === 0) { report(true, `${host} is not in DNS`); continue; }
  try {
    const r = await call(`https://${host}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    report(r.status === 404 || r.status === 530, `${host} answers ${r.status} (404 or 530 is right)`);
  } catch (e) {
    report(true, `${host} cannot be reached: ${(e as Error).message}`);
  }
}

console.log(failed ? `\nremote-check: ${failed} failed` : `\nremote-check: everything is refused at the edge (hostnames: ${[...hosts, ...removed].join(', ')})`);
process.exit(failed ? 1 : 0);
