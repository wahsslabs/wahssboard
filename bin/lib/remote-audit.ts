// The access log of the remote MCP server: one line per tool call, with the time, the tool,
// the project, the card, the outcome and who called. No texts, no assertions, no headers.
//
// It has a file of its own, since the card history drops the lines of a card that is archived.
//
// The wrapper only sees calls that reach a tool. The SDK refuses an unknown tool or a wrong
// argument before that. So each call notes which tools were logged, and when the answer is
// sent logRefused writes the others as `rejected`.
//
// Who calls comes through AsyncLocalStorage, set in wahss-mcp-http.ts.

import { AsyncLocalStorage } from 'node:async_hooks';
import { appendFileSync, closeSync, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/server';
import type { AuthOk } from './remote-auth.ts';

/** UTC, to compare with Cloudflare's own log. */
const timeOf = (ms: number) => new Date(ms).toISOString();

export type RemoteCall = Pick<AuthOk, 'identity' | 'kind'> & { logged: string[]; };
export const callIdentity = new AsyncLocalStorage<RemoteCall>();

export function accessLogPath(env: NodeJS.ProcessEnv): string {
  return resolve(env.WAHSS_STATE_DIR || join(homedir(), '.wahss'), 'remote-access.jsonl');
}

/** Throws when the file cannot be opened. A process that cannot keep the log must not take calls. */
export function openAccessLog(path: string): (entry: object) => void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  closeSync(openSync(path, 'a', 0o600));
  return entry => appendFileSync(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
}

type ToolAnswer = { isError?: boolean; structuredContent?: Record<string, unknown>; } | undefined;

export function outcomeOf(answer: ToolAnswer): string {
  const outcome = answer?.structuredContent?.outcome;
  if (typeof outcome === 'string') return outcome;
  return answer?.isError ? 'error' : 'ok';
}

// Calls that have started but not ended. Without this, one that is cut off when the process
// stops would leave no line, though its change may have been written.
const running = new Set<(outcome: string) => void>();

/** Returns how many there were. */
export function logRunningAsInterrupted(): number {
  const left = [...running];
  for (const entry of left) entry('interrupted');
  return left.length;
}

/**
 * A call counts as logged as soon as it starts. Otherwise it would look refused when a client
 * hangs up in the middle. Must run before registerTools.
 */
export function withAccessLog(server: McpServer, write: (entry: object) => void, log: (msg: string) => void): McpServer {
  const register = server.registerTool.bind(server) as (...a: any[]) => unknown;
  (server as any).registerTool = (name: string, config: unknown, handler: (...a: any[]) => Promise<ToolAnswer>) =>
    register(name, config, async (...a: any[]) => {
      const args = (a.length > 1 && a[0] && typeof a[0] === 'object' ? a[0] : {}) as Record<string, unknown>;
      const who = callIdentity.getStore();
      const start = Date.now();
      who?.logged.push(name);
      const entry = (outcome: string, answer?: ToolAnswer) => {
        running.delete(entry);
        // The id in the call may be only the beginning of one, and a new card has none there.
        const answerCard = (answer?.structuredContent?.card as { id?: unknown } | undefined)?.id;
        const card = typeof answerCard === 'string' ? answerCard : typeof args.id === 'string' ? args.id : null;
        try {
          write({
            time: timeOf(start),
            tool: name,
            project: typeof args.project === 'string' ? args.project : null,
            card,
            outcome,
            identity: who?.identity ?? null,
            kind: who?.kind ?? null,
            ms: Date.now() - start,
          });
        } catch (e) {
          log(`the access log could not be written: ${(e as Error).message}`);
        }
      };
      running.add(entry);
      let answer: ToolAnswer;
      try {
        answer = await handler(...a);
      } catch (e) {
        entry('exception');
        throw e;
      }
      entry(outcomeOf(answer), answer);
      return answer;
    });
  return server;
}

type Rpc = { method?: unknown; params?: { name?: unknown; arguments?: Record<string, unknown>; }; };

/** Runs when the answer has been sent. A body that is not JSON has no tool call in it. */
export function logRefused(body: Uint8Array | null, call: RemoteCall, write: (entry: object) => void, log: (msg: string) => void, start: number): void {
  let rpc: unknown;
  try { rpc = body && body.length ? JSON.parse(Buffer.from(body).toString('utf8')) : null; } catch { return; }
  const left = [...call.logged];
  for (const m of (Array.isArray(rpc) ? rpc : [rpc]) as Rpc[]) {
    if (!m || m.method !== 'tools/call') continue;
    const tool = typeof m.params?.name === 'string' ? m.params.name : null;
    const i = tool === null ? -1 : left.indexOf(tool);
    if (i >= 0) { left.splice(i, 1); continue; }
    const args = m.params?.arguments && typeof m.params.arguments === 'object' ? m.params.arguments : {};
    try {
      write({
        time: timeOf(start),
        tool,
        project: typeof args.project === 'string' ? args.project : null,
        card: typeof args.id === 'string' ? args.id : null,
        outcome: 'rejected',
        identity: call.identity,
        kind: call.kind,
        ms: Date.now() - start,
      });
    } catch (e) {
      log(`the access log could not be written: ${(e as Error).message}`);
    }
  }
}
