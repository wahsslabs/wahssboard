// The MCP servers' calls to the Wahssboard server: time limits, retries, and what a failure
// means.
//
// Never write to stdout: an MCP server speaks JSON-RPC there, and one foreign line breaks it.
//
// The time limit is per tool call and never for the module: the process lives as long as the
// host, and the second call would inherit the time the first one used. The limit is there
// since the host has one too: if the host gives up while a change is on its way, the model
// thinks that the change failed. The parts are fractions of the whole, so that
// WAHSS_MCP_BUDGET_MS scales all of them in tests.

import { DEFAULT_BASE_URL, neverSent } from './client-rules.ts';

export const DEFAULT_BUDGET_MS = 45_000;
const GET_ATTEMPTS = 3;

// For tests. Anything but digits gives the default.
export function budgetFromEnv(env: Record<string, string | undefined>) {
  const v = env.WAHSS_MCP_BUDGET_MS ?? '';
  return /^\d+$/.test(v) ? Number(v) : DEFAULT_BUDGET_MS;
}

// WAHSS_URL. The extension for Claude Desktop puts the setting Port after the colon, and the app
// saves an empty text when the field is cleared. As it stands that would be port 80.
export function addressFromEnv(env: Record<string, string | undefined>): string {
  const url = env.WAHSS_URL || DEFAULT_BASE_URL;
  return /^http:\/\/127\.0\.0\.1:\s*$/.test(url) ? DEFAULT_BASE_URL : url;
}

function isAddress(url: string): boolean {
  try {
    const u = new URL(url);
    return u.port !== '0' && !u.username && !u.password;
  } catch { return false; }
}

const PORT_ADVICE = 'In the extension for Claude Desktop, check the setting Port. Other clients have the address in WAHSS_URL. '
  + `It is normally ${DEFAULT_BASE_URL}`;
const invalidAddress = (url: string) => `the address ${url} cannot be used. ${PORT_ADVICE}`;
const otherProgram = (url: string) => `another program than Wahssboard answered at ${url}. ${PORT_ADVICE}`;

/** The answer has another content than Wahssboard would give. */
export const notWahssboard = (baseUrl: string): GetFailure => ({ ok: false, status: null, failure: 'wrong-address', detail: otherProgram(baseUrl) });

// Errors from fetch that say what is wrong with the address. Wahssboard never redirects, and a
// redirect that was followed would take the text of the card to another address.
function addressProblem(e: any, baseUrl: string): string | null {
  if (e.cause?.message === 'unexpected redirect') return otherProgram(baseUrl);
  // Ports that fetch refuses, such as 6000.
  return e.cause?.message === 'bad port' ? invalidAddress(baseUrl) : null;
}

export interface Call {
  baseUrl: string;
  clientHeader: string;
  /** X-Wahss-Agent, who signs a comment. */
  agent?: string;
  deadline: number;
  getTimeoutMs: number;
  postTimeoutMs: number;
}
export function newCall({ baseUrl, clientHeader, agent, budgetMs }: { baseUrl: string; clientHeader: string; agent?: string; budgetMs: number; }): Call {
  return {
    baseUrl,
    clientHeader,
    agent,
    deadline: Date.now() + budgetMs,
    getTimeoutMs: Math.floor(budgetMs / 9),
    postTimeoutMs: Math.floor(budgetMs / 3),
  };
}

function headersFor(call: Call, extra: Record<string, string> = {}): Record<string, string> {
  return { ...(call.clientHeader ? { 'X-Wahss-Client': call.clientHeader } : {}), ...(call.agent ? { 'X-Wahss-Agent': call.agent } : {}), ...extra };
}

const NOT_JSON = Symbol('not JSON');
// Every answer from Wahssboard is JSON, except the archive. null: the body did not arrive.
async function readBody(res: Response): Promise<any> {
  try { return await res.json(); } catch (e) { return e instanceof SyntaxError ? NOT_JSON : null; }
}
async function readJson(res: Response): Promise<any> {
  const data = await readBody(res);
  return data === NOT_JSON ? null : data;
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** The server answered, and not with 5xx. */
export type GetAnswer<T = any> = { ok: boolean; status: number; data: T; };
export type GetFailure = { ok: false; status: null; failure: string; detail: string; };
// A read changes nothing, so it is tried again. `reserveMs` is kept for the write that
// follows: the lookups before it must not use up its time.
export async function getJson(call: Call, path: string, { reserveMs = 0 }: { reserveMs?: number; } = {}): Promise<GetAnswer | GetFailure> {
  return getWith(call, path, readBody, reserveMs);
}

// For the archive, which is Markdown. getJson would give null, which reads as an empty archive.
export async function getText(call: Call, path: string, { reserveMs = 0 }: { reserveMs?: number; } = {}): Promise<GetAnswer<string> | GetFailure> {
  return getWith(call, path, readText, reserveMs);
}

async function readText(res: Response): Promise<any> {
  if (/html/.test(res.headers.get('content-type') ?? '')) return NOT_JSON;
  // An error is JSON here too, and says why.
  if (!res.ok) return readJson(res);
  try { return await res.text(); } catch { return ''; }
}

async function getWith<T>(call: Call, path: string, read: (res: Response) => Promise<T>, reserveMs: number): Promise<GetAnswer<T> | GetFailure> {
  if (!isAddress(call.baseUrl)) return { ok: false, status: null, failure: 'wrong-address', detail: invalidAddress(call.baseUrl) };
  let failure = 'timeout';
  let detail = 'the time ran out before the read';
  for (let attempt = 0; attempt < GET_ATTEMPTS; attempt++) {
    const left = call.deadline - Date.now() - reserveMs;
    const timeout = Math.min(call.getTimeoutMs, left);
    if (timeout <= 0) break;
    let res;
    try {
      res = await fetch(`${call.baseUrl}${path}`, {
        headers: headersFor(call),
        redirect: 'error',
        signal: AbortSignal.timeout(timeout),
      });
    } catch (e) {
      const problem = addressProblem(e, call.baseUrl);
      if (problem) return { ok: false, status: null, failure: 'wrong-address', detail: problem };
      failure = neverSent(e) ? 'unreachable' : e.name === 'TimeoutError' ? 'timeout' : 'connection-lost';
      detail = errorDetail(e, timeout);
      await sleep(Math.min(200 * (attempt + 1), Math.max(0, call.deadline - Date.now() - reserveMs)));
      continue;
    }
    if (res.status >= 500) {
      const data = await readJson(res);
      failure = 'server-error';
      detail = data?.error || `${res.status}`;
      await sleep(Math.min(200 * (attempt + 1), Math.max(0, call.deadline - Date.now() - reserveMs)));
      continue;
    }
    const data = await read(res);
    if (data === NOT_JSON) return notWahssboard(call.baseUrl);
    return { ok: res.ok, status: res.status, data };
  }
  return { ok: false, status: null, failure, detail };
}

// AbortSignal.timeout throws an error whose `code` is the number 23, so it is checked first.
function errorDetail(e: any, timeoutMs: number): string {
  if (e.name === 'TimeoutError') return `no answer in ${timeoutMs} ms`;
  return e.cause?.code || e.code || e.name || e.message;
}

// Anything but a number is passed on as it is.
export function isoTime(v: any): any {
  return typeof v === 'number' && Number.isFinite(v) ? new Date(v).toISOString() : v ?? null;
}

// One write, sent exactly once: a call that reached the server and is sent again would create
// a second card, or add the same text twice. X-Wahss-Defer lets the server queue the write
// during a commit instead of refusing it. What the answers mean:
//
//   202                   queued: not written yet, and it can still fail. Checked before 2xx
//   other 2xx             written
//   423 with `pause`      not-written / paused: the queue is full, or the server has none
//   other 423             not-written / locked
//   409                   not-written / conflict: the key of a comment, an item or a text no
//                         longer fits. The same call fails again until the card is read again
//   other 4xx             not-written / rejected
//   a redirect, or 4xx    not-written / wrong-address: another program answered
//   without JSON
//   2xx without JSON      unknown / wrong-address: the reads before it were answered by Wahssboard
//   never arrived         not-written / unreachable
//   no time left to send  not-written / timeout
//   no answer in time     unknown / timeout
//   broken after sending  unknown / connection-lost
//   5xx                   unknown / server-error
//
// unknown: the server may have written. If it were called not-written, the model would send
// the change again and make a duplicate.
export type PostQueued = { outcome: 'queued'; status: 202; queueId: any; expiresAt: any; notices: any[]; };

export type PostWritten = { outcome: 'written'; status: number; data: any; };

export interface PostNotWritten {
  outcome: 'not-written' | 'unknown';
  reason: string;
  status?: number;
  detail: any;
  expiresAt?: any;
  queueFull?: boolean;
  lockedBy?: any;
}
export async function postApply(call: Call, project: string, ops: object[]): Promise<PostQueued | PostWritten | PostNotWritten> {
  const timeout = Math.min(call.postTimeoutMs, call.deadline - Date.now());
  if (timeout <= 0) {
    return { outcome: 'not-written', reason: 'timeout', detail: 'the time ran out before the change was sent' };
  }
  let res;
  try {
    res = await fetch(`${call.baseUrl}/api/apply/${encodeURIComponent(project)}`, {
      method: 'POST',
      headers: headersFor(call, { 'Content-Type': 'application/json', 'X-Wahss-Defer': '1' }),
      body: JSON.stringify({ ops }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeout),
    });
  } catch (e) {
    const problem = addressProblem(e, call.baseUrl);
    if (problem) return { outcome: 'not-written', reason: 'wrong-address', detail: problem };
    const detail = errorDetail(e, timeout);
    if (neverSent(e)) return { outcome: 'not-written', reason: 'unreachable', detail };
    if (e.name === 'TimeoutError') return { outcome: 'unknown', reason: 'timeout', detail };
    return { outcome: 'unknown', reason: 'connection-lost', detail };
  }
  const body = await readBody(res);
  if (body === NOT_JSON && res.status < 500) {
    return { outcome: res.ok ? 'unknown' : 'not-written', reason: 'wrong-address', status: res.status, detail: otherProgram(call.baseUrl) };
  }
  const data = body === NOT_JSON ? null : body;
  if (res.status === 202) {
    return {
      outcome: 'queued', status: 202, queueId: data?.queueId ?? null,
      expiresAt: isoTime(data?.pause?.expiresAt), notices: Array.isArray(data?.notices) ? data.notices : [],
    };
  }
  if (res.ok) return { outcome: 'written', status: res.status, data };
  if (res.status >= 500) {
    return { outcome: 'unknown', reason: 'server-error', status: res.status, detail: data?.error || `${res.status}` };
  }
  if (res.status === 423 && data?.pause) {
    return {
      outcome: 'not-written', reason: 'paused', status: 423,
      detail: data.error, expiresAt: isoTime(data.pause.expiresAt), queueFull: data.queueFull === true,
    };
  }
  if (res.status === 423) {
    return {
      outcome: 'not-written', reason: 'locked', status: 423,
      detail: data?.error, lockedBy: data?.lock?.locker ?? null, expiresAt: isoTime(data?.lock?.expiresAt),
    };
  }
  // Two archives are there until somebody moves the cards. To read the card again does not help.
  if (res.status === 409 && data?.code !== 'two-archives') {
    return { outcome: 'not-written', reason: 'conflict', status: 409, detail: data?.error };
  }
  return { outcome: 'not-written', reason: 'rejected', status: res.status, detail: data?.error ?? `${res.status}` };
}
