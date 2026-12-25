// The check inside the remote MCP server, made on every call. Cloudflare Access is the first
// lock. This is the second, and it must hold also when that one is set up wrong: an Access
// app that is missing, one more way into the tunnel, or a client that sends
// Cf-Access-Jwt-Assertion itself, which Cloudflare does not remove.
//
//   421  the host is not one of ours
//   403  a foreign origin, a missing or invalid assertion, or somebody else
//   503  the keys of the team cannot be fetched: no way to tell, so the answer is no
// Never 401: claude.ai then starts the login again, and a wrong setup becomes a loop.
//
// Who it is comes only from the verified assertion, never from the header
// Cf-Access-Authenticated-User-Email, which anybody who reaches this process can set.

import { createRemoteJWKSet, jwtVerify, errors } from 'jose';
import type { JWTPayload } from 'jose';
import { hostNameOf } from '../../server/host-guard.ts';
import type { RemoteConfig } from './remote-config.ts';

export const ASSERTION_HEADER = 'cf-access-jwt-assertion';
const CLOCK_TOLERANCE_S = 30;

export type AuthHeaders = { host?: string; origin?: string; assertion?: string; };
export type AuthOk = { ok: true; identity: string; kind: 'email' | 'service-token'; };
export type AuthDenied = { ok: false; status: 403 | 421 | 503; reason: string; };

// The keys could not be fetched, which is not the same as a bad assertion. An error that does
// not come from jose is a network error.
function jwksUnavailable(e: unknown): boolean {
  if (!(e instanceof errors.JOSEError)) return true;
  return e instanceof errors.JWKSTimeout || e instanceof errors.JWKSInvalid || e.code === 'ERR_JOSE_GENERIC';
}

export function identityOf(payload: JWTPayload, allow: RemoteConfig['allow']): AuthOk | null {
  const email = payload.email;
  if (typeof email === 'string' && email !== '') {
    return allow.emails.includes(email.toLowerCase()) ? { ok: true, identity: email.toLowerCase(), kind: 'email' } : null;
  }
  const cn = payload.common_name;
  if (typeof cn === 'string' && cn !== '') {
    return allow.serviceTokens.includes(cn) ? { ok: true, identity: cn, kind: 'service-token' } : null;
  }
  return null;
}

export function createRemoteAuth(config: RemoteConfig, { fetchTimeoutMs = 5_000 }: { fetchTimeoutMs?: number; } = {}) {
  const { issuer, audience } = config.access;
  const jwks = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`), { timeoutDuration: fetchTimeoutMs });
  const hostnames = new Set(config.hostnames);
  const origins = new Set(config.allowedOrigins);
  const allow = {
    emails: config.allow.emails.map(e => e.toLowerCase()),
    serviceTokens: config.allow.serviceTokens,
  };

  return async function check(h: AuthHeaders): Promise<AuthOk | AuthDenied> {
    const name = hostNameOf(h.host);
    if (name === null || !hostnames.has(name)) return { ok: false, status: 421, reason: 'host' };
    if (h.origin !== undefined && !origins.has(h.origin)) return { ok: false, status: 403, reason: 'origin' };
    if (typeof h.assertion !== 'string' || h.assertion === '') return { ok: false, status: 403, reason: 'no-assertion' };
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(h.assertion, jwks, {
        algorithms: ['RS256'],
        issuer,
        audience,
        clockTolerance: CLOCK_TOLERANCE_S,
        requiredClaims: ['exp'],
      }));
    } catch (e) {
      if (jwksUnavailable(e)) return { ok: false, status: 503, reason: 'jwks' };
      return { ok: false, status: 403, reason: `assertion:${(e as { code?: string }).code ?? 'invalid'}` };
    }
    return identityOf(payload, allow) ?? { ok: false, status: 403, reason: 'identity' };
  };
}
