// The tools of the MCP servers: their input, the operations they send, and their answers.
//
// Every write is one operation through POST /api/apply, which refuses unknown fields for
// every client. The calls for a single card do that only for the command line.
//
// Never write to stdout, where the protocol goes. `log` goes to stderr.

import * as z from 'zod/v4';
import {
  VALID_ASSIGNED, VALID_TYPES, VALID_SIZES, normalizeColumnId,
} from '../../server/board-rules.ts';
import { acceptedFieldValues } from '../../server/fields.ts';
import { relatedCards } from '../../server/board-hints.ts';
import { agentFromEnv, findProjectByName, matchCardRef } from './client-rules.ts';
import { newCall, getJson, getText, notWahssboard, postApply, isoTime } from './mcp-http.ts';
import { searchCards, queryWords } from './search.ts';
import type { SearchSource, SearchHit } from './search.ts';
import type { McpServer, ServerContext, CallToolResult } from '@modelcontextprotocol/server';
import type { Call, GetAnswer, GetFailure } from './mcp-http.ts';
import type { Card } from '../../server/parser.ts';
import { ID_KEY } from '../../server/parser.ts';

// Who will the history say wrote this? The name that the host gives itself decides.
// Everything but Claude Code is `chat`, also a host we do not know: without the header the
// change would look like the user's own, and with `cli` like Claude Code's.
export const CLAUDE_CODE_CLIENT_NAME = 'claude-code';
export function clientHeaderFor(clientName: string | undefined): 'cli' | 'chat' {
  if (clientName === CLAUDE_CODE_CLIENT_NAME) return 'cli';
  return 'chat';
}

// ── Input ───────────────────────────────────────────────────────────────────
//
// A test compares the fields with APPLY_OP_FIELDS in server/apply.ts. The HTML tags are not
// listed here: wahssboard_list_projects gives them.

const projectArg = z.string().min(1).describe('The name of the project, as wahssboard_list_projects shows it. Upper and lower case do not matter.');
const idArg = z.string().min(1).describe('The id of the card, from wahssboard_list_cards. To change a card, use the whole id, or its whole title in lower case with hyphens.');
const columnArg = z.string().min(1).describe('The column: its id or its name, for example backlog, doing or "Ready for deploy". Every "##" heading in PLAN.md is a column – wahssboard_list_cards shows the ones this board has.');
const positionArg = z.enum(['first', 'last']).describe('The top or the end of the column. Use position or index, not both.');
const indexArg = z.number().int().min(1).describe('The place in the column, where 1 is the top. Use position or index, not both.');
const sectionArg = z.string().min(1).describe('The title of a section heading. The card goes last under it.');
const bodyText = 'Inline HTML, only the tags in allowedHtmlTags from wahssboard_list_projects. Markdown is not interpreted. A line break becomes <br>.';
const itemsText = 'Lines "- [ ] step" last in the text become a checklist.';
const plannedText = 'The first day the card can be started, YYYY-MM-DD.';

const clearable = (values: string[]) => z.union([z.enum(values), z.literal('')]);

// Takes the Swedish words too. The schema is checked before the server sees the call, so it must
// accept everything that the server does.
const VALUE_INPUTS = acceptedFieldValues('Value');
// Not a list: more people and agents can be added, and the server checks the value.
const assignedText = `Who takes the next step: ${VALID_ASSIGNED.join(', ')}, or an id or a name in team from wahssboard_list_projects.`;

const typeText = 'discuss: a question to answer before the work starts. design: something that needs a design first.';

// A tool that writes refuses a parameter it does not have. zod drops it by default, and the card
// would be created without the text that was sent as `markdown`. A tool that reads lets it pass.
const writeInput = <S extends z.ZodRawShape>(shape: S) => z.strictObject(shape, {
  error: issue => (issue.code === 'unrecognized_keys'
    ? `this tool does not have ${issue.keys?.join(', ')}. Nothing was saved. It takes: ${Object.keys(shape).join(', ')}`
    : undefined),
});

export const TOOL_INPUTS = {
  create: writeInput({
    project: projectArg,
    title: z.string().min(1).describe('The title of the card. Plain text, without tags.'),
    body: z.string().optional().describe(`The text of the card. ${bodyText} ${itemsText}`),
    column: columnArg.optional(),
    position: positionArg.optional(),
    index: indexArg.optional(),
    section: sectionArg.optional(),
    type: z.enum(VALID_TYPES).optional().describe(typeText),
    value: z.enum(VALUE_INPUTS).optional(),
    size: z.enum(VALID_SIZES).optional(),
    assigned: z.string().min(1).optional().describe(assignedText),
    planned: z.string().optional().describe(plannedText),
  }),
  edit: writeInput({
    project: projectArg,
    id: idArg,
    title: z.string().min(1).optional(),
    body: z.string().optional().describe(`Replaces the WHOLE text. The checklist stays. News about the card goes in a comment instead (wahssboard_comment_card). Refused when wahssboard_show_card says bodyFormat "markdown". ${bodyText}`),
    markdown: z.string().optional().describe('The WHOLE text as it should stand in PLAN.md, for a card with bodyFormat "markdown": the body from wahssboard_show_card with your changes. Only the lines that differ are written. Needs markdownKey. Not together with body, prependBody or appendBody.'),
    markdownKey: z.string().min(1).optional().describe('With markdown: markdownKey from wahssboard_show_card, which says what text you have read. If the text has changed since then, nothing is written.'),
    appendBody: z.string().optional().describe('Adds text after what is there.'),
    prependBody: z.string().optional().describe('Adds text before what is there. For the text that says what the card is, not for news about it: that goes in a comment (wahssboard_comment_card).'),
    type: clearable(VALID_TYPES).optional().describe(`${typeText} "" clears the field.`),
    value: clearable(VALUE_INPUTS).optional().describe('"" clears the field.'),
    size: clearable(VALID_SIZES).optional().describe('"" clears the field.'),
    assigned: z.string().optional().describe(`${assignedText} "" clears the field.`),
    planned: z.string().optional().describe(`${plannedText} "" clears the field.`),
  }),
  move: writeInput({
    project: projectArg,
    id: idArg,
    column: columnArg,
    position: positionArg.optional(),
    index: indexArg.optional(),
    section: sectionArg.optional(),
    withCards: z.boolean().optional().describe('For a section heading: true takes the cards under it along.'),
  }),
  comment: writeInput({
    project: projectArg,
    id: idArg,
    comment: z.string().min(1).optional().describe(`The text of the comment. ${bodyText}`),
    commentKey: z.string().min(1).optional().describe('To edit a comment: its key from wahssboard_show_card. comment is then the new text.'),
    deleteComment: z.string().min(1).optional().describe('To delete a comment: its key from wahssboard_show_card. Not together with the other two.'),
  }),
  checklist: writeInput({
    project: projectArg,
    id: idArg,
    item: z.string().min(1).optional().describe('The text of a new item, which goes last. With itemKey: the new text of that item. One line, without "- [ ]".'),
    itemKey: z.string().min(1).optional().describe('An item on the card: its key from checklist in wahssboard_show_card.'),
    itemDone: z.boolean().optional().describe('With itemKey: true ticks the item, false takes the tick away.'),
    deleteItem: z.string().min(1).optional().describe('To delete an item: its key. Not together with the other three.'),
  }),
  archive: writeInput({ project: projectArg, id: idArg }),
  createHeader: writeInput({
    project: projectArg,
    title: z.string().min(1).describe('The title of the heading. Plain text, without tags.'),
    column: columnArg,
    position: positionArg.optional(),
    index: indexArg.optional(),
  }),
  deleteHeader: writeInput({ project: projectArg, id: idArg }),
  show: z.object({ project: projectArg, id: z.string().min(1).describe('The id of the card. The beginning of the id, or of the title in lower case with hyphens, is enough if it fits one card.') }),
  list: z.object({ project: projectArg, column: columnArg.optional() }),
  search: z.object({
    query: z.string().min(1).describe('Words to search for. The card must contain all of them, in its title, text, checklist or comments. Parts of words count. Upper and lower case and accents do not matter.'),
    archive: z.boolean().optional().describe('true includes archived cards (PLAN-ARCHIVE.md). Left out: only the board.'),
  }),
};

// ── Operations ──────────────────────────────────────────────────────────────
//
// Only values of the right type are sent, and never null: the server reads
// `description: null` as an empty text, and would erase the one on the card. The schema
// already refuses null. This holds also if the schema is wrong one day.
const FIELD_TYPES: Readonly<Record<string, string>> = {
  title: 'string', body: 'string', appendBody: 'string', prependBody: 'string',
  column: 'string', position: 'string', index: 'number', section: 'string',
  type: 'string', value: 'string', size: 'string', assigned: 'string', planned: 'string',
  withCards: 'boolean',
  comment: 'string', commentKey: 'string', deleteComment: 'string',
  markdown: 'string', markdownKey: 'string', item: 'string', itemKey: 'string', itemDone: 'boolean', deleteItem: 'string',
};

function copyTyped(op: Record<string, unknown>, args: Record<string, unknown>, fields: string[]): Record<string, unknown> {
  for (const f of fields) {
    if (typeof args[f] === FIELD_TYPES[f]) op[f] = args[f];
  }
  return op;
}

const fieldsOf = (schema: { shape: object; }) => Object.keys(schema.shape).filter(k => k !== 'project' && k !== 'id');

export function buildAddOp(args: Record<string, unknown>) {
  return copyTyped({ op: 'add' }, args, fieldsOf(TOOL_INPUTS.create));
}

// null when there is nothing to change: an empty edit is never sent.
export function buildEditOp(id: string, args: Record<string, unknown>): Record<string, unknown> | null {
  const op = copyTyped({ op: 'edit', id }, args, fieldsOf(TOOL_INPUTS.edit));
  return Object.keys(op).length > 2 ? op : null;
}

export function buildCommentOp(id: string, args: Record<string, unknown>): Record<string, unknown> | null {
  const op = copyTyped({ op: 'edit', id }, args, fieldsOf(TOOL_INPUTS.comment));
  return Object.keys(op).length > 2 ? op : null;
}

export function buildChecklistOp(id: string, args: Record<string, unknown>): Record<string, unknown> | null {
  const op = copyTyped({ op: 'edit', id }, args, fieldsOf(TOOL_INPUTS.checklist));
  return Object.keys(op).length > 2 ? op : null;
}

export function buildMoveOp(id: string, args: Record<string, unknown>) {
  return copyTyped({ op: 'move', id }, args, fieldsOf(TOOL_INPUTS.move));
}

export function buildHeaderOp(args: Record<string, unknown>) {
  return copyTyped({ op: 'header' }, args, ['title', 'column', 'position', 'index']);
}

export function buildDeleteOp(id: string) {
  return { op: 'delete', id };
}

// Lines under a heading that the board does not show (comments in HTML). They are deleted
// with the heading, and the answer says how many.
export function hiddenHeaderLines(raw: string | undefined): number {
  return String(raw || '').split('\n').slice(1)
    .filter(l => l.trim() !== '' && !new RegExp(`^\\s*-\\s+\\*\\*${ID_KEY}:\\*\\*`).test(l)).length;
}

export function buildArchiveOp(id: string) {
  return { op: 'archive', id };
}

// ── Answers ─────────────────────────────────────────────────────────────────

// Fields without content are left out, to keep the answers short.
export function compact(obj: Record<string, unknown>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === null || v === undefined || v === '' || v === false) continue;
    if (Array.isArray(v) && v.length === 0) continue;
    out[k] = v;
  }
  return out;
}

// `queue` and `pause` go into both the text and structuredContent: a host gives the model one
// of them, not both. `pauseNote: false` when the sentence already says it.
export type PauseInfo = { expiresAt: any; };

export type QueueSummary = { queued: number; failed?: Record<string, any>[]; };
/** The return type keeps `type: 'text'` as a literal. Without it registerTool finds no overload. */
function respond(sentence: string, structured: object, { isError = false, textBody, queue = null, pause = null, pauseNote = true }: { isError?: boolean; textBody?: string; queue?: QueueSummary | null; pause?: PauseInfo | null; pauseNote?: boolean; } = {}): CallToolResult {
  const s = compact({
    ...structured,
    ...(pause ? { paused: true, expiresAt: pause.expiresAt } : {}),
    queue,
  });
  const fullSentence = sentence + (pauseNote ? readPauseSentence(pause) : '') + queueSentence(queue);
  const text = textBody === undefined ? `${fullSentence}\n${JSON.stringify(s)}` : `${fullSentence}\n${textBody}`;
  return { content: [{ type: 'text', text }], structuredContent: s, isError };
}

const clock = (iso: any) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleTimeString('sv-SE', { hour: '2-digit', minute: '2-digit' });
};

// ── The queue and the pause ─────────────────────────────────────────────────
//
// The MCP server remembers no queued changes: the host may start a new process for every run.
// Instead every answer about a project has the server's summary of its queue: how many are
// waiting, and the ones that failed or have an unknown outcome in the last 24 hours.
//
// A failed change is history, not a request. It is repeated in every answer for a day, also in
// new conversations and after the change has been made again. The server's text ends with
// "Send it again", which would give a duplicate per answer. That is cut here, and `hint` says
// to check first. The Swedish words come from a server that has not been restarted.
const SEND_IT_AGAIN = /\s*(?:Send it again|Gör om den)\.?/gi;
export const QUEUE_FAILED_HINT = 'This is about an EARLIER queued change, not this call. Send it again only if that has not already '
  + 'been done: first check with wahssboard_list_cards or wahssboard_show_card that the card or the text is missing.';
export const QUEUE_UNKNOWN_HINT = 'This is about an EARLIER queued change, not this call. It may have been saved. Check with '
  + 'wahssboard_list_cards or wahssboard_show_card before you send anything again.';

export function queueSummary(q: { queued?: any; failed?: Record<string, any>[]; } | null | undefined): QueueSummary | null {
  if (!q || typeof q !== 'object') return null;
  const queued = Number.isInteger(q.queued) && q.queued > 0 ? q.queued : 0;
  const failed = (Array.isArray(q.failed) ? q.failed : []).map(e => compact({
    queueId: e.queueId,
    status: e.status,
    writer: e.writer,
    enqueuedAt: isoTime(e.enqueuedAt),
    finishedAt: isoTime(e.finishedAt),
    ops: (Array.isArray(e.ops) ? e.ops : []).map(o => compact({ op: o?.op, id: o?.id, title: o?.title })),
    reason: e.error?.reason,
    error: typeof e.error?.error === 'string' ? e.error.error.replace(SEND_IT_AGAIN, '').trim() : null,
    httpStatus: e.error?.status,
    lockedBy: e.error?.lock?.locker,
    hint: e.status === 'unknown' ? QUEUE_UNKNOWN_HINT : QUEUE_FAILED_HINT,
  }));
  if (!queued && !failed.length) return null;
  return { queued, ...(failed.length ? { failed } : {}) };
}

const opText = (o: Record<string, any>) => `${o.op}${o.title ? ` "${o.title}"` : ''}${o.id ? ` ${o.id}` : ''}`;

export function queueSentence(s: QueueSummary | null | undefined) {
  if (!s) return '';
  const parts = [];
  if (s.queued) {
    parts.push(s.queued === 1
      ? '1 queued change is waiting for the commit to finish.'
      : `${s.queued} queued changes are waiting for the commit to finish.`);
  }
  for (const f of s.failed || []) {
    const state = f.status === 'unknown' ? 'UNKNOWN OUTCOME of queued change' : 'FAILED queued change';
    const what = (f.ops || []).map(opText).join(', ');
    const whoAndWhen = [f.writer && `by ${f.writer}`, f.enqueuedAt && `queued ${clock(f.enqueuedAt)}`].filter(Boolean).join(', ');
    const error = (f.error || 'unknown error').replace(/(?<![.\s])[.\s]+$/, '');
    parts.push(`${state} ${String(f.queueId || '').slice(0, 8)} (${what}${whoAndWhen ? `; ${whoAndWhen}` : ''})`
      + `${f.reason ? ` [${f.reason}]` : ''}: ${error}. ${f.hint}`);
  }
  return ` The queue, last 24 h: ${parts.join(' ')}`;
}

// During a commit the hook may have set PLAN.md aside, so what was read can be an older
// version. A new text built on that would erase what is in the real file. Adding is safe.
function readPauseSentence(pause: PauseInfo | null) {
  if (!pause) return '';
  return ` PAUSED: the project is committing${pause.expiresAt ? ` (until ${clock(pause.expiresAt)} at the latest)` : ''}.`
    + ' What you read may be an older version of the file. prependBody is safe; wait with body, which replaces the whole text, until the pause is over.';
}

// A failed lookup counts as no pause: it must never change the outcome of the call.
async function pauseOf(call: Call, project: string, opts?: { reserveMs?: number; }): Promise<PauseInfo | null> {
  const r = await getJson(call, `/api/pause/${encodeURIComponent(project)}`, opts);
  if (!r.ok || r.data?.paused !== true) return null;
  return { expiresAt: isoTime(r.data.expiresAt) };
}

// Asked for again after a write: the board that was read before it lacks the new change.
async function queueAfter(call: Call, project: string) {
  const r = await getJson(call, `/api/queue/${encodeURIComponent(project)}`);
  return r.ok ? queueSummary(r.data?.queue) : null;
}

// A card made just before the commit can be missing from the file that is there during it. A
// model that creates it again makes a duplicate.
export function pausedNotFoundSuffix(pause: PauseInfo) {
  return ` The project is committing, and the file may be an older version meanwhile. `
    + `Try again after ${clock(pause.expiresAt)}, and do not create the card again.`;
}

export interface NotDone {
  outcome: string;
  reason: string;
  detail?: any;
  status?: number;
  lockedBy?: any;
  expiresAt?: any;
  queueFull?: boolean;
}
function notWrittenResponse(baseUrl: string, r: NotDone, { queue = null, pause = null }: { queue?: QueueSummary | null; pause?: PauseInfo | null; } = {}) {
  const structured = compact({
    outcome: r.outcome, reason: r.reason, error: r.detail, status: r.status,
    lockedBy: r.lockedBy, expiresAt: r.expiresAt, queueFull: r.queueFull,
  });
  const notDone = r.outcome === 'not-read' ? 'NOT READ' : 'NOT SAVED';
  let sentence;
  // Before `reason`: a timeout can also be not-written, and the two must never read the same.
  if (r.outcome === 'unknown') {
    const what = r.reason === 'timeout'
      ? `the server did not answer in time after the change was sent (${r.detail})`
      : r.reason === 'server-error'
        ? `the server failed after the change was sent (${r.detail})`
        : r.reason === 'wrong-address' ? r.detail
        : `the connection broke after the change was sent (${r.detail})`;
    sentence = `UNKNOWN OUTCOME: ${what}. The change MAY have been saved. Check with `
      + 'wahssboard_show_card or wahssboard_list_cards before you try again.';
  } else switch (r.reason) {
    case 'locked':
      sentence = `${notDone}: the card is locked by ${r.lockedBy || 'another client'}${r.expiresAt ? ` until ${clock(r.expiresAt)}` : ''}. Go on with something else and try again last.`;
      break;
    case 'paused':
      sentence = `${notDone}: the project is committing${r.expiresAt ? ` (until ${clock(r.expiresAt)} at the latest)` : ''}`
        + `${r.queueFull ? ', and the queue is full' : ''}. Try again after that.`;
      break;
    case 'conflict':
      sentence = `${notDone}: the file changed at the same time. Read the card again and try again.`;
      break;
    case 'unreachable':
      sentence = `${notDone}: the Wahssboard server at ${baseUrl} did not answer (${r.detail}). It must be running on the user's computer. Start it with: wahss start. If it runs as a service, restart the service instead.`;
      break;
    case 'wrong-address':
      sentence = `${notDone}: ${r.detail}.`;
      break;
    case 'timeout':
      sentence = `${notDone}: ${r.detail}.`;
      break;
    case 'unavailable':
      sentence = `${notDone}: the Wahssboard server did not answer in time (${r.detail}). Try again in a while.`;
      break;
    case 'not-found':
      sentence = `${notDone}: ${r.detail}`;
      break;
    case 'rejected':
      sentence = `${notDone}: the server refused the call: ${r.detail}`;
      break;
    default:
      sentence = `${notDone}: ${r.detail}`;
  }
  // Locked and paused are not errors: the model should do something else, not look for a fault.
  const isError = !(r.outcome === 'not-written' && (r.reason === 'locked' || r.reason === 'paused'));
  return respond(sentence, structured, { isError, queue, pause, pauseNote: false });
}

// A tool that stops here has not sent its change, so its outcome is not-written.
function readFailure(baseUrl: string, r: { status: number | null; failure?: string; detail?: any; data?: any; }, outcome: string = 'not-read') {
  if (r.status === null) {
    return notWrittenResponse(baseUrl, { outcome, reason: r.failure === 'unreachable' || r.failure === 'wrong-address' ? r.failure : 'unavailable', detail: r.detail });
  }
  return notWrittenResponse(baseUrl, { outcome, reason: 'rejected', status: r.status, detail: r.data?.error ?? `${r.status}` });
}

// ── Lookups ─────────────────────────────────────────────────────────────────

/** Why a project was left out of a search. */
function reasonFor(r: GetAnswer | GetFailure): string {
  if (r.status === null) return r.failure === 'unreachable' ? 'the server did not answer' : `${r.failure}: ${r.detail}`;
  const error = typeof r.data === 'object' && r.data ? r.data.error : null;
  return `${r.status}${error ? ` ${error}` : ''}`;
}

async function getProjects(call: Call, opts?: { reserveMs?: number; }): Promise<GetAnswer<ProjectsData> | GetFailure> {
  const r = await getJson(call, '/api/projects', opts);
  return r.ok && !Array.isArray(r.data?.projects) ? notWahssboard(call.baseUrl) : r;
}

async function resolveProject(call: Call, name: string, opts?: { reserveMs?: number; }) {
  const r = await getProjects(call, opts);
  if (!r.ok) return { failure: r };
  const p = findProjectByName(r.data?.projects || [], name);
  if (!p) {
    const known = (r.data?.projects || []).map(x => x.name).join(', ');
    return { failure: { ok: false, status: 404, data: { error: `there is no project "${name}". Projects: ${known}` } } };
  }
  return { name: p.name, projects: r.data.projects, allowedHtmlTags: r.data.allowedHtmlTags };
}

/** The answers of the server, as far as they are read here. The rest is untyped. */
export type ProjectsData = { projects?: ({ name: string; } & Record<string, any>)[]; team?: { id: string; kind: string; name: string | null; }[]; allowedHtmlTags?: any; };

export interface BoardData {
  project: string;
  columns?: { id: string; name: string; cards?: ApiCard[]; }[];
  due?: any[];
  locks?: any[];
  queue?: any;
  recentTerminalEvents?: unknown;
}
async function fetchBoard(call: Call, project: string, opts?: { reserveMs?: number; }): Promise<{ board: BoardData; failure?: undefined; } | { board?: undefined; failure: GetAnswer | GetFailure; }> {
  const r = await getJson(call, `/api/board/${encodeURIComponent(project)}`, opts);
  return r.ok ? { board: r.data } : { failure: r };
}

export type ApiCard = Pick<Card, 'id' | 'title' | 'isHeader' | 'type' | 'priority' | 'size' | 'assigned' | 'added' | 'planned' | 'started' | 'done' | 'description' | 'warnings'> & { raw?: string; markdown?: string | null; markdownKey?: string | null; checklist?: Card['checklist']; comments?: Card['comments']; };
/** With the id of its column. */
export type BoardCard = ApiCard & { columnId: string; };
const allCards = (board: BoardData): BoardCard[] => (board.columns || []).flatMap(c => (c.cards || []).map(k => ({ ...k, columnId: c.id })));

// The exact id first, then the rule in client-rules.ts.
export function lookupCard<C extends { id: string, title: string }>(cards: C[], raw: string, { write }: { write: boolean; }): { card: C; viaSlug: boolean; matches?: undefined; } | { card?: undefined; viaSlug?: undefined; matches: C[]; } {
  const exact = cards.find(k => k.id === raw);
  if (exact) return { card: exact, viaSlug: false };
  const { id, matches, near } = matchCardRef(cards, raw, { write });
  const card = id ? cards.find(k => k.id === id) : undefined;
  if (card) return { card, viaSlug: true };
  return { matches: matches.length ? matches : near };
}

function notFoundDetail(raw: string, matches: { id: string; title: string; }[], write: boolean) {
  const candidates = matches.length ? ` Possible cards: ${matches.slice(0, 10).map(c => `${c.id} ("${c.title}")`).join(', ')}${matches.length > 10 ? ', …' : ''}.` : '';
  return write
    ? `there is no card with the id "${raw}". To change a card, use its whole id, or its whole title in lower case with hyphens. The ids are in wahssboard_list_cards.${candidates}`
    : `"${raw}" does not fit exactly one card.${candidates} The ids are in wahssboard_list_cards.`;
}

// ── list_cards ──────────────────────────────────────────────────────────────

function lockedIds(board: BoardData): Set<string> {
  return new Set((board.locks || []).map(l => l.cardId));
}

export function summarizeCard(card: ApiCard, locked: Set<string>) {
  return compact({
    id: card.id,
    title: card.title,
    isHeader: card.isHeader === true,
    type: card.type,
    value: card.priority,
    size: card.size,
    assigned: card.assigned,
    planned: card.planned,
    started: card.started,
    done: card.done,
    locked: locked.has(card.id),
  });
}

export function cardLine(c: Record<string, any>) {
  const meta = [c.type, c.value, c.size,
    c.assigned && `assigned ${c.assigned}`, c.planned && `planned ${c.planned}`,
    c.started && `started ${c.started}`, c.done && `completed ${c.done}`, c.locked && 'LOCKED'].filter(Boolean);
  const title = c.isHeader ? `[heading] ${c.title}` : c.title;
  return `${c.id} | ${title}${meta.length ? ` | ${meta.join(', ')}` : ''}`;
}

// The limit for the text and for structuredContent, each of them. Claude Code saves an answer
// over 50 000 characters to a file, and warns over 10 000 tokens. A test checks a large board.
export const LIST_CARDS_MAX_BYTES = 36_000;

export function listCardsResult(board: BoardData, columnFilter: string | null, { pause = null }: { pause?: PauseInfo | null; } = {}) {
  const locked = lockedIds(board);
  const columns = (board.columns || [])
    .filter(c => !columnFilter || c.id === columnFilter)
    .map(c => ({ id: c.id, name: c.name, cards: (c.cards || []).map(k => summarizeCard(k, locked)) }));
  const due = (board.due || []).map(d => d.id);
  const structured = compact({
    project: board.project,
    columns,
    due,
    recentTerminalEvents: Array.isArray(board.recentTerminalEvents) ? board.recentTerminalEvents.length : 0,
  });
  const count = columns.reduce((s, c) => s + c.cards.length, 0);
  const sentence = `${board.project}: ${count} cards and headings (${columns.map(c => `${c.name} ${c.cards.length}`).join(' · ')}). `
    + 'Under each column one line per card: id | title | fields. Read the text with wahssboard_show_card.'
    + (due.length ? ` Due: ${due.join(', ')}.` : '')
    + (structured.recentTerminalEvents ? ` Archived or deleted in the last 24 h: ${structured.recentTerminalEvents}.` : '');
  const lines = columns.flatMap(c => [`column ${c.id}:`, ...c.cards.map(cardLine)]);
  return respond(sentence, structured, { textBody: lines.join('\n'), queue: queueSummary(board.queue), pause });
}

// ── search_cards ────────────────────────────────────────────────────────────

export function searchHitLine(h: SearchHit) {
  const title = h.isHeader ? `[heading] ${h.title}` : h.title;
  const column = h.section ? `${h.column} (${h.section})` : h.column;
  return `${h.project} | ${column} | ${h.id ?? '(no id)'} | ${title}${h.snippet ? `\n    ${h.snippet}` : ''}`;
}

// Projects that could not be read are named, so that no matches is not read as "there is none".
export function searchResult(query: string, result: { hits: SearchHit[]; total: number; truncated: boolean; }, { projects, skipped, archive }: { projects: number; skipped: { project: string; reason: string; }[]; archive: boolean; }) {
  const structured = compact({
    query,
    archive,
    total: result.total,
    truncated: result.truncated,
    hits: result.hits.map(h => compact({ ...h })),
    skipped: skipped.length ? skipped : undefined,
  });
  const sentence = `${result.total} ${result.total === 1 ? 'match' : 'matches'} for "${query}" in ${projects} ${projects === 1 ? 'project' : 'projects'}${archive ? ' (the board and the archive)' : ' (the board, not the archive)'}.`
    + (result.truncated ? ` Showing the first ${result.hits.length}. Search for something more specific.` : '')
    + (skipped.length ? ` Could not be read, so not searched: ${skipped.map(x => `${x.project} (${x.reason})`).join(', ')}.` : '')
    + ' Matches in titles first. One line per card: project | column | id | title. Read the text with wahssboard_show_card.';
  return respond(sentence, structured, { textBody: result.hits.map(searchHitLine).join('\n'), pauseNote: false });
}

// ── The tools ───────────────────────────────────────────────────────────────

const READ = { readOnlyHint: true, openWorldHint: false };
const WRITE = (destructive: boolean) => ({ readOnlyHint: false, destructiveHint: destructive, openWorldHint: false });

export function registerTools(server: McpServer, { baseUrl, budgetMs, clientName, log, writes = true }: { baseUrl: string; budgetMs: number; clientName: (ctx: ServerContext) => string | undefined; log: (msg: string) => void; writes?: boolean; }) {
  const loggedHosts = new Set();
  const startCall = (ctx: ServerContext) => {
    const name = clientName(ctx);
    const header = clientHeaderFor(name);
    if (!loggedHosts.has(name)) {
      loggedHosts.add(name);
      log(`client "${name ?? '(no clientInfo)'}" writes as X-Wahss-Client: ${header}`);
    }
    return newCall({ baseUrl, clientHeader: header, agent: agentFromEnv(process.env), budgetMs });
  };

  server.registerTool('wahssboard_list_projects', {
    title: 'List projects',
    description: 'Lists the projects, how many cards each column has and how many are due, team: the people and agents that have a name, the same in every project, and allowedHtmlTags: the inline HTML tags the text of a card may contain.',
    annotations: READ,
  }, async (ctx) => {
    const call = startCall(ctx);
    const r = await getProjects(call);
    if (!r.ok) return readFailure(baseUrl, r);
    const projects = (r.data.projects || []).map(p => compact({ name: p.name, exists: p.exists, counts: p.counts, due: p.due }));
    const team = (r.data.team ?? []).filter(m => m.name !== null).map(({ id, kind, name }) => ({ id, kind, name }));
    const structured = { projects, team, allowedHtmlTags: r.data.allowedHtmlTags };
    return respond(`${projects.length} ${projects.length === 1 ? 'project' : 'projects'}.`, structured);
  });

  server.registerTool('wahssboard_list_cards', {
    title: 'List cards',
    description: 'Lists the cards in a project, one line each, without their text. Read the text of a card with wahssboard_show_card.',
    inputSchema: TOOL_INPUTS.list,
    annotations: READ,
  }, async (args, ctx) => {
    const call = startCall(ctx);
    const p = await resolveProject(call, args.project);
    if (p.failure) return readFailure(baseUrl, p.failure);
    const b = await fetchBoard(call, p.name);
    if (b.failure) return readFailure(baseUrl, b.failure);
    let column: string | null = null;
    if (args.column) {
      column = normalizeColumnId(args.column);
      if (!(b.board.columns || []).some(c => c.id === column)) {
        return readFailure(baseUrl, { status: 400, data: { error: `there is no column "${args.column}". Columns: ${(b.board.columns || []).map(c => c.id).join(', ')}` } });
      }
    }
    return listCardsResult(b.board, column, { pause: await pauseOf(call, p.name) });
  });

  server.registerTool('wahssboard_show_card', {
    title: 'Show card',
    description: 'One card with its fields, text, checklist and comments. '
      + 'bodyFormat "markdown" means the body is raw Markdown from PLAN.md (paragraphs, lists, code blocks): it can be added to with prependBody/appendBody, and replaced with markdown and markdownKey but not with body. '
      + 'checklist is the lines "- [ ] step" in the text: done says if it is ticked, depth the number of steps it is indented under, and key is what wahssboard_edit_checklist takes. A card on one line has them only there, not in body. '
      + 'comments is the thread on the card, newest first; key is what wahssboard_comment_card takes.',
    inputSchema: TOOL_INPUTS.show,
    annotations: READ,
  }, async (args, ctx) => {
    const call = startCall(ctx);
    const p = await resolveProject(call, args.project);
    if (p.failure) return readFailure(baseUrl, p.failure);
    const b = await fetchBoard(call, p.name);
    if (b.failure) return readFailure(baseUrl, b.failure);
    const queue = queueSummary(b.board.queue);
    const pause = await pauseOf(call, p.name);
    const hit = lookupCard(allCards(b.board), args.id, { write: false });
    if (!hit.card) {
      const detail = notFoundDetail(args.id, hit.matches, false) + (pause ? pausedNotFoundSuffix(pause) : '');
      return notWrittenResponse(baseUrl, { outcome: 'not-read', reason: 'not-found', detail }, { queue, pause });
    }
    const k = hit.card;
    const lock = (b.board.locks || []).find(l => l.cardId === k.id);
    const structured = compact({
      project: p.name, id: k.id, title: k.title, column: k.columnId, isHeader: k.isHeader === true,
      type: k.type, value: k.priority, size: k.size, assigned: k.assigned, added: k.added,
      planned: k.planned, started: k.started, done: k.done,
      // The text as it stands in the file when it is Markdown.
      body: typeof k.markdown === 'string' ? k.markdown : k.description,
      bodyFormat: typeof k.markdown === 'string' ? 'markdown' : null,
      markdownKey: k.markdownKey,
      checklist: k.checklist?.length ? k.checklist.map(({ key, text, done, depth }) => ({ key, text, done, depth })) : null,
      comments: k.comments,
      warnings: k.warnings, lock: lock ? compact({ lockedBy: lock.locker, expiresAt: new Date(lock.expiresAt).toISOString() }) : null,
    });
    return respond(`${k.title} (${k.id}) in ${k.columnId}.`, structured, { queue, pause });
  });

  server.registerTool('wahssboard_search_cards', {
    title: 'Search cards',
    description: 'Searches the titles, texts, checklists and comments in all projects. Use it when you do not know which project or '
      + 'card something is on. archive: true includes archived cards.',
    inputSchema: TOOL_INPUTS.search,
    annotations: READ,
  }, async (args, ctx) => {
    const call = startCall(ctx);
    if (queryWords(args.query).length === 0) {
      return readFailure(baseUrl, { status: 400, data: { error: 'nothing to search for. Give at least one word' } });
    }
    const r = await getProjects(call);
    if (!r.ok) return readFailure(baseUrl, r);
    const projects = r.data.projects || [];
    const skipped: { project: string; reason: string; }[] = [];
    const sources: SearchSource[] = (await Promise.all(projects.map(async (p): Promise<SearchSource | null> => {
      if (p.exists === false) { skipped.push({ project: p.name, reason: 'PLAN.md is missing' }); return null; }
      const b = await fetchBoard(call, p.name);
      if (b.failure) { skipped.push({ project: p.name, reason: reasonFor(b.failure) }); return null; }
      let archiveMd: string | null = null;
      if (args.archive) {
        const a = await getText(call, `/api/archive/${encodeURIComponent(p.name)}`);
        // 404: the project has no archive.
        if (a.ok) archiveMd = a.data;
        else if (a.status !== 404) skipped.push({ project: `${p.name} (the archive)`, reason: reasonFor(a) });
      }
      return { project: p.name, columns: b.board.columns, archiveMd };
    }))).filter((x): x is SearchSource => x !== null);
    return searchResult(args.query, searchCards(sources, args.query), { projects: sources.length, skipped, archive: args.archive === true });
  });

  // Every tool that writes goes through here. `headerOnly` refuses a card that is not a section
  // heading. `noteFor` makes a notice from the card as it was before the write. `buildOp` takes
  // `any`: the type cannot say that there is an id exactly when `needsCard` is true.
  const write = async (ctx: ServerContext, args: { project: string; } & Record<string, any>, { needsCard, buildOp, verb, headerOnly = false, noteFor }: { needsCard: boolean; buildOp: (id: any) => object | null; verb: { text: string; queued: string; showColumn: 'in' | 'to' | false; noun?: string; extra: (columns: any[] | null, res0: any, data: any) => object; }; headerOnly?: boolean; noteFor?: (card: BoardCard, written: boolean) => string | null; }) => {
    const call = startCall(ctx);
    const reserve = { reserveMs: call.postTimeoutMs };
    const p = await resolveProject(call, args.project, reserve);
    if (p.failure) return readFailure(baseUrl, p.failure, 'not-written');
    let card = null;
    let viaSlug = false;
    let boardQueue = null;
    if (needsCard) {
      const b = await fetchBoard(call, p.name, reserve);
      if (b.failure) return readFailure(baseUrl, b.failure, 'not-written');
      boardQueue = queueSummary(b.board.queue);
      const hit = lookupCard(allCards(b.board), args.id, { write: true });
      if (!hit.card) {
        // The card may be in the file that the commit hook has set aside. The model must wait,
        // and not create it again.
        const pause = await pauseOf(call, p.name);
        const detail = notFoundDetail(args.id, hit.matches, true) + (pause ? pausedNotFoundSuffix(pause) : '');
        return notWrittenResponse(baseUrl, { outcome: 'not-written', reason: 'not-found', detail }, { queue: boardQueue, pause });
      }
      card = hit.card;
      viaSlug = hit.viaSlug;
      if (headerOnly && card.isHeader !== true) {
        return notWrittenResponse(baseUrl, { outcome: 'not-written', reason: 'rejected', detail: `"${card.title}" (${card.id}) is a card, not a section heading. wahssboard_delete_header only deletes headings.` }, { queue: boardQueue });
      }
    }
    const op = buildOp(card ? card.id : null);
    if (!op) {
      return notWrittenResponse(baseUrl, { outcome: 'not-written', reason: 'rejected', detail: 'nothing to change. Give at least one field' }, { queue: boardQueue });
    }
    const r = await postApply(call, p.name, [op]);
    // If the call never arrived, the queue has nothing new.
    const reachedServer = !(r.outcome === 'not-written' && (r.reason === 'unreachable' || r.reason === 'timeout'));
    const queue = reachedServer ? await queueAfter(call, p.name) : null;
    const notices = [];
    if (viaSlug && card) notices.push(`"${args.id}" is taken as the card ${card.id}, from its title`);
    const cardNotice = (written: boolean) => (card && noteFor ? noteFor(card, written) : null);
    if (r.outcome === 'queued') {
      notices.push(...r.notices);
      const queuedNotice = cardNotice(false);
      if (queuedNotice) notices.push(queuedNotice);
      const title = card?.title ?? args.title;
      const structured = compact({
        outcome: 'queued',
        project: p.name,
        queueId: r.queueId,
        expiresAt: r.expiresAt,
        card: card ? compact({ id: card.id, title: card.title }) : null,
        notices,
      });
      const sentence = `QUEUED, NOT SAVED YET: ${verb.queued} "${title}". ${p.name} is committing, `
        + 'and the change is saved when the commit is done'
        + (r.expiresAt ? ` (${clock(r.expiresAt)} at the latest)` : '')
        + '. If the pause runs out before that, it is not saved. Do not send it again now: later '
        + 'answers show the result under queue, with the reason if it failed.'
        + (needsCard ? '' : ` ${verb.noun ?? 'The card'} gets its id when it is saved.`);
      return respond(sentence, structured, { queue });
    }
    if (r.outcome !== 'written') return notWrittenResponse(baseUrl, r, { queue });
    const data = r.data || {};
    const res0 = Array.isArray(data.results) ? data.results[0] : null;
    const columns = Array.isArray(data.columns) ? data.columns : null;
    notices.push(...(Array.isArray(data.notices) ? data.notices : []));
    const writtenNotice = cardNotice(true);
    if (writtenNotice) notices.push(writtenNotice);
    const structured = compact({
      outcome: 'written',
      project: p.name,
      card: res0 ? compact({ id: res0.id, title: res0.title, column: res0.column }) : null,
      archived: data.archived,
      notices,
      ...verb.extra(columns, res0, data),
    });
    const title = res0?.title ?? card?.title ?? args.title;
    return respond(`${verb.text} "${title}"${res0?.column && verb.showColumn ? ` ${verb.showColumn} ${res0.column}` : ''}.`, structured, { queue });
  };

  // A hint never changes the outcome of the write.
  const hint = (fn: () => any[]) => { try { return fn(); } catch { return []; } };
  const relatedHint = (columns: any[] | null, res0: any) => ({
    related: columns && res0?.id ? hint(() => {
      const card = columns.flatMap(c => c.cards || []).find(c => c.id === res0.id);
      return card ? relatedCards(columns, card).map(h => ({ id: h.id, title: h.title, column: h.column })) : [];
    }) : [],
  });
  // Headings that this change emptied. The server works it out, and an older one does not.
  const emptiedHint = (_columns: any[] | null, _res0: any, data: any) => ({
    emptiedSections: hint(() => (Array.isArray(data?.emptiedSections) ? data.emptiedSections : [])
      .filter((h: any) => h && typeof h.id === 'string' && typeof h.title === 'string')
      .map((h: any) => ({ id: h.id, title: h.title, column: h.column }))),
  });

  // Reading only, from the settings of the remote server.
  if (!writes) return;

  server.registerTool('wahssboard_create_card', {
    title: 'Create card',
    description: 'Creates a card. Without column, position and section, bugs and tasks go to the top of Backlog and everything else to the end of it. '
      + 'The answer lists related open cards (related). If the new one belongs on one of them, say it there in a comment instead (wahssboard_comment_card).',
    inputSchema: TOOL_INPUTS.create,
    annotations: WRITE(false),
  }, (args, ctx) => write(ctx, args, {
    needsCard: false, buildOp: () => buildAddOp(args),
    verb: { text: 'Created', queued: 'create', showColumn: 'in', extra: relatedHint },
  }));

  server.registerTool('wahssboard_edit_card', {
    title: 'Edit card',
    description: 'Changes the title, text or fields of a card. What you leave out is not changed. The text says what the card is now. What happened, and anything you add to somebody else\'s card, goes in a comment (wahssboard_comment_card). body replaces the whole text, prependBody and appendBody add to it. '
      + 'A card whose body is Markdown (bodyFormat "markdown" in wahssboard_show_card) refuses body; prependBody and appendBody add a paragraph before or after it, and markdown replaces the whole text. '
      + 'id can also be a section heading: title then renames it.',
    inputSchema: TOOL_INPUTS.edit,
    annotations: WRITE(true),
  }, (args, ctx) => write(ctx, args, {
    needsCard: true, buildOp: id => buildEditOp(id, args),
    verb: { text: 'Changed', queued: 'change', showColumn: false, extra: emptiedHint },
  }));

  server.registerTool('wahssboard_comment_card', {
    title: 'Comment on a card',
    description: 'Adds a comment to a card: status, progress and findings go here, not in the body. Adding works while the user has the card open. '
      + 'The server sets the author and the time. With commentKey it edits that comment, with deleteComment it deletes it. '
      + 'A key changes when its comment does: if the server says there is no such comment, read the card again.',
    inputSchema: TOOL_INPUTS.comment,
    annotations: WRITE(true),
  }, (args, ctx) => write(ctx, args, {
    needsCard: true, buildOp: id => buildCommentOp(id, args),
    verb: {
      text: args.deleteComment ? 'Deleted a comment on' : args.commentKey ? 'Edited a comment on' : 'Commented on',
      queued: args.deleteComment ? 'delete a comment on' : args.commentKey ? 'edit a comment on' : 'comment on',
      showColumn: false, extra: () => ({}),
    },
  }));

  server.registerTool('wahssboard_edit_checklist', {
    title: 'Change the checklist of a card',
    description: 'Adds, ticks, edits or deletes one item in the checklist of a card. Read the keys with wahssboard_show_card. '
      + 'In a chat, change a checklist only when the user asks for it. When you are doing the work on the card yourself, tick an item when it is proven done. '
      + 'Adding and ticking work while the user has the card open. A key stays the same when the item is ticked: '
      + 'if the server says there is no such item, read the card again.',
    inputSchema: TOOL_INPUTS.checklist,
    annotations: WRITE(true),
  }, (args, ctx) => write(ctx, args, {
    needsCard: true, buildOp: id => buildChecklistOp(id, args),
    verb: { text: 'Changed the checklist of', queued: 'change the checklist of', showColumn: false, extra: () => ({}) },
  }));

  server.registerTool('wahssboard_move_card', {
    title: 'Move card',
    description: 'Moves a card to a column, and if you want under a section heading or to a place. '
      + 'id can also be a section heading: without withCards it moves alone and the cards under it stay '
      + '(they end up under the heading above); withCards: true takes them along, like dragging a heading on the board. '
      + 'A heading that has cards may not take over others, with or without withCards: the move is refused, and the error says what to do instead.',
    inputSchema: TOOL_INPUTS.move,
    annotations: WRITE(false),
  }, (args, ctx) => write(ctx, args, {
    needsCard: true, buildOp: id => buildMoveOp(id, args),
    verb: { text: 'Moved', queued: 'move', showColumn: 'to', extra: emptiedHint },
  }));

  server.registerTool('wahssboard_create_header', {
    title: 'Create section heading',
    description: 'Creates a section heading in a column. Without position and index it goes last. '
      + 'With one of them it takes over the cards below it, down to the next heading, and notices says which. '
      + 'Put cards under it with section in wahssboard_create_card or wahssboard_move_card.',
    inputSchema: TOOL_INPUTS.createHeader,
    annotations: WRITE(false),
  }, (args, ctx) => write(ctx, args, {
    needsCard: false, buildOp: () => buildHeaderOp(args),
    verb: { text: 'Created the heading', queued: 'create the heading', showColumn: 'in', noun: 'The heading', extra: () => ({}) },
  }));

  server.registerTool('wahssboard_delete_header', {
    title: 'Delete section heading',
    description: 'Deletes a section heading. The cards under it stay, and end up under the heading above or at the top of the column. '
      + 'Lines under the heading in PLAN.md that the board does not show are deleted with it, and the answer says how many. '
      + 'Deletes only headings, never cards.',
    inputSchema: TOOL_INPUTS.deleteHeader,
    annotations: WRITE(true),
  }, (args, ctx) => write(ctx, args, {
    needsCard: true, headerOnly: true, buildOp: id => buildDeleteOp(id),
    noteFor: (k, written) => {
      const n = hiddenHeaderLines(k.raw);
      if (!n) return null;
      const lines = `${n} ${n === 1 ? 'line' : 'lines'} in PLAN.md that the board does not show`;
      return written ? `under the heading there were ${lines}, and they were deleted with it` : `under the heading there are ${lines}, and they are deleted with it when the change is saved`;
    },
    verb: { text: 'Deleted the heading', queued: 'delete the heading', showColumn: false, extra: emptiedHint },
  }));

  server.registerTool('wahssboard_archive_card', {
    title: 'Archive card',
    description: 'Moves a card to PLAN-ARCHIVE.md. Only when the user asks for it.',
    inputSchema: TOOL_INPUTS.archive,
    annotations: WRITE(true),
  }, (args, ctx) => write(ctx, args, {
    needsCard: true, buildOp: id => buildArchiveOp(id),
    verb: { text: 'Archived', queued: 'archive', showColumn: false, extra: emptiedHint },
  }));
}
