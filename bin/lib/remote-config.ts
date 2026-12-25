// The settings of the remote MCP server (docs/claude-ai.md): WAHSS_REMOTE_CONFIG, or
// ~/.wahss/remote.json. They are checked at the start, and an error stops it: a misspelled
// key must not give a default that opens more than intended.

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import * as z from 'zod/v4';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

// http only for loopback, where the tests have keys of their own. The assertion is verified
// in the same way there. Nothing turns that off.
const issuerSchema = z.string().refine(v => {
  let u;
  try { u = new URL(v); } catch { return false; }
  if (u.pathname !== '/' || u.search || u.hash || u.username || u.password) return false;
  return u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname));
}, 'issuer must be https://<team>.cloudflareaccess.com without a path (http only for loopback)');

const hostnameSchema = z.string().regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/, 'a host name in lower case, without port or scheme');

const originSchema = z.string().refine(v => {
  try { return new URL(v).origin === v; } catch { return false; }
}, 'an origin is scheme://host[:port], without a slash at the end');

export const RemoteConfigSchema = z.strictObject({
  port: z.number().int().min(1024).max(65535),
  wahssboardUrl: z.string().refine(v => {
    try { const u = new URL(v); return u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname); } catch { return false; }
  }, 'wahssboardUrl must be http to loopback, for example http://127.0.0.1:5004'),
  hostnames: z.array(hostnameSchema).min(1),
  access: z.strictObject({
    issuer: issuerSchema,
    audience: z.array(z.string().min(1)).min(1),
  }),
  allow: z.strictObject({
    emails: z.array(z.string().min(3).includes('@')).default([]),
    serviceTokens: z.array(z.string().min(1)).default([]),
  }).refine(a => a.emails.length + a.serviceTokens.length > 0, 'allow must have at least one e-mail address or service token'),
  allowedOrigins: z.array(originSchema).default([]),
  writes: z.boolean().default(false),
});

export type RemoteConfig = z.infer<typeof RemoteConfigSchema>;

export function remoteConfigPath(env: Record<string, string | undefined>): string {
  return env.WAHSS_REMOTE_CONFIG ? resolve(env.WAHSS_REMOTE_CONFIG) : join(homedir(), '.wahss', 'remote.json');
}

// Throws with a message for the user.
export function loadRemoteConfig(path: string): RemoteConfig {
  let raw;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch (e) {
    throw new Error(`${path} could not be read: ${(e as Error).message}`);
  }
  const r = RemoteConfigSchema.safeParse(raw);
  if (!r.success) {
    throw new Error(`${path} is not valid: ${r.error.issues.map(i => `${i.path.join('.') || '(the whole file)'}: ${i.message}`).join('; ')}`);
  }
  // Access writes `iss` without a slash at the end.
  return { ...r.data, access: { ...r.data.access, issuer: r.data.access.issuer.replace(/\/$/, '') } };
}
