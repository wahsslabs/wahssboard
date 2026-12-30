import './visible-output.ts';
// Before the other modules: loads .env, which they read.
import { REGISTRY_PATH, REPO_ROOT, STATE_DIR, DIST_DIR, LAST_UI_WRITES_PATH, LAST_SERVER_WRITES_PATH } from './paths.ts';
import express from 'express';
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { loadConfig, findProject, expandPath, registerProject, saveTeam, RegistryError } from './project-registry.ts';
import { parsePlan, serializePlan, normalizeLineEndings, columnDef, PlanParseError } from './parser.ts';
import { addColumn, renameColumn, deleteColumn, firstTextLine } from './column-ops.ts';
import { readTeam } from './team.ts';
import { addMember, deleteMember, projectsOf, renameMember } from './team-ops.ts';
import type { AssignedCard, TeamOpDone, TeamOpFail } from './team-ops.ts';
import { deleteAndGive, movedText } from './team-give.ts';
import { ALLOWED_HTML_TAGS } from './html-sanitize.ts';
import { patchCardCore, takenNotice } from './patch-core.ts';
import { bypassesLock, cardToHeading, commentStamp } from './card-changes.ts';
import { applyOps, applyCheckResponse } from './apply.ts';
import { acquireLock, releaseLock, refreshLock, getLock, listLocksForProject, notePendingWriter, moveLocks, startSweeper, isActivelyRefreshed, forceRefusedMessage, ACTIVE_REFRESH_WINDOW_MS, ACTIVE_WINDOW_IS_OVERRIDDEN } from './lock.ts';
import { cardsToArchiveProtected, listSectionTitles, normalizeDoneKeep, doneKeepError, TOGGLABLE_COLUMNS, normalizeColumnId, dueCards, checkBoardLayout } from './board-rules.ts';
import { appendEvent, purgeCard, translateCardIds, writerFromReq, diffColumnMoves, readTerminalEvents, recentTerminalEvents, TERMINAL_RETENTION_DAYS } from './card-history.ts';
import { loadUiState, getUiState, applyUiPatch, renameColumnInUiState, removeColumnFromUiState } from './ui-state.ts';
import { createCardCore, createHeaderCore } from './create-card.ts';
import { repairPlanText, countIdIssues } from './repair-ids.ts';
import { stringTypeError, WRITE_FIELDS, misplacedWriteFields, unknownWriteFields, assertMtimeMode, PAUSE_HOLDER_RE } from './write-fields.ts';
import { codeFreshness } from './code-freshness.ts';
import { requestRestart, restartCommand, serverStatus } from './restart.ts';
import { createPlanFile } from './bootstrap-plan.ts';
import type { ReadVersion } from './project-file.ts';
import { ProjectFileError, assertProjectFileWritable, projectFileExists, readProjectFile, readProjectVersion, replaceProjectFile, statProjectFile } from './project-file.ts';
import { findCard, refuseSharedId, refuseSharedMove, withoutShared } from './card-lookup.ts';
import { appendCardToArchive, archivePath, writeArchive } from './archive-file.ts';
import { committed, pruneArchive, wouldLoseItsName } from './archive-prune.ts';
import { isJsonContentType } from './csrf.ts';
import { isAllowedHost } from './host-guard.ts';
import { compress } from './compress.ts';
import { createWriteQueue } from './write-queue.ts';
import { emptiedSections } from './board-hints.ts';

import type { Stats } from 'node:fs';
import type { NextFunction, Request, Response } from 'express';
import type { Project } from './project-registry.ts';
import type { Card, Column, Plan } from './parser.ts';
import type { Lock } from './lock.ts';
import type { ReqLike } from './card-history.ts';
import type { QueueEntry } from './write-queue.ts';
import type { CreateDeps } from './create-card.ts';
import type { ApplyDeps, ApplyFail, ApplyWritten } from './apply.ts';
import { errorBody, message } from './messages.ts';

// The helpers below take `ReqLike` (only the headers) where that is enough: an entry in the
// queue is executed with a made-up request that only has the client's header (`executeQueued`).

/** An active pause: when the last holder's runs out, and how many holders there are. */
export type Pause = { expiresAt: number; holders: number; };

const PORT = Number(process.env.PORT || '5004');
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error(`PORT must be a whole number from 1 to 65535 (got "${process.env.PORT}"). Nothing was started. For example: PORT=5005 wahss start`);
  process.exit(1);
}

const currentTeam = () => readTeam(loadConfig().team);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const app = express();
// The board is never shown in a frame on another page: that page could hide it under buttons of
// its own and make clicks move or delete cards. First of all, so that every answer has the
// headers.
app.use((_req, res, next) => {
  // nosniff: the policy of the page (tools/csp.ts) accepts scripts from the server, and an
  // archive that the API sends may not count as one.
  res.set({ 'Content-Security-Policy': "frame-ancestors 'none'", 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff' });
  next();
});
// The check against DNS rebinding (host-guard.ts), before everything that answers, also reading
// and static files: such a page could otherwise read the board. Never turn on `trust proxy` in
// Express: it would read X-Forwarded-Host, which the page can set.
app.use((req, res, next) => {
  if (isAllowedHost(req.headers.host)) return next();
  res.status(421).json({ error: 'the server only answers on this computer (127.0.0.1, localhost) and on its tailnet name (*.ts.net)' });
});
app.use(compress);
// Logs every 409 and 423 as a line `[conflict] {json}`. Here and not where they are sent, since
// that is in many places and the next one would be forgotten. res.json is wrapped, so that the
// cause can be read from the answer. No titles or texts are logged.
app.use((req, res, next) => {
  const json = res.json.bind(res);
  let body: any;
  res.json = (b) => { body = b; return json(b); };
  res.on('finish', () => {
    if (res.statusCode !== 409 && res.statusCode !== 423) return;
    console.log('[conflict] ' + JSON.stringify(conflictLine(req, res.statusCode, body)));
  });
  next();
});
app.use(express.json({ limit: '5mb' }));
// A body that express.json refuses, before any route. Express would answer with a page, and the
// clients take an answer that is not JSON to come from another program.
app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
  if (!(err.status >= 400 && err.status < 500) || res.headersSent) return next(err);
  if (err.type === 'entity.too.large') return res.status(413).json(message('request-too-large'));
  const what = err.type === 'entity.parse.failed' ? 'is not valid JSON' : 'cannot be read';
  res.status(err.status).json({ error: `the body of the request ${what} (${err.message}), and nothing was saved` });
});

// `kind` is what was in the way. An unknown cause is never dropped. `episode` groups new tries
// against the same obstacle: the board tries again and again during a pause, and that is one
// event.
function conflictLine(req: Request, status: number, body: any) {
  const b = body && typeof body === 'object' ? body : {};
  let kind = 'unknown';
  let episode = null;
  if (b.pause) {
    kind = 'pause';
    episode = b.pause.expiresAt ?? null;
  } else if (b.lock || b.locks || b.conflict) {
    kind = 'lock';
    episode = (b.lock ?? b.conflict ?? b.locks?.[0])?.lockId ?? null;
  } else if ('diskMtime' in b) {
    kind = 'mtime';
  }
  // `/api/team/<id>` has no project.
  const m = /^\/api\/(?!team\/)[^/]+\/([^/]+)/i.exec(req.path);
  let project = null;
  if (m) { try { project = decodeURIComponent(m[1]); } catch { project = m[1]; } }
  // Without the project in the path (POST /api/lock) it is in the body.
  else if (typeof req.body?.project === 'string') project = req.body.project;
  return {
    // Milliseconds and not an ISO string: the write path never makes a time from UTC (unit-test.ts).
    ts: Date.now(),
    status,
    method: req.method,
    path: req.path,
    project,
    actor: writerFromReq(req),
    kind,
    episode,
    wait: clientWillWait(req),
    // The CLI waits for a pause also without --wait, and says so with a header of its own.
    // `wait` is about a locked card.
    pauseWait: req.headers['x-wahss-pause-wait'] === '1',
  };
}

// The mtime after the latest write from the BOARD, for each project, whatever device it came
// from. detectWriter compares it with the file. Saved to disk, or everything would be from
// somebody unknown after a restart.
const lastUiMtime: Map<string, number> = new Map();

function loadLastUiMtime() {
  try {
    if (!existsSync(LAST_UI_WRITES_PATH)) return;
    const raw = readFileSync(LAST_UI_WRITES_PATH, 'utf8');
    const obj = JSON.parse(raw);
    for (const [name, mtime] of Object.entries(obj)) {
      if (typeof mtime === 'number') lastUiMtime.set(name, mtime);
    }
  } catch (e) {
    console.warn('[lastUiMtime] could not read the state:', e.message);
  }
}

function persistLastUiMtime() {
  try {
    if (!existsSync(STATE_DIR)) mkdirSync(STATE_DIR, { recursive: true });
    const obj = Object.fromEntries(lastUiMtime.entries());
    // A temporary file and a rename, so that a crash does not leave broken JSON.
    const tmpPath = LAST_UI_WRITES_PATH + '.tmp';
    writeFileSync(tmpPath, JSON.stringify(obj, null, 2), 'utf8');
    renameSync(tmpPath, LAST_UI_WRITES_PATH);
  } catch (e) {
    console.warn('[lastUiMtime] could not save the state:', e.message);
  }
}

// The mtime after the latest write through the SERVER, whoever made it. `lastUiMtime` answers
// "was it the board?", this one "did it go through the server at all?". A hook can use it to
// find changes that were made directly in the file.
//
// Only for PLAN.md: the archive is written so seldom that a change from git would look like a
// write past the server for a long time.
const lastServerMtime: Map<string, number> = new Map();

function loadLastServerMtime() {
  try {
    if (!existsSync(LAST_SERVER_WRITES_PATH)) return;
    const raw = readFileSync(LAST_SERVER_WRITES_PATH, 'utf8');
    const obj = JSON.parse(raw);
    for (const [name, mtime] of Object.entries(obj)) {
      if (typeof mtime === 'number') lastServerMtime.set(name, mtime);
    }
  } catch (e) {
    console.warn('[lastServerMtime] could not read the state:', e.message);
  }
}

function persistLastServerMtime() {
  try {
    if (!existsSync(STATE_DIR)) mkdirSync(STATE_DIR, { recursive: true });
    const obj = Object.fromEntries(lastServerMtime.entries());
    const tmpPath = LAST_SERVER_WRITES_PATH + '.tmp';
    writeFileSync(tmpPath, JSON.stringify(obj, null, 2), 'utf8');
    renameSync(tmpPath, LAST_SERVER_WRITES_PATH);
  } catch (e) {
    console.warn('[lastServerMtime] could not save the state:', e.message);
  }
}

// The CLI, also when a person wrote a comment with it (`terminal`, card-history.ts).
function isCliClient(req: ReqLike) {
  const client = req?.headers?.['x-wahss-client'];
  return client === 'cli' || client === 'terminal';
}

// The error for an mtime of the wrong type, or null. A wrong one would turn off the PROTECTION:
// with an ISO string the comparison is NaN, `NaN > 1` is false, and the write goes over
// somebody else's.
function mtimeTypeError(v: any): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    const type = Array.isArray(v) ? 'array' : typeof v;
    return `mtime must be a number of milliseconds (got ${type})`;
  }
  return null;
}

// The 409 check. `false` = the answer has been sent, and the caller must return.
function mtimeGate(req: ReqLike, res: Response, stat: Stats, body: Record<string, any>) {
  const problem = mtimeTypeError(body.mtime);
  if (problem) { res.status(400).json({ error: problem }); return false; }
  if (!isCliClient(req) && body.mtime && Math.abs(stat.mtimeMs - body.mtime) > 1) {
    res.status(409).json({ ...message('file-changed'), diskMtime: stat.mtimeMs });
    return false;
  }
  return true;
}

// Is it an agent, that is somebody else than the person at the board? Not the same question as
// `isCliClient`, which decides who is exempt from the mtime check and gets unknown fields
// refused. Using this one for that would take the mtime protection from agents that do send it.
//
// DEFINED by writerFromReq, not a list of its own: a new client in CLIENT_WRITERS is then an
// agent here too.
function isAgentClient(req: ReqLike) {
  return writerFromReq(req) !== 'me';
}

function markUiWrite(projectName: string, mtimeMs: number, req: ReqLike) {
  // An agent's write is not marked, or detectWriter would say that the person at the board made it.
  if (isAgentClient(req)) return;
  lastUiMtime.set(projectName, mtimeMs);
  persistLastUiMtime();
}

function detectWriter(projectName: string, diskMtime: number) {
  const matches = (mtime: number | undefined) => mtime !== undefined && Math.abs(diskMtime - mtime) < 100;
  if (matches(lastUiMtime.get(projectName))) return 'me';
  // The server wrote the file last, and it was not the board: an agent.
  if (matches(lastServerMtime.get(projectName))) return 'code';
  // Somebody else changed it: an editor, git, or a file that the server has never written.
  return 'unknown';
}

loadLastUiMtime();
loadLastServerMtime();

loadUiState();

startSweeper();

// --force only gets past an ABANDONED lock, see lock.ts. Both checkCardLocked and withAutoLock
// ask, since the first runs before the automatic lock is taken.
function wantsForce(req: ReqLike) {
  const force = req.headers['x-wahss-force'];
  return force === '1';
}

// The lock when --force was asked for against an active holder (the request then gets 423),
// otherwise null. Shared by checkCardLocked and withAutoLock, since --force gets past the lock
// in both.
function forceBlockedByActiveHolder(req: ReqLike, projectName: string, cardId: string) {
  if (!wantsForce(req)) return null;
  const headerLockId = req.headers['x-wahss-lock-id'] || null;
  const lock = getLock({ project: projectName, cardId, exemptLockId: headerLockId });
  return isActivelyRefreshed(lock) ? lock : null;
}

// The WHOLE body of a 423, so that every write says the same. A refused --force must not look
// like an ordinary lock, or the next try would be --force again.
function lockConflictBody(req: ReqLike, lock: Lock | null) {
  if (!(wantsForce(req) && isActivelyRefreshed(lock))) {
    return { ...message('card-locked'), lock, forceRefused: false };
  }
  return {
    ...forceRefusedMessage(lock?.locker),
    lock,
    forceRefused: true,
  };
}

// The client says that it will wait for the lock (`wahss --wait`). The server cannot know that.
function clientWillWait(req: ReqLike) {
  const wait = req.headers['x-wahss-wait'];
  return wait === '1';
}

// `pendingWriter` makes the open card say that another client wants to write. Only when
// somebody really waits: after a refused --force nobody does, unless the client also waits
// (`--force --wait`), and only the client knows that. ONE answer for every write. apply.ts
// builds its own answer and gets this function through deps.
function shouldNotePendingWriter(req: ReqLike, lock: Lock | null) {
  return !lockConflictBody(req, lock).forceRefused || clientWillWait(req);
}

// The 423 for a locked card.
function respondLocked(req: Request, res: Response, projectName: string, cardId: string, lock: Lock, extra?: Record<string, unknown>) {
  const body = lockConflictBody(req, lock);
  if (shouldNotePendingWriter(req, lock)) {
    notePendingWriter({
      project: projectName,
      cardId,
      req,
      reason: req.method,
    });
  }
  return res.status(423).json(extra ? { ...body, ...extra } : body);
}

function checkCardLocked(req: ReqLike, projectName: string, cardId: string): Lock | null {
  const blockedForce = forceBlockedByActiveHolder(req, projectName, cardId);
  if (blockedForce) return blockedForce;
  if (wantsForce(req)) return null;
  const headerLockId = req.headers['x-wahss-lock-id'] || null;
  return getLock({ project: projectName, cardId, exemptLockId: headerLockId });
}

// Lists the columns there are, since they differ between projects, and says how an optional one
// is added.
function columnNotFoundMsg(projName: string, requestedCol: string, parsed: Plan) {
  const avail = parsed.columns.map(c => c.id).join(', ');
  return message(TOGGLABLE_COLUMNS.has(requestedCol) ? 'column-unknown-optional' : 'column-unknown',
    { column: requestedCol, project: projName, columns: avail });
}

// Refuses fields that the endpoint does not know. Express ignores them, and a new CLI against
// an old server would then get "it worked" for something that was not done (write-fields.ts).
//
// All unknown fields only for the CLI, which always runs the newest code. The board is exempt on
// purpose: a tab can have an older bundle, and a field that was removed would break it. A field
// that belongs to another endpoint is refused for everybody (misplacedWriteFields).
//
// Returns true when the answer has been sent, and the caller must return.
function rejectUnknownFields(req: Request, res: Response, endpoint: string) {
  const misplaced = misplacedWriteFields(endpoint, req.body);
  if (misplaced.length) {
    const text = ['body', 'markdown', 'appendBody', 'prependBody'].some(f => misplaced.includes(f)) && WRITE_FIELDS[endpoint].includes('description');
    res.status(400).json({
      error: `${endpoint} does not use ${misplaced.join(', ')}. Nothing was saved.${text ? ' Send the text as description.' : ''} It takes: ${WRITE_FIELDS[endpoint].join(', ') || 'no fields'}`,
      unknownFields: misplaced,
      endpoint,
    });
    return true;
  }
  if (!isCliClient(req)) return false;
  const unknown = unknownWriteFields(endpoint, req.body);
  if (unknown.length === 0) return false;
  // The message MUST name both causes: if the field is missing in write-fields.ts, a restart
  // does not help.
  res.status(400).json({
    error: `unknown field in the request: ${unknown.join(', ')} (${endpoint}). `
      + `Either the server is older than the CLI: restart it with ${restartCommand()}. `
      + 'Or the field is missing in server/write-fields.ts, if the error is still there after that',
    unknownFields: unknown,
    endpoint,
  });
  return true;
}

// Lists the headings there are, so that the next try is not a guess.
function sectionNotFoundMsg(sectionName: string, columnId: string, cards: { isHeader: boolean; title: string; }[]) {
  const titles = listSectionTitles(cards);
  return titles.length
    ? `there is no section heading "${sectionName}" in ${columnId}. Headings there: ${titles.map(t => `"${t}"`).join(', ')}`
    : `there is no section heading "${sectionName}". The column ${columnId} has no headings`;
}

// A short lock around the write of a client that has not locked the card itself, so that two
// clients do not write the same card at the same time.
//
//   1. X-Wahss-Lock-Id: the client has a lock (checkCardLocked let it through). Just run.
//   2. X-Wahss-Force: run without a lock.
//   3. Otherwise lock, run and release, also when the handler throws. 423 on a conflict.
async function withAutoLock(req: Request, res: Response, projectName: string, cardId: string, fn: () => unknown) {
  const headerLockId = req.headers['x-wahss-lock-id'] || null;
  if (headerLockId) {
    return fn();
  }
  if (wantsForce(req)) {
    // Cannot happen today, since every caller runs checkCardLocked first. It is here for a new
    // handler that forgets to. The tests do not cover it.
    const blocked = forceBlockedByActiveHolder(req, projectName, cardId);
    if (blocked) {
      return respondLocked(req, res, projectName, cardId, blocked, { conflict: blocked });
    }
    return fn();
  }
  const result = acquireLock({
    project: projectName,
    cardId,
    locker: 'cli-auto',
    reason: `${req.method} ${req.originalUrl}`,
    ttlSeconds: 5,
  });
  if (!result.ok) {
    // Another kind of holder (the board, `wahss begin`) took the lock after checkCardLocked.
    // Two automatic locks do not conflict here, since they have the same locker. A refused
    // --force never gets here, so somebody really waits. A code of its own, since it is not the
    // same as `card-locked`.
    notePendingWriter({ project: projectName, cardId, req, reason: req.method });
    return res.status(423).json({
      ...message('card-just-locked'),
      conflict: result.conflict,
    });
  }
  try {
    return await fn();
  } finally {
    releaseLock({ lockId: result.lock.lockId });
  }
}

const router = express.Router();

// ──────────────────────────────────────────────────────────────────────
// Pauses. The commit hook of a project pauses the writes to its PLAN.md and archive while it
// runs, so that nothing is written in the middle of a commit.
//
// In memory and with a TTL, like the locks: a hook that is interrupted never releases its
// pause. The TTL must cover the LONGEST time that the hook can take, so the default is
// generous, and the maximum still ends a pause that was left behind.
//
// Every pause has a HOLDER. Two commits can run at the same time in the same project
// (worktrees), and the first one that is done must not open the writes for the other. The
// project is paused as long as any holder is active. A holder that pauses again extends its
// own. A restart releases all pauses.
//
// Every write gets 423, except `POST /api/apply/:project` with `X-Wahss-Defer: 1`, which is
// tested, queued with 202 and executed when the pause is RELEASED (write-queue.ts).
//
// An EPISODE lasts from when the project is paused until its last holder is gone. If any holder
// ran out instead of being released, the queued changes are never executed, since the commit
// may still be going on: they fail in the same synchronous step as the episode ends, before
// anything can execute them (`endEpisode`).
//
// The queue is on disk but the pauses in memory, so nothing in the queue is executed after a
// restart. Do not restart while a project is paused.
const PAUSE_DEFAULT_TTL_S = 600;
const PAUSE_MAX_TTL_S = 1800;
const pauses: Map<string, Map<string, number>> = new Map(); // name of the project → Map(holder → expiresAt)
// Projects where a holder ran out during the present episode.
const expiredInEpisode: Set<string> = new Set();

// Logs what happens to a pause as `[pause] {json}`, to show why one was never released. Only
// the start of the holder's id: the whole id is the key that releases the pause.
function logPause(event: string, project: string, fields: Record<string, unknown>) {
  console.log('[pause] ' + JSON.stringify({ ts: Date.now(), event, project, ...fields }));
}
function holderPrefix(holder: unknown) {
  return String(holder).slice(0, 8);
}
const seconds = (ms: number) => Math.round(ms / 1000);

function activePause(projectName: string): Pause | null {
  const holders = pauses.get(projectName);
  if (!holders) return null;
  const now = Date.now();
  // A pause that ran out is found here, at the next call. There is no timer, so the line says
  // how long ago it was (`sinceS`).
  for (const [h, t] of holders) {
    if (t <= now) {
      holders.delete(h);
      logPause('expired', projectName, { holder: holderPrefix(h), sinceS: seconds(now - t), holders: holders.size });
      expiredInEpisode.add(projectName);
    }
  }
  if (holders.size === 0) { pauses.delete(projectName); endEpisode(projectName); return null; }
  return { expiresAt: Math.max(...holders.values()), holders: holders.size };
}

// The last holder is gone. If any ran out, the queued changes are never executed (see above).
// Called everywhere `pauses` is emptied for a project, and always before the queue is executed.
function endEpisode(projectName: string) {
  if (expiredInEpisode.delete(projectName)) writeQueue.failExpired(projectName);
}

// The 423 for a write during a pause, always with the same `pause`.
function pauseBody(proj: Project, p: Pause, extra?: Record<string, unknown>) {
  return {
    ...message('project-paused', { project: proj.name }),
    pause: { project: proj.name, expiresAt: p.expiresAt },
    ...extra,
  };
}

// HH:MM in the server's local time.
function clockTime(ms: number) {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// ──────────────────────────────────────────────────────────────────────
// The queue (write-queue.ts). The PORT is in the name of the file: a second server with the
// same state folder would otherwise, when it starts, make the queued changes of the first one
// fail.
const WRITE_QUEUE_PATH = resolve(STATE_DIR, `write-queue-${PORT}.json`);
// For tests. Only digits are accepted, and the server warns about it at start.
const QUEUE_TICK_IS_OVERRIDDEN = /^\d+$/.test(process.env.WAHSS_QUEUE_TICK_MS || '');
const QUEUE_TICK_MS = QUEUE_TICK_IS_OVERRIDDEN ? Number(process.env.WAHSS_QUEUE_TICK_MS) : 500;

function logQueue(event: string, fields: Record<string, unknown>) {
  console.log('[queue] ' + JSON.stringify({ ts: Date.now(), event, ...fields }));
}

// Executes a queued change with the same dependencies as the route. The made-up request only
// has the headers that say who the client is, so that the writer is right. A lock id, force or
// mtime is refused when the change is queued (`enqueueApply`).
function executeQueued(entry: QueueEntry, attempt = 1): ApplyFail | ApplyWritten {
  const proj = findProject(entry.project);
  if (!proj) return { ok: false, status: 404, ...message('project-unknown') };
  const path = expandPath(proj.path);
  const headers = {
    ...(entry.client === undefined ? {} : { 'x-wahss-client': entry.client }),
    ...(entry.agent === undefined ? {} : { 'x-wahss-agent': entry.agent }),
  };
  const req = { method: 'POST', headers };
  try {
    if (!projectFileExists(path)) return { ok: false, status: 404, ...message('plan-missing') };
    return applyOps({ path, projectName: proj.name, team: currentTeam(), ops: entry.ops, req, deps: applyDeps, now: new Date(entry.enqueuedAt) });
  } catch (e) {
    // Somebody saved the file meanwhile, and nothing was saved here. Nobody waits for the answer
    // who could send the change again.
    if (e instanceof ProjectFileError && e.coded.code === 'file-changed' && attempt < 3) return executeQueued(entry, attempt + 1);
    // The file is checked before anything is written, so we know that nothing was saved.
    if (e instanceof ProjectFileError) return { ok: false, status: e.status, ...e.coded };
    throw e;
  }
}

const writeQueue = createWriteQueue({
  statePath: WRITE_QUEUE_PATH,
  isPaused: (name) => Boolean(activePause(name)),
  execute: executeQueued,
  log: logQueue,
});
// The queue is loaded when the port has been taken (app.listen), not here: a second start on
// the same port would otherwise rewrite the queue of the running server.

// The CSRF check (csrf.ts): every POST must have Content-Type: application/json. There is no
// login, so what stops a page on another site is that the browser asks first (a preflight)
// before it sends JSON, and the server never says yes. PUT, PATCH and DELETE always have a
// preflight.
//
// It reads the HEADER and not the body: req.is() gives null without a body. It is before all
// routes and does not look at the path, so a new route is covered without anybody thinking of
// it.
router.use((req, res, next) => {
  if (req.method !== 'POST' || isJsonContentType(req.headers['content-type'])) return next();
  return res.status(415).json({ error: 'a POST must have Content-Type: application/json' });
});

// The check for pauses, before every route. While the project is paused no write to
// `/api/<resource>/<project>…` reaches a route: it gets 423, or is queued. It does not list the
// routes that write, so a new one is covered without anybody thinking of it. Only the pause
// itself is exempt, and the people and agents, who are not in a project: `/api/team/codex` is not
// the project "codex". Removing somebody can write in every project, and team-give.ts then checks the
// pause and the queue of each. Reading always works. The paths of the locks have a lock id and never a
// project.
//
// When the project is NOT paused, the queue is executed before the request goes on, so that a
// queued change is always written before a newer one. `drain` is only false here when the state
// could not be saved. The request is then refused with 503.
//
// Case does not matter in the paths, since it does not in Express: `/API/cards/X` would
// otherwise get past the pause.
const PAUSE_EXEMPT_RESOURCES = new Set(['pause', 'team']);
const DEFERRABLE_PATH_RE = /^\/api\/apply\/[^/]+\/?$/i;
function wantsDefer(req: ReqLike) {
  return req.headers['x-wahss-defer'] === '1';
}
router.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  const m = /^\/api\/([^/]+)\/([^/]+)/i.exec(req.path);
  if (!m || PAUSE_EXEMPT_RESOURCES.has(m[1].toLowerCase())) return next();
  let name;
  try { name = decodeURIComponent(m[2]); } catch { return next(); }
  const proj = findProject(name);
  if (!proj) return next();
  const p = activePause(proj.name);
  if (!p) {
    if (writeQueue.drain(proj.name)) return next();
    return res.status(503).json({
      ...message('queue-not-saved', { project: proj.name }),
      queue: writeQueue.summary(proj.name),
    });
  }
  if (req.method === 'POST' && wantsDefer(req) && DEFERRABLE_PATH_RE.test(req.path)) {
    return enqueueApply(req, res, proj, p);
  }
  return res.status(423).json(pauseBody(proj, p));
});

// Queues a batch during a pause. The request never reaches its route, so everything that the
// route would refuse is refused here with the same error.
function enqueueApply(req: Request, res: Response, proj: Project, p: Pause) {
  // (1) What the route checks first.
  const pro = applyPrologue(req, res, proj.name);
  if (!pro) return;
  const body = req.body || {};
  // (2) What only means something right now cannot be queued, and dropping it would silently
  // change what was asked for.
  //
  // A test (`check: true`) is never queued: what is queued is WRITTEN. It has an answer of its
  // own, since the advice below, to send it without the field, would then write the batch.
  if (pro.check) {
    return res.status(400).json({
      error: `a check cannot be queued: ${proj.name} is committing, and what is queued is written when the pause ends. `
        + `Nothing was saved or queued. Check again after ${clockTime(p.expiresAt)}, or without X-Wahss-Defer`,
    });
  }
  const momentary = [];
  if (body.mtime !== undefined && body.mtime !== null) momentary.push('mtime');
  if (req.headers['x-wahss-lock-id']) momentary.push('X-Wahss-Lock-Id');
  if (wantsForce(req)) momentary.push('X-Wahss-Force');
  if (momentary.length) {
    return res.status(400).json({
      error: `X-Wahss-Defer cannot be combined with ${momentary.join(', ')}, which only means something right now. `
        + 'Send the change without it, or wait until the pause is over',
    });
  }
  // (3) A test run: errors in the content, unknown ids and locked cards are refused now. During
  // a commit the file can be an older version, so an error that depends on what is in the file
  // (`notFound`) says so, and the client must not create the card again. Other errors do not go
  // away by waiting.
  const tested = applyOps({ path: pro.path, projectName: proj.name, team: currentTeam(), ops: body.ops, req, deps: applyDeps, dryRun: true });
  if (!tested.ok) {
    if (tested.notFound) {
      tested.error = `${tested.error}. The project is committing, and the file may be an older version meanwhile. `
        + `Try again after ${clockTime(p.expiresAt)}, and do not create the card again`;
    }
    return sendApplyFailure(res, tested);
  }
  // (4) Queue it. A full queue or a failed save gives 423, as without a queue.
  const q = writeQueue.enqueue({
    project: proj.name, client: req.headers['x-wahss-client'], agent: req.headers['x-wahss-agent'], ops: body.ops, pauseExpiresAt: p.expiresAt,
  });
  if (!q.ok) {
    return res.status(423).json(pauseBody(proj, p, q.full
      ? { queueFull: true, error: `${proj.name} is committing and the queue is full. Try again after ${clockTime(p.expiresAt)}` }
      : { queueError: true }));
  }
  // The notices of the test run go along, or whoever queued the change would never see them.
  return res.status(202).json({
    project: proj.name,
    queued: true,
    queueId: q.entry.id,
    pause: { project: proj.name, expiresAt: p.expiresAt },
    ...(tested.notices && tested.notices.length ? { notices: tested.notices } : {}),
  });
}

// The state of the queue. Only reads: it does not execute anything.
router.get('/api/queue/:project', (req, res) => {
  const proj = findProject(req.params.project);
  if (!proj) return res.status(404).json({ ...message('project-unknown') });
  const p = activePause(proj.name);
  res.json({
    project: proj.name,
    paused: Boolean(p),
    expiresAt: p ? p.expiresAt : null,
    queue: writeQueue.summary(proj.name),
    entries: writeQueue.list(proj.name),
  });
});

router.get('/api/pause/:project', (req, res) => {
  const proj = findProject(req.params.project);
  if (!proj) return res.status(404).json({ ...message('project-unknown') });
  const p = activePause(proj.name);
  res.json({ project: proj.name, paused: Boolean(p), expiresAt: p ? p.expiresAt : null, holders: p ? p.holders : 0 });
});

router.post('/api/pause/:project', (req, res) => {
  if (rejectUnknownFields(req, res, 'pause.create')) return;
  const proj = findProject(req.params.project);
  if (!proj) return res.status(404).json({ ...message('project-unknown') });
  const body = req.body || {};
  let ttl = PAUSE_DEFAULT_TTL_S;
  if (body.ttlSeconds !== undefined) {
    if (!Number.isInteger(body.ttlSeconds) || body.ttlSeconds < 1 || body.ttlSeconds > PAUSE_MAX_TTL_S) {
      return res.status(400).json({ error: `ttlSeconds must be a whole number from 1 to ${PAUSE_MAX_TTL_S} (got ${JSON.stringify(body.ttlSeconds)})` });
    }
    ttl = body.ttlSeconds;
  }
  if (body.holder !== undefined && (typeof body.holder !== 'string' || !PAUSE_HOLDER_RE.test(body.holder))) {
    return res.status(400).json({ error: 'holder must be 8 to 64 characters [A-Za-z0-9_-]' });
  }
  const holder = body.holder || randomBytes(12).toString('hex');
  activePause(proj.name); // remove holders that have run out first
  const holders = pauses.get(proj.name) || new Map();
  const previous = holders.get(holder);
  holders.set(holder, Math.max(previous || 0, Date.now() + ttl * 1000));
  pauses.set(proj.name, holders);
  const p = activePause(proj.name);
  if (!p) throw new Error('the pause is missing right after it was set');
  logPause(previous ? 'extended' : 'set', proj.name, {
    holder: holderPrefix(holder), ttlS: ttl, leftS: seconds(holders.get(holder) - Date.now()), holders: p.holders,
  });
  res.json({ project: proj.name, paused: true, holder, expiresAt: p.expiresAt, holders: p.holders, extended: Boolean(previous) });
});

// Releases ONE holder. The project stays paused as long as there is another. Without a holder
// all of them are released: a way out for a person (`wahss resume --all`), never for a hook.
router.delete('/api/pause/:project/:holder', (req, res) => {
  const proj = findProject(req.params.project);
  if (!proj) return res.status(404).json({ ...message('project-unknown') });
  const holders = pauses.get(proj.name);
  // Read before the release: leftS < 0 means that the pause had already run out.
  const t = holders?.get(req.params.holder) ?? 0;
  const released = Boolean(holders && holders.delete(req.params.holder));
  const p = activePause(proj.name);
  logPause(released ? 'released' : 'unknown holder', proj.name, {
    holder: holderPrefix(req.params.holder), ...(released ? { leftS: seconds(t - Date.now()) } : {}), holders: p ? p.holders : 0,
  });
  res.json({ project: proj.name, paused: Boolean(p), released, holders: p ? p.holders : 0 });
});

router.delete('/api/pause/:project', (req, res) => {
  const proj = findProject(req.params.project);
  if (!proj) return res.status(404).json({ ...message('project-unknown') });
  const before = activePause(proj.name);
  const released = Boolean(before);
  pauses.delete(proj.name);
  endEpisode(proj.name);
  logPause('released all', proj.name, { holders: before ? before.holders : 0 });
  res.json({ project: proj.name, paused: false, released, holders: 0 });
});

// ──────────────────────────────────────────────────────────────────────
// Locks on single cards (lock.ts), taken by the board and by `wahss begin`.

// A time that is not a number would be dropped, and the lock would last 30 seconds without a word.
function rejectTtl(ttl: unknown, res: Response) {
  if (ttl === undefined || (typeof ttl === 'number' && ttl > 0)) return false;
  res.status(400).json({ error: `ttlSeconds must be a number above 0 (got ${JSON.stringify(ttl)})` });
  return true;
}

router.post('/api/lock', (req, res) => {
  if (rejectUnknownFields(req, res, 'lock.create')) return;
  const body = req.body || {};
  if (rejectTtl(body.ttlSeconds, res)) return;
  const project = String(body.project || '');
  const cardId = String(body.cardId || '');
  if (!project || !cardId) {
    return res.status(400).json({ error: 'project and cardId are missing' });
  }
  // A lock on a card that does not exist would protect nothing and seem to work.
  const proj = findProject(project);
  if (!proj) return res.status(404).json(message('project-unknown'));
  const path = expandPath(proj.path);
  // If the plan cannot be read right now, because a commit or an editor is writing it, the lock
  // is given anyway: the board asks only once, when the card is opened. Every write checks the
  // file.
  let plan: Plan | null = null;
  try { plan = parsePlan(readProjectFile(path)); } catch { /* the lock is given */ }
  if (plan && !findCard(plan, cardId).foundCard) {
    return res.status(404).json(message('card-unknown', { id: cardId }));
  }
  const result = acquireLock({
    project,
    cardId,
    locker: body.locker ? String(body.locker) : 'cli',
    reason: body.reason ? String(body.reason) : '',
    ttlSeconds: body.ttlSeconds,
  });
  if (!result.ok) {
    return res.status(423).json({
      ...message('card-locked'),
      conflict: result.conflict,
    });
  }
  return res.json({ lock: result.lock });
});

router.delete('/api/lock/:lockId', (req, res) => {
  const lockId = req.params.lockId;
  const result = releaseLock({ lockId });
  return res.json(result);
});

// Gives a lock a new TTL and keeps its id. One that has run out gives 404, and must be taken again.
router.put('/api/lock/:lockId/refresh', (req, res) => {
  if (rejectUnknownFields(req, res, 'lock.refresh')) return;
  const lockId = req.params.lockId;
  const body = req.body || {};
  if (rejectTtl(body.ttlSeconds, res)) return;
  const result = refreshLock({ lockId, ttlSeconds: body.ttlSeconds });
  if (!result.ok) {
    return res.status(404).json({ error: 'no-such-lock' });
  }
  return res.json({ lock: result.lock });
});

router.get('/api/locks/:project', (req, res) => {
  const proj = findProject(req.params.project);
  if (!proj) return res.status(404).json({ ...message('project-unknown') });
  return res.json({ locks: listLocksForProject(proj.name) });
});

router.get('/api/projects', (_req, res) => {
  const cfg = loadConfig();
  const out = cfg.projects.map(p => {
    const path = expandPath(p.path);
    // A plan that may not be read exists: the board says why when it is opened.
    let ok = true;
    try { ok = projectFileExists(path); } catch { /* ProjectFileError */ }
    let counts = null;
    // null = could not be counted (no file, or an error in it), 0 = nothing is due. The
    // difference matters: a project that cannot be read must not look as if nothing is due.
    let due = null;
    if (ok) {
      try {
        const raw = readProjectFile(path);
        const parsed = parsePlan(raw);
        counts = Object.fromEntries(parsed.columns.map(c => [c.id, c.cards.filter(card => !card.isHeader).length]));
        due = dueCards(parsed.columns).length;
      } catch {
        // ignore
      }
    }
    return {
      name: p.name,
      color: p.color || null,
      exists: ok,
      counts,
      due,
      path,
      // The mtime of the latest write through the server, or `null` if it has never written the
      // file, which means "unknown" and not "changed by somebody else".
      serverMtime: ok ? (lastServerMtime.get(p.name) ?? null) : null
    };
  });
  // writeFields: the fields that each write endpoint knows, the same constant as the server
  // refuses by. The CLI reads this before every write anyway, so it can stop BEFORE it sends a
  // field that the server does not know.
  //
  // allowedHtmlTags: the set that the sanitizing uses, so that no client needs a copy of it.
  //
  // restartCommand: how this very server is restarted.
  res.json({ projects: out, team: readTeam(cfg.team), restartCommand: restartCommand(), writeFields: WRITE_FIELDS, allowedHtmlTags: ALLOWED_HTML_TAGS });
});

// Adds a folder as a project (`wahss init`, project-registry.ts). Only the server writes the
// project list. The request chooses a path on the disk, so it must NEVER become an MCP tool:
// the remote server would then reach it.
router.post('/api/projects', (req, res) => {
  if (rejectUnknownFields(req, res, 'projects.create')) return;
  const body = req.body || {};
  const r = registerProject(body.dir, body.name);
  if (!r.ok) return res.status(r.status).json({ error: r.error, path: r.path });
  // Only after the project list: finishWrite writes last-server-writes.json, and with that file
  // but no list loadConfig answers 503. If it was interrupted in between on a new computer, the
  // server would be stuck.
  if (r.created) finishWrite(r.path, r.project, req);
  console.log(`Project added: ${r.project} (${r.path}${r.created ? ', PLAN.md created' : ''})`);
  res.status(201).json({ project: r.project, path: r.path, created: r.created, ...(r.created ? {} : planNotes(r.path)) });
});

// What in an existing PLAN.md the board does not show as cards: text directly under a column
// heading, and a `###` without text, which is a section heading. `wahss init` says how many, so
// that nobody thinks that something disappeared. `repair` is the same count as in GET
// /api/board: some changes to those cards are refused until they have an id. Hints and never an
// error, since the project has been added.
function planNotes(planPath: string): { notes?: { columnsWithText: number; sectionHeadings: number; doneCards?: number; doneKeep?: number; }; repair?: { idIssues: number; }; } {
  try {
    const parsed = parsePlan(readProjectFile(planPath));
    const { columns } = parsed;
    const doneCards = columns.find(c => c.id === 'done')?.cards.filter(c => !c.isHeader).length ?? 0;
    return {
      notes: {
        columnsWithText: columns.filter(c => firstTextLine(c.preamble) !== null).length,
        sectionHeadings: columns.flatMap(c => c.cards).filter(c => c.isHeader).length,
        // The next change moves the rest to the archive (autoArchiveOverflow).
        ...(doneCards > doneKeep() ? { doneCards, doneKeep: doneKeep() } : {}),
      },
      repair: { idIssues: countIdIssues(parsed) },
    };
  } catch {
    return {};
  }
}

// ──────────────────────────────────────────────────────────────────────
// The settings of the board, shared between devices (ui-state.ts).

router.get('/api/ui-state', (_req, res) => {
  res.json(getUiState());
});

router.put('/api/ui-state', (req, res) => {
  if (rejectUnknownFields(req, res, 'ui-state.put')) return;
  const body = req.body || {};
  const patch = body.patch && typeof body.patch === 'object' ? body.patch : {};
  // doneKeep decides what is archived in every project, so a wrong value is refused.
  const invalidDoneKeep = doneKeepError(patch);
  if (invalidDoneKeep) return res.status(400).json(invalidDoneKeep);
  const next = applyUiPatch(patch);
  res.json(next);
});

// Restart from the board (restart.ts).
const restartOpts = () => ({ env: process.env, repoRoot: REPO_ROOT });

router.post('/api/restart', (req, res) => {
  const d = requestRestart(restartOpts());
  if (!d.ok) return res.status(d.status).json({ ...errorBody(d), reason: d.reason });
  console.log('Restart requested from the board. Restarting in 1 s.');
  res.status(202).json({ scheduled: true, bootedAtMs: codeFreshness().bootedAtMs });
});

router.get('/api/board/:project', (req, res) => {
  const proj = findProject(req.params.project);
  if (!proj) return res.status(404).json({ ...message('project-unknown') });
  const path = expandPath(proj.path);
  if (!projectFileExists(path)) return res.status(404).json({ ...message('plan-missing'), path });
  const raw = readProjectFile(path);
  const parsed = parsePlan(raw);
  const stat = statProjectFile(path);
  const columns = columnsToJson(parsed.columns);
  res.json({
    project: proj.name,
    color: proj.color,
    path,
    mtime: stat.mtimeMs,
    writer: detectWriter(proj.name, stat.mtimeMs),
    locks: listLocksForProject(proj.name),
    togglableColumns: togglableColumnsList(),
    // Cards that are due, in the SERVER's local time. The CLI and the board both read it here,
    // so they never disagree.
    due: dueCards(columns),
    // Cards that were archived or deleted lately, so that a client that misses one sees why.
    // More of the history: GET /api/history/:project.
    recentTerminalEvents: recentTerminalEvents(proj.name),
    // Does the server run older code than the disk (code-freshness.ts), and may the board
    // restart it (restart.ts)? About the server and not the project, but the board asks for
    // this answer often.
    server: serverStatus(restartOpts()),
    // How many cards and headings have a missing, broken or repeated Id. The board OFFERS to
    // repair them, and never does it by itself.
    repair: { idIssues: countIdIssues(parsed) },
    // How many changes are queued, and which failed.
    queue: writeQueue.summary(proj.name),
    // Who can take a card, the same in every project (team.ts). The board has the usual names of
    // the built-in ones (src/lib/team.ts).
    team: currentTeam(),
    columns
  });
});

// Cards that were archived or deleted (`wahss history`), after `?since=ISO` if it is given.
router.get('/api/history/:project', (req, res) => {
  const proj = findProject(req.params.project);
  if (!proj) return res.status(404).json({ ...message('project-unknown') });
  const since: any = req.query.since;
  if (since !== undefined && Number.isNaN(Date.parse(since))) {
    return res.status(400).json({ error: `since is not a date: "${since}". Write it as an ISO date` });
  }
  res.json({
    project: proj.name,
    retentionDays: TERMINAL_RETENTION_DAYS,
    events: readTerminalEvents({ project: proj.name, sinceIso: since }),
  });
});

router.put('/api/board/:project', (req, res) => {
  if (rejectUnknownFields(req, res, 'board.put')) return;
  const proj = findProject(req.params.project);
  if (!proj) return res.status(404).json({ ...message('project-unknown') });
  const path = expandPath(proj.path);
  if (!projectFileExists(path)) return res.status(404).json({ ...message('plan-missing'), path });

  const { columns, mtime } = req.body || {};
  if (!Array.isArray(columns)) return res.status(400).json({ error: 'columns must be a list' });

  // Compares mtime with the disk. Not mtimeGate, which exempts the CLI: this writes the WHOLE
  // layout, and nobody is exempt.
  const was = planVersion(res, path);
  if (!was) return;
  const { stat } = was;
  const mtimeError = mtimeTypeError(mtime);
  if (mtimeError) return res.status(400).json({ error: mtimeError });
  if (mtime && Math.abs(stat.mtimeMs - mtime) > 1) {
    return res.status(409).json({ ...message('file-changed'), diskMtime: stat.mtimeMs });
  }

  const original = was.text;
  const parsed = parsePlan(original);

  // Every card exactly once and no unknown columns (board-rules.ts). AFTER the comparison of
  // mtime: a client with an old picture must get 409 and read again, not an error about a
  // missing card. What is written is the checked layout.
  const layoutCheck = checkBoardLayout(parsed.columns, columns);
  if (!layoutCheck.ok) return res.status(400).json(errorBody(layoutCheck));
  const layout = layoutCheck.layout;
  const shared = refuseSharedMove(parsed, layout);
  if (shared) return res.status(409).json(shared);

  const out = serializePlan(parsed, layout);
  const becameHeading = cardToHeading(parsed.columns, layout, parsePlan(out));
  if (becameHeading) return res.status(becameHeading.status).json(errorBody(becameHeading));
  replaceProjectFile(path, out, was);

  // Which cards changed column. The request has the whole layout and not a move. Before the
  // archiving, so that a move is logged also when the card is archived at once.
  const moves = diffColumnMoves(parsed.columns, layout);
  {
    const writer = writerFromReq(req);
    for (const m of moves) {
      appendEvent({
        project: proj.name, cardId: m.cardId, title: m.title,
        action: 'move', writer, from: m.from, to: m.to,
      });
    }
  }
  // The board sends skipAutoArchive for a drag with a filter on: Done then has cards that the
  // user does not see, and archiving them would be confusing. The next write does it.
  //
  // Cards that were moved TO Done are protected. One that is dropped last would otherwise be
  // archived at once, since the archiving starts from the bottom.
  const movedToDone = new Set(moves.filter(m => m.to === 'done').map(m => m.cardId));
  let archived: { id: string; title: string; }[] = [];
  let notices: string[] = [];
  if (!req.body?.skipAutoArchive) {
    ({ archived, notices } = autoArchiveOverflow(path, proj.name, movedToDone, writerFromReq(req)));
  }
  const { newStat, reparsed } = finishWrite(path, proj.name, req);
  res.json({
    project: proj.name,
    path,
    mtime: newStat.mtimeMs,
    writer: 'me',
    archived,
    columns: columnsToJson(reparsed.columns),
    ...(notices.length ? { notices } : {}),
  });
});

// A card in the form of the API.
function cardToJson(card: Card) {
  return {
    id: card.id,
    title: card.title,
    description: card.description,
    markdown: card.markdown,
    markdownKey: card.markdownKey,
    checklist: card.checklist,
    comments: card.comments,
    priority: card.priority,
    size: card.size,
    type: card.type,
    assigned: card.assigned,
    added: card.added,
    planned: card.planned,
    started: card.started,
    done: card.done,
    isHeader: card.isHeader,
    headingLevel: card.headingLevel,
    metadata: card.metadata,
    warnings: card.warnings,
    warningCodes: card.warningCodes,
    raw: card.raw
  };
}

function columnToJson(c: Column) {
  return {
    id: c.id,
    // For older clients, never written to disk. Empty for an own column.
    emoji: c.emoji,
    name: c.name,
    writable: c.writable,
    custom: c.custom,
    preamble: c.preamble || null,
    cards: c.cards.map(cardToJson)
  };
}
function columnsToJson(columns: Column[]) {
  return columns.map(columnToJson);
}

// Headings that this write left empty (board-hints.ts). The state before is read from the text
// and not from `parsed`, which patchCardCore changes. A hint: the write has already been made,
// so an error here becomes a missing field and never a 500.
function emptiedField(textBefore: string, after: Column[]) {
  try {
    return { emptiedSections: emptiedSections(parsePlan(textBefore).columns, after) };
  } catch {
    return {};
  }
}

// The optional columns as {id, emoji, name}.
function togglableColumnsList() {
  return [...TOGGLABLE_COLUMNS].map(columnDef);
}

// The plan as it is now, for whoever will write it: the version goes along to `replaceProjectFile`.
// null when it is missing, and then the answer has been sent.
function planVersion(res: Response, path: string): ReadVersion | null {
  const was = readProjectVersion(path);
  if (!was) res.status(404).json({ ...message('plan-missing'), path });
  return was;
}

// What the endpoints for columns, headings and titles do first: project, path, 404, mtime, and
// the parsed plan. On an error the answer is sent HERE and null is returned.
//
// Not used by PUT /api/board, which checks columns[] before mtime, or by /api/cards, which
// looks at locks in between.
//
// mtimeMode: 'cli-exempt' (default) compares body.mtime except for the CLI, 'none' never does.
// An unknown mode throws.
function withPlan(req: Request<{ project: string; }>, res: Response, opts: { mtimeMode?: string; } = {}) {
  const proj = findProject(req.params.project);
  if (!proj) { res.status(404).json({ ...message('project-unknown') }); return null; }
  const path = expandPath(proj.path);
  if (!projectFileExists(path)) { res.status(404).json({ ...message('plan-missing'), path }); return null; }

  const was = planVersion(res, path);
  if (!was) return null;
  const mode = opts.mtimeMode || 'cli-exempt';
  assertMtimeMode(mode);
  if (mode === 'cli-exempt') {
    const body = req.body || {};
    if (!mtimeGate(req, res, was.stat, body)) return null;
  }

  // `original` is the SERIALIZED text and not that of the file: the callers work on its lines
  // beside `parsed`, so the two must match also for a file with CRLF, and field lines with
  // Swedish names are written in English as in every other write.
  const parsed = parsePlan(was.text);
  const original = serializePlan(parsed, []);
  return { proj, path, original, parsed, was };
}

// After a write: notes the mtime, reads the file again and returns both.
function finishWrite(path: string, projectName: string, req: ReqLike) {
  const newStat = statProjectFile(path);
  markUiWrite(projectName, newStat.mtimeMs, req);
  // Always, whoever wrote, unlike markUiWrite.
  lastServerMtime.set(projectName, newStat.mtimeMs);
  persistLastServerMtime();
  const reparsed = parsePlan(readProjectFile(path));
  return { newStat, reparsed };
}

// One whole card (`wahss show ID`). Only reads: it says whether the card is locked but takes no lock.
router.get('/api/cards/:project/:cardId', (req, res) => {
  const proj = findProject(req.params.project);
  if (!proj) return res.status(404).json({ ...message('project-unknown') });
  const path = expandPath(proj.path);
  if (!projectFileExists(path)) return res.status(404).json({ ...message('plan-missing'), path });

  const parsed = parsePlan(readProjectFile(path));
  const { cardId, foundCard } = findCard(parsed, req.params.cardId);
  if (!foundCard) return res.status(404).json(message('card-unknown', { id: req.params.cardId }));

  const column = parsed.columns.find(c => c.cards.includes(foundCard));
  const lock = getLock({ project: proj.name, cardId });
  res.json({
    project: proj.name,
    column: column ? column.id : null,
    lock: lock ? {
      lockId: lock.lockId, locker: lock.locker, reason: lock.reason,
      acquiredAt: lock.acquiredAt, expiresAt: lock.expiresAt,
      pendingWriter: lock.pendingWriter || null,
    } : null,
    ...cardToJson(foundCard),
  });
});

// Changes a card. The work is done in patch-core.ts, and this writes, archives, logs and answers.
router.patch('/api/cards/:project/:cardId', async (req, res) => {
  if (rejectUnknownFields(req, res, 'cards.patch')) return;
  const proj = findProject(req.params.project);
  if (!proj) return res.status(404).json({ ...message('project-unknown') });
  const path = expandPath(proj.path);
  if (!projectFileExists(path)) return res.status(404).json({ ...message('plan-missing'), path });

  const body = req.body || {};
  if (typeof body.column === 'string') body.column = normalizeColumnId(body.column);

  const was = planVersion(res, path);
  if (!was) return;
  if (!mtimeGate(req, res, was.stat, body)) return;

  const original = was.text;
  const parsed = parsePlan(original);

  const { cardId, foundCard } = findCard(parsed, req.params.cardId);
  if (!foundCard) return res.status(404).json(message('card-unknown', { id: req.params.cardId }));
  const shared = refuseSharedId(parsed, foundCard);
  if (shared) return res.status(409).json(shared);

  // Except for a new comment, a new item or a ticked one, and nothing else (bypassesLock in
  // card-changes.ts). From here to the write everything is synchronous, so no other request can
  // write in between.
  if (bypassesLock(body)) return doPatch(proj, foundCard, was);
  {
    const lock = checkCardLocked(req, proj.name, cardId);
    if (lock) return respondLocked(req, res, proj.name, cardId, lock);
  }

  return withAutoLock(req, res, proj.name, cardId, () => doPatch(proj, foundCard, was));

  // Passed in, since a hoisted function does not know that they have been checked.
  function doPatch(proj: Project, foundCard: Card, was: ReadVersion) {
  const team = currentTeam();
  const core = patchCardCore({
    parsed, team, cardId, foundCard, body, projectName: proj.name,
    deps: { columnNotFoundMsg, sectionNotFoundMsg },
    stamp: commentStamp(req, team, new Date()),
  });
  if (!core.ok) return res.status(core.status).json(errorBody(core));
  const { out, protectedId, movedIds, updatedColIdx, updatedCardIdx, fromColId, isMove, changedFields, notices } = core;

  replaceProjectFile(path, out, was);
  // What was just changed or moved is never archived by its own change.
  const { archived, notices: archiveNotices } = autoArchiveOverflow(path, proj.name, new Set(movedIds), writerFromReq(req));
  const { newStat, reparsed } = finishWrite(path, proj.name, req);
  notices.push(...takenNotice(reparsed.columns, core.taken), ...archiveNotices);
  let updatedCard = null;
  // By id first. When a card ABOVE this one has been archived, its place is another.
  if (protectedId) {
    updatedCard = reparsed.columns.flatMap(c => c.cards).find(c => c.id === protectedId) || null;
  }
  if (!updatedCard && updatedColIdx >= 0 && updatedCardIdx >= 0) {
    const col = reparsed.columns[updatedColIdx];
    if (col && col.cards[updatedCardIdx]) updatedCard = col.cards[updatedCardIdx];
  }
  // A new place within the column is not logged.
  {
    const eventCardId = updatedCard ? updatedCard.id : cardId;
    const eventTitle = updatedCard ? updatedCard.title : foundCard.title;
    const writer = writerFromReq(req);
    // The cards that came along with a heading are moved too.
    const moved = new Set(isMove ? movedIds : []);
    for (const c of reparsed.columns.flatMap(col => col.cards)) {
      if (!moved.has(c.id)) continue;
      appendEvent({
        project: proj.name, cardId: c.id, title: c.title,
        action: 'move', writer, from: fromColId, to: body.column,
      });
    }
    // The same request can both move and change the card.
    const changed = changedFields;
    if (changed.length) {
      appendEvent({
        project: proj.name, cardId: eventCardId, title: eventTitle,
        action: 'edit', writer, fields: changed,
      });
    }
  }
  res.json({
    project: proj.name,
    mtime: newStat.mtimeMs,
    writer: 'me',
    archived,
    card: updatedCard ? cardToJson(updatedCard) : null,
    ...emptiedField(original, reparsed.columns),
    // For the caller to pass on to its user.
    ...(notices && notices.length ? { notices } : {}),
  });
  }
});

// Creates a card (create-card.ts). The server sets `Added`.
router.post('/api/cards/:project', (req, res) => {
  if (rejectUnknownFields(req, res, 'cards.create')) return;
  const proj = findProject(req.params.project);
  if (!proj) return res.status(404).json({ ...message('project-unknown') });
  const path = expandPath(proj.path);
  if (!projectFileExists(path)) return res.status(404).json({ ...message('plan-missing'), path });

  const body = req.body || {};
  if (typeof body.column === 'string') body.column = normalizeColumnId(body.column);

  const was = planVersion(res, path);
  if (!was) return;
  if (!mtimeGate(req, res, was.stat, body)) return;

  const parsed = parsePlan(was.text);
  const result = createCardCore({
    path, projectName: proj.name, parsed, team: currentTeam(), body, req, deps: cardCoreDeps, was,
  });
  if (!result.ok) return res.status(result.status).json(errorBody(result));
  res.json({
    project: proj.name,
    path,
    mtime: result.newStat.mtimeMs,
    writer: 'me',
    archived: result.archived,
    created: result.created,
    columns: result.columns,
    ...(result.notices.length ? { notices: result.notices } : {}),
  });
});

const cardCoreDeps: CreateDeps = {
  autoArchiveOverflow, appendEvent, writerFromReq, finishWrite,
  columnNotFoundMsg, columnsToJson,
};

// ──────────────────────────────────────────────────────────────────────
// A batch that is applied as a whole or not at all (apply.ts, `wahss apply`). The parts below
// have names of their own since the queue uses them too, so that both ways do the same.

// What comes first: 400 for an unknown field, 404 for an unknown project or a missing PLAN.md.
// Returns null when the answer has been sent. The name of the project is an argument, since the
// check for pauses has no route parameters.
//
// `check` must be a boolean, `null` or left out. A value such as `"true"` must never be guessed
// at: read as false it would WRITE what the caller only wanted to test. Checked HERE, where
// both the route and the queue pass.
function applyPrologue(req: Request, res: Response, projectName: string) {
  if (rejectUnknownFields(req, res, 'apply')) return null;
  const check = (req.body || {}).check;
  if (check !== undefined && check !== null && typeof check !== 'boolean') {
    const type = Array.isArray(check) ? 'array' : typeof check;
    res.status(400).json({ error: `check must be true or false (got ${type}). Nothing was saved` });
    return null;
  }
  const proj = findProject(projectName);
  if (!proj) { res.status(404).json({ ...message('project-unknown') }); return null; }
  const path = expandPath(proj.path);
  if (!projectFileExists(path)) { res.status(404).json({ ...message('plan-missing'), path }); return null; }
  return { proj, path, check: check === true };
}

const applyDeps: ApplyDeps = {
  columnNotFoundMsg, sectionNotFoundMsg, findCard, checkCardLocked, lockConflictBody,
  notePendingWriter, shouldNotePendingWriter, writerFromReq, appendEvent, purgeCard, finishWrite,
  appendCardToArchive, doneKeep,
};

// The error from applyOps as an answer, with the locks when there are any.
function sendApplyFailure(res: Response, result: ApplyFail) {
  return res.status(result.status).json({
    ...errorBody(result),
    ...(result.locks ? { locks: result.locks } : {}),
    ...(result.lock ? { lock: result.lock } : {}),
    ...(result.forceRefused ? { forceRefused: true } : {}),
  });
}

router.post('/api/apply/:project', (req, res) => {
  const pro = applyPrologue(req, res, req.params.project);
  if (!pro) return;
  const { proj, path } = pro;

  const body = req.body || {};
  const stat = statProjectFile(path);
  if (!mtimeGate(req, res, stat, body)) return;

  // Only a test: never writes its batch, never queues it, and does not tell the open card that
  // somebody wants to write. A locked card still gives 423. (The check for pauses may already
  // have executed changes that were queued.)
  if (pro.check) {
    const tested = applyOps({
      path, projectName: proj.name, team: currentTeam(), ops: body.ops, req,
      deps: { ...applyDeps, shouldNotePendingWriter: () => false },
      dryRun: true,
    });
    if (!tested.ok) return sendApplyFailure(res, tested);
    return res.json(applyCheckResponse({ project: proj.name, ops: body.ops, result: tested }));
  }

  const result = applyOps({
    path, projectName: proj.name, team: currentTeam(), ops: body.ops, req, deps: applyDeps,
  });
  if (!result.ok) return sendApplyFailure(res, result);
  res.json({
    project: proj.name,
    path,
    mtime: result.newStat.mtimeMs,
    writer: 'me',
    results: result.results,
    archived: result.archived,
    columns: columnsToJson(result.reparsed.columns),
    ...emptiedField(result.before, result.reparsed.columns),
    ...(result.notices && result.notices.length ? { notices: result.notices } : {}),
  });
});

// Gives cards and headings without an Id a new one, and repairs broken and repeated ones
// (repair-ids.ts). Field lines with Swedish names are written in English at the same time, also
// when no Id needs a repair.
//
// Only a PREVIEW unless `write: true` is sent, and never on a value that only looks true.
//
// Writing needs the `mtime` from the preview, ALSO from the CLI: what is written must be what
// was shown. The lock of every card that would change is checked (`lockIds`), and one locked
// card stops all of it. Reading, checking and writing are synchronous, so no other request can
// come in between, and another program that saves the file gives 409.
function repairRoute(req: Request<{ project: string; }>, res: Response) {
  const isPost = req.method === 'POST';
  if (isPost && rejectUnknownFields(req, res, 'repair')) return;
  const proj = findProject(req.params.project);
  if (!proj) return res.status(404).json({ ...message('project-unknown') });
  const path = expandPath(proj.path);
  if (!projectFileExists(path)) return res.status(404).json({ ...message('plan-missing'), path });

  const body = isPost ? (req.body || {}) : {};
  if (body.write !== undefined && body.write !== null && typeof body.write !== 'boolean') {
    return res.status(400).json({ error: `write must be true or false (got ${typeof body.write})` });
  }
  const write = body.write === true;
  const was = planVersion(res, path);
  if (!was) return;
  const { stat } = was;
  if (write) {
    const problem = mtimeTypeError(body.mtime);
    if (problem) return res.status(400).json({ error: problem });
    if (typeof body.mtime !== 'number') {
      return res.status(400).json({ error: 'write needs the mtime from the preview, so that what is written is what was shown' });
    }
    if (Math.abs(stat.mtimeMs - body.mtime) > 1) {
      return res.status(409).json({ ...message('repair-file-changed'), diskMtime: stat.mtimeMs });
    }
  }

  const r = repairPlanText(was.text);
  if (r.parseError) return res.status(422).json(message('repair-unreadable', { reason: r.parseError }));
  const report = { ok: r.ok, changes: r.changes, fieldLines: r.fieldLines, structure: r.structure, crlf: r.crlf, errors: r.errors };
  if (!write) return res.json({ project: proj.name, path, write: false, mtime: stat.mtimeMs, ...report });

  if (!r.ok) {
    return res.status(500).json({ ...message('repair-checks-failed'), ...report });
  }
  const locked = r.lockIds.map(id => checkCardLocked(req, proj.name, id)).filter(Boolean);
  if (locked.length) {
    // `lock` and `forceRefused` as for a single card, so that the CLI handles it in the same
    // way. `locks` has all of them.
    return res.status(423).json({
      ...lockConflictBody(req, locked[0]),
      ...message('repair-locked'),
      locks: locked,
    });
  }
  if (r.changes.length === 0 && r.fieldLines === 0) {
    return res.json({ project: proj.name, path, write: true, mtime: stat.mtimeMs, ...report, history: { translated: 0 } });
  }

  replaceProjectFile(path, r.out, was);
  const mapping = new Map(r.changes.map(ch => ([ch.oldId, ch.newId] as [string, string])));
  // The owner's own lock follows the card to its new id.
  moveLocks({ project: proj.name, mapping });
  const history = translateCardIds(proj.name, mapping);
  const writer = writerFromReq(req);
  for (const ch of r.changes) {
    appendEvent({ project: proj.name, cardId: ch.newId, title: ch.title, action: 'repair-id', writer, oldId: ch.oldId, kind: ch.kind });
  }
  const { newStat } = finishWrite(path, proj.name, req);
  res.json({ project: proj.name, path, write: true, mtime: newStat.mtimeMs, ...report, history });
}
router.get('/api/repair/:project', repairRoute);
router.post('/api/repair/:project', repairRoute);

// Adds, renames and deletes a column. The work and its checks are in column-ops.ts.
router.post('/api/columns/:project', (req, res) => {
  if (rejectUnknownFields(req, res, 'columns.create')) return;
  const ctx = withPlan(req, res);
  if (!ctx) return;
  const { proj, path, original, parsed, was } = ctx;

  const r = addColumn(parsed, original, req.body || {});
  if (!r.ok) return res.status(r.status).json(errorBody(r));

  replaceProjectFile(path, r.out, was);
  const { newStat, reparsed } = finishWrite(path, proj.name, req);
  res.json({
    project: proj.name,
    path,
    mtime: newStat.mtimeMs,
    writer: 'me',
    column: r.column,
    columns: columnsToJson(reparsed.columns)
  });
});

// The id follows the name, so it usually changes, and `previousId` is the old one. The settings
// of the board move along, or a hidden column would appear again.
router.patch('/api/columns/:project/:columnId', (req, res) => {
  if (rejectUnknownFields(req, res, 'columns.rename')) return;
  const ctx = withPlan(req, res);
  if (!ctx) return;
  const { proj, path, original, parsed, was } = ctx;

  const r = renameColumn(parsed, original, req.params.columnId, (req.body || {}).name);
  if (!r.ok) return res.status(r.status).json(errorBody(r));

  replaceProjectFile(path, r.out, was);
  renameColumnInUiState(proj.name, r.previousId, r.column.id);
  const { newStat, reparsed } = finishWrite(path, proj.name, req);
  res.json({
    project: proj.name,
    path,
    mtime: newStat.mtimeMs,
    writer: 'me',
    column: r.column,
    previousId: r.previousId,
    columns: columnsToJson(reparsed.columns)
  });
});

router.delete('/api/columns/:project/:columnId', (req, res) => {
  // No check of mtime, since the board does not send one.
  const ctx = withPlan(req, res, { mtimeMode: 'none' });
  if (!ctx) return;
  const { proj, path, original, parsed, was } = ctx;

  const r = deleteColumn(parsed, original, req.params.columnId);
  if (!r.ok) return res.status(r.status).json(errorBody(r));

  replaceProjectFile(path, r.out, was);
  removeColumnFromUiState(proj.name, r.columnId);
  const { newStat, reparsed } = finishWrite(path, proj.name, req);
  res.json({
    project: proj.name,
    path,
    mtime: newStat.mtimeMs,
    writer: 'me',
    columns: columnsToJson(reparsed.columns)
  });
});

// The people and agents (team.ts), the same in every project. They are in config.json and not in a
// plan, so a paused project does not stop a change. The exception is DELETE with `giveTo`, which
// writes the plans (team-give.ts). From the reading to the write everything is synchronous, so no
// other request can write in between.
router.get('/api/team', (_req, res) => {
  const { cards, unread } = assignedCards();
  const open = cards.filter(k => k.column !== 'done');
  // `cards`: how many somebody has outside Done, in all projects. `projects`: in how many projects.
  res.json({
    team: currentTeam().map(m => {
      const theirs = open.filter(k => k.assigned === m.id);
      return { ...m, cards: theirs.length, projects: projectsOf(theirs) };
    }),
    unread,
  });
});

// Every card with an assignee, in all projects. `unread` are the projects whose plan cannot be read
// now. They only stop a change that gives cards away, and the answer has them.
function assignedCards(): { cards: AssignedCard[]; unread: string[]; } {
  const cards: AssignedCard[] = [];
  const unread: string[] = [];
  for (const { name, path } of loadConfig().projects) {
    try {
      for (const column of parsePlan(readProjectFile(expandPath(path))).columns) {
        for (const { id, title, assigned } of column.cards) {
          if (assigned !== null) cards.push({ project: name, id, title, column: column.id, assigned });
        }
      }
    } catch { unread.push(name); }
  }
  return { cards, unread };
}

// The work and its checks are in team-ops.ts. `:id` can also be the name.
function sendTeam(res: Response, r: TeamOpFail | TeamOpDone, unread: string[] = []) {
  if (!r.ok) {
    const { cards, moved, left } = r;
    return res.status(r.status).json({ ...errorBody(r), ...(cards && { cards }), ...(moved && { moved }), ...(left && { left }) });
  }
  try { saveTeam(r.entries); } catch (e) {
    // The cards have been given away, but nobody is deleted.
    if (!r.moved?.cards || !(e instanceof RegistryError)) throw e;
    return res.status(503).json({ ...errorBody(e.coded), error: `${e.coded.error}. ${movedText(r.moved)}, and nobody was deleted`, moved: r.moved });
  }
  res.json({ member: r.member, team: readTeam(r.entries), unread, ...(r.gained ? { gained: r.gained } : {}), ...(r.moved && { moved: r.moved }) });
}
router.post('/api/team', (req, res) => {
  if (rejectUnknownFields(req, res, 'team.create')) return;
  const { cards, unread } = assignedCards();
  sendTeam(res, addMember(loadConfig().team ?? [], req.body || {}, cards), unread);
});
router.patch('/api/team/:id', (req, res) => {
  if (rejectUnknownFields(req, res, 'team.rename')) return;
  sendTeam(res, renameMember(loadConfig().team ?? [], req.params.id, (req.body || {}).name));
});
router.delete('/api/team/:id', (req, res) => {
  if (rejectUnknownFields(req, res, 'team.delete')) return;
  const { projects, team = [] } = loadConfig();
  const { giveTo } = req.body || {};
  let { cards, unread } = assignedCards();
  if (giveTo === undefined || giveTo === null) return sendTeam(res, deleteMember(team, req.params.id, cards), unread);
  const r = deleteAndGive(team, req.params.id, giveTo, projects.map(({ name, path }) => ({ name, path: expandPath(path) })), {
    isPaused: name => Boolean(activePause(name)),
    drain: name => writeQueue.drain(name),
    read: readProjectVersion,
    // Afterwards nothing else tells which cards somebody had. Only ids, no titles.
    log: line => console.log('[team] ' + JSON.stringify({ ts: Date.now(), event: 'give', ...line })),
    replace: replaceProjectFile,
    isLocked: (name, cardId) => checkCardLocked(req, name, cardId) !== null,
    written(name, path, given) {
      const writer = writerFromReq(req);
      for (const { id, title } of given) appendEvent({ project: name, cardId: id, title, action: 'edit', writer, fields: ['assigned'] });
      finishWrite(path, name, req);
    },
    cards() {
      ({ cards, unread } = assignedCards());
      return cards;
    },
  });
  sendTeam(res, r, unread);
});

// Creates a missing PLAN.md for a project in the list (bootstrap-plan.ts). An existing file
// gives 409.
router.post('/api/plan/:project', (req, res) => {
  if (rejectUnknownFields(req, res, 'plan.create')) return;
  const proj = findProject(req.params.project);
  if (!proj) return res.status(404).json({ ...message('project-unknown') });
  const path = expandPath(proj.path);
  const r = createPlanFile(path, proj.name);
  if (!r.ok) return res.status(r.status).json({ error: r.error, path });
  finishWrite(path, proj.name, req);
  console.log(`PLAN.md created for ${proj.name}: ${path}`);
  res.status(201).json({ project: proj.name, path, created: true });
});

// The title of PLAN.md or the archive, for a project that has changed its name. Only the first
// line is replaced. If it is not a title nothing is written: a line is never added.
router.post('/api/doc-title/:project', (req, res) => {
  if (rejectUnknownFields(req, res, 'doc.title')) return;
  const body = req.body || {};
  const file = body.file === undefined ? 'plan' : body.file;
  if (file !== 'plan' && file !== 'archive') {
    return res.status(400).json({ error: `file must be 'plan' or 'archive' (got ${JSON.stringify(body.file)})` });
  }
  if (typeof body.title !== 'string') return res.status(400).json({ error: stringTypeError('title', body.title) });
  const title = body.title.trim();
  if (!title) return res.status(400).json(message('title-empty'));
  if (/[\r\n]/.test(title)) return res.status(400).json({ error: 'the title must be one line' });
  if (title.startsWith('#')) return res.status(400).json({ error: "write the title without '#'. The server adds it" });

  // mtime is compared with the file that is CHANGED, which can be the archive, so withPlan does
  // not do it.
  const ctx = withPlan(req, res, { mtimeMode: 'none' });
  if (!ctx) return;
  const { proj, path: planPath, original: planText } = ctx;
  const path = file === 'plan' ? planPath : archivePath(planPath);
  const archive = file === 'archive' ? readProjectVersion(path) : null;
  if (file === 'archive' && !archive) return res.status(404).json({ error: 'the project has no archive', path });
  if (!mtimeGate(req, res, (archive ?? ctx.was).stat, body)) return;
  const text = archive ? normalizeLineEndings(archive.text) : planText;
  const lineEnd = text.indexOf('\n');
  const firstLine = lineEnd === -1 ? text : text.slice(0, lineEnd);
  if (!/^# \S/.test(firstLine)) {
    return res.status(400).json({ error: `the first line of ${basename(path)} is not a title (# …). Nothing was saved` });
  }
  const heading = `# ${title}`;
  const out = heading + (lineEnd === -1 ? '' : text.slice(lineEnd));
  if (out === text) {
    return res.json({ project: proj.name, path, file, title: heading, changed: false });
  }
  if (archive) writeArchive(path, out, archive);
  else replaceProjectFile(path, out, ctx.was);
  if (file === 'plan') {
    const { newStat } = finishWrite(path, proj.name, req);
    return res.json({ project: proj.name, path, file, title: heading, changed: true, mtime: newStat.mtimeMs });
  }
  res.json({ project: proj.name, path, file, title: heading, changed: true });
});

// Creates a section heading. It is changed and deleted through /api/cards, as a card with
// isHeader=true.
router.post('/api/headers/:project', (req, res) => {
  if (rejectUnknownFields(req, res, 'headers.create')) return;
  const ctx = withPlan(req, res);
  if (!ctx) return;
  const { proj, path, parsed, was } = ctx;

  const core = createHeaderCore({ parsed, projectName: proj.name, body: req.body || {}, columnNotFoundMsg });
  if (!core.ok) return res.status(core.status).json(errorBody(core));
  const { headerId, column: targetColumnId } = core;
  replaceProjectFile(path, core.out, was);

  const { newStat, reparsed } = finishWrite(path, proj.name, req);
  const notices = takenNotice(reparsed.columns, core.taken);
  res.json({
    project: proj.name,
    path,
    mtime: newStat.mtimeMs,
    writer: 'me',
    // Two headings can have the same title, so the caller gets the id.
    created: { id: headerId, column: targetColumnId },
    columns: columnsToJson(reparsed.columns),
    ...(notices.length ? { notices } : {}),
  });
});

// Moves a card from PLAN.md to the archive.
router.post('/api/cards/:project/:cardId/archive', async (req, res) => {
  if (rejectUnknownFields(req, res, 'cards.archive')) return;
  const proj = findProject(req.params.project);
  if (!proj) return res.status(404).json({ ...message('project-unknown') });
  const path = expandPath(proj.path);
  if (!projectFileExists(path)) return res.status(404).json({ ...message('plan-missing'), path });

  const body = req.body || {};

  const was = planVersion(res, path);
  if (!was) return;
  if (!mtimeGate(req, res, was.stat, body)) return;

  const original = was.text;
  const parsed = parsePlan(original);

  const { cardId, foundCard } = findCard(parsed, req.params.cardId);
  if (!foundCard) return res.status(404).json(message('card-unknown', { id: cardId }));
  const shared = refuseSharedId(parsed, foundCard);
  if (shared) return res.status(409).json(shared);
  // A column other than Done is noted in the title (archive-file.ts).
  const sourceColumn = parsed.columns.find(col => col.cards.includes(foundCard));
  if (foundCard.isHeader) return res.status(400).json(message('heading-not-archivable'));
  {
    const lock = checkCardLocked(req, proj.name, cardId);
    if (lock) return respondLocked(req, res, proj.name, cardId, lock);
  }

  return withAutoLock(req, res, proj.name, cardId, () => {
    const noChangeStateMinusCard = parsed.columns.map(c => ({
      id: c.id,
      cards: c.cards.filter(card => card.id !== cardId).map(card => ({ id: card.id }))
    }));
    const newPlan = serializePlan(parsed, noChangeStateMinusCard);

    // The archive first: a crash in between gives a duplicate and not a loss.
    assertProjectFileWritable(path);
    appendCardToArchive(path, proj.name, foundCard.raw, sourceColumn);

    // Another program may have saved the plan while the archive was written. Then 409, and the
    // card is in both.
    replaceProjectFile(path, newPlan, was);

    // Log it, and then remove the other lines of the card (card-history.ts).
    appendEvent({
      project: proj.name, cardId, title: foundCard.title,
      action: 'archive', writer: writerFromReq(req),
    });
    purgeCard(proj.name, cardId);

    const { newStat, reparsed } = finishWrite(path, proj.name, req);
    res.json({
      project: proj.name,
      path,
      mtime: newStat.mtimeMs,
      writer: 'me',
      columns: columnsToJson(reparsed.columns),
      ...emptiedField(original, reparsed.columns),
    });
  });
});

// Deletes a card without archiving it. Section headings too.
router.delete('/api/cards/:project/:cardId', async (req, res) => {
  const proj = findProject(req.params.project);
  if (!proj) return res.status(404).json({ ...message('project-unknown') });
  const path = expandPath(proj.path);
  if (!projectFileExists(path)) return res.status(404).json({ ...message('plan-missing'), path });

  // The request that creates the card can be written just AFTER this one has read the file.
  // Read again a few times before saying that there is no such card.
  let parsed: Plan | undefined;
  let cardId: string | undefined;
  let foundCard: Card | null | undefined;
  // The file of the last try.
  let was: ReadVersion | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    was = planVersion(res, path);
    if (!was) return;
    parsed = parsePlan(was.text);
    ({ cardId, foundCard } = findCard(parsed, req.params.cardId));
    if (foundCard) break;
    if (attempt < 2) await sleep(40 * (attempt + 1));
  }
  if (!foundCard || !parsed || !was || cardId === undefined) return res.status(404).json(message('card-unknown', { id: req.params.cardId }));
  const shared = refuseSharedId(parsed, foundCard);
  if (shared) return res.status(409).json(shared);
  {
    const lock = checkCardLocked(req, proj.name, cardId);
    if (lock) return respondLocked(req, res, proj.name, cardId, lock);
  }

  return withAutoLock(req, res, proj.name, cardId, () => {
    const noChangeStateMinusCard = parsed.columns.map(c => ({
      id: c.id,
      cards: c.cards.filter(card => card.id !== cardId).map(card => ({ id: card.id }))
    }));
    const newPlan = serializePlan(parsed, noChangeStateMinusCard);
    replaceProjectFile(path, newPlan, was);

    appendEvent({
      project: proj.name, cardId, title: foundCard.title,
      action: 'delete', writer: writerFromReq(req),
    });
    purgeCard(proj.name, cardId);

    const { newStat, reparsed } = finishWrite(path, proj.name, req);
    res.json({
      project: proj.name,
      path,
      mtime: newStat.mtimeMs,
      writer: 'me',
      columns: columnsToJson(reparsed.columns),
      ...emptiedField(was.text, reparsed.columns),
    });
  });
});

// How many cards Done keeps, in all projects. The only place that reads it, so that every write
// has the same limit.
function doneKeep(): number {
  return normalizeDoneKeep(getUiState().doneKeep);
}

const isDiskFull = (e: any) => ['ENOSPC', 'EDQUOT'].includes(e?.code);

// Moves the oldest cards in Done to the archive when there are too many.
//
// `protectedCardId` is never archived: a card that was just written with a place of its own can
// be last. The cards that were archived go into the answer, so that nobody thinks that they are
// lost.
function autoArchiveOverflow(planPath: string, projectName: string, protectedCardId: string | Set<string> | null = null, writer: string = 'me') {
  const was = readProjectVersion(planPath);
  if (!was) return { plan: '', archived: [], notices: [] };
  const raw = was.text;
  const parsed = parsePlan(raw);
  const done = parsed.columns.find(c => c.id === 'done');
  if (!done) return { plan: raw, archived: [], notices: [] };
  const doneCards = done.cards.filter(c => !c.isHeader);
  const limit = doneKeep();
  if (doneCards.length <= limit) return { plan: raw, archived: [], notices: [] };

  // The oldest are last, since new cards go first in Done (defaultInsertPos in board-rules.ts).
  let workingParsed = parsed;
  const overflow = withoutShared(parsed, cardsToArchiveProtected(doneCards, protectedCardId, limit));
  let toArchiveIds = overflow.cards.map(c => c.id);

  const archived: { id: string; title: string; }[] = [];
  const notices = overflow.notices;
  // The change that led here is already saved. If the cards cannot be moved they stay in Done, and
  // the answer says why.
  //
  // The same for a full disk, and any other error from the system. Node's own codes are errors in
  // this program.
  const notMoved = (e: any) => {
    const isOurs = e instanceof ProjectFileError;
    if (!isOurs && (typeof e.code !== 'string' || e.code.startsWith('ERR_'))) throw e;
    if (!isOurs) console.error(`the archive of ${planPath}:`, e);
    const why = isOurs ? e.message : isDiskFull(e) ? 'there is no room left on the disk' : 'the log of the server says why';
    notices.push(`the change was saved, but Done has more than ${limit} cards and they could not be moved to the archive. ${why}`);
  };
  // Each card is put first in the archive, so the oldest goes in first.
  for (const cardId of toArchiveIds.toReversed()) {
    const card = workingParsed.columns
      .flatMap(c => c.cards)
      .find(c => c.id === cardId);
    if (card) {
      try { appendCardToArchive(planPath, projectName, card.raw); } catch (e) {
        notMoved(e);
        break;
      }
      archived.unshift({ id: card.id, title: card.title });
    }
  }

  if (archived.length === 0) return { plan: raw, archived, notices };
  const newState = workingParsed.columns.map(c => ({
    id: c.id,
    cards: c.cards.filter(card => !archived.some(a => a.id === card.id)).map(card => ({ id: card.id }))
  }));
  const newPlan = serializePlan(workingParsed, newState);
  // Another program may have saved the plan while the archive was written. The cards are then in both.
  try { replaceProjectFile(planPath, newPlan, was); } catch (e) {
    notMoved(e);
    return { plan: raw, archived: [], notices };
  }
  for (const card of archived.toReversed()) {
    // `auto: true` tells it from a card that somebody archived.
    appendEvent({
      project: projectName, cardId: card.id, title: card.title,
      action: 'archive', writer, auto: true,
    });
    purgeCard(projectName, card.id);
  }
  return { plan: newPlan, archived, notices };
}

router.get('/api/archive/:project', (req, res) => {
  const proj = findProject(req.params.project);
  if (!proj) return res.status(404).json({ ...message('project-unknown') });
  const path = archivePath(expandPath(proj.path));
  if (!projectFileExists(path)) return res.status(404).json({ error: 'the project has no archive' });
  // The answer is the file itself, so its name goes in a header.
  res.set('X-Wahss-Archive', basename(path));
  // LF as in PLAN.md: the clients read line by line, and with a CR last on the line the board
  // did not see the cards.
  res.type('text/markdown').send(normalizeLineEndings(readProjectFile(path)));
});

// What `wahss prune-archive` removes from the archive (archive-prune.ts). GET only shows it. POST
// decides again from the file as it is then.
function pruneRoute(req: Request<{ project: string; }>, res: Response) {
  const write = req.method === 'POST';
  if (write && rejectUnknownFields(req, res, 'prune')) return;
  const proj = findProject(req.params.project);
  if (!proj) return res.status(404).json({ ...message('project-unknown') });
  const path = archivePath(expandPath(proj.path));
  const was = readProjectVersion(path);
  if (!was) return res.status(404).json({ error: 'the project has no archive' });

  const { text, ...report } = pruneArchive(was.text, new Date());
  const answer = { project: proj.name, path, file: basename(path), write, ...report };
  if (report.removed.length === 0) return res.json({ ...answer, commit: null, refused: null });
  const lost = wouldLoseItsName(path, text);
  const inGit = lost ? { error: lost } : committed(path, was.bytes);
  if ('error' in inGit) {
    if (write) return res.status(409).json({ error: inGit.error });
    return res.json({ ...answer, commit: null, refused: inGit.error });
  }
  if (write) writeArchive(path, text, was);
  res.json({ ...answer, commit: inGit.commit, refused: null });
}
router.get('/api/prune/:project', pruneRoute);
router.post('/api/prune/:project', pruneRoute);

// The built board. Its assets have relative paths, so it also works behind a proxy that adds a path.
if (existsSync(DIST_DIR)) {
  // The names of the assets have a hash, so they can be cached for good.
  router.use(express.static(DIST_DIR, {
    index: false,
    maxAge: '1y',
    immutable: true,
    setHeaders: (res, p) => {
      // index.html is never cached, since it points at the hashed assets. Otherwise a phone
      // stays on an old bundle.
      if (p.endsWith('index.html')) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      }
    }
  }));
  router.get('/{*splat}', (_req, res) => {
    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    // `root` and not an absolute path: `send` would check the whole path, and answers 404 when
    // the repo is inside a folder that starts with a dot (~/.nvm).
    res.type('html').sendFile('index.html', { root: DIST_DIR });
  });
} else {
  router.get('/{*splat}', (_req, res) => {
    res.status(503).type('text/plain').send(
      'dist/ is missing. Run npm run build first, or npm run dev for development.'
    );
  });
}

app.use('/', router);
// A PLAN.md or an archive that may not or cannot be read or written (project-file.ts), from any
// route.
app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (!(err instanceof ProjectFileError) || res.headersSent) return next(err);
  res.status(err.status).json({ ...errorBody(err.coded), ...(err.diskMtime !== undefined && { diskMtime: err.diskMtime }) });
});
// A project list that cannot be read (project-registry.ts), from any route.
app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (!(err instanceof RegistryError) || res.headersSent) return next(err);
  res.status(503).json(errorBody(err.coded));
});
// A PLAN.md that cannot be read as a plan. The answer has the parser's message, with the line
// and what to do.
app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (!(err instanceof PlanParseError) || res.headersSent) return next(err);
  res.status(500).json(errorBody(err.coded));
});
// Everything else. Express would answer with a page that has the stack and the paths of the
// server. An error that nobody expected is only in the log.
app.use((err: any, req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) return next(err);
  if (err instanceof URIError) return res.status(400).json({ error: 'the address cannot be read. A % in it must have a valid code after it' });
  console.error(`${req.method} ${req.path}:`, err);
  if (err?.status >= 400 && err.status < 500) return res.status(err.status).json({ error: 'the request cannot be answered' });
  const what = isDiskFull(err)
    ? 'there is no room left on the disk. Free some space, and read'
    : 'something went wrong in the server. Its log says what. Read';
  res.status(500).json({ error: `${what} the card again before you try again` });
});

// Only loopback. Without a host Node listens on all interfaces, and anybody on the same network
// could read and write the board, since there is no login. Tailscale's proxy reaches 127.0.0.1.
// WAHSS_HOST is for special cases, such as a container.
const HOST = process.env.WAHSS_HOST || '127.0.0.1';
// Express calls this also when the port could NOT be taken, with the error.
const server = app.listen(PORT, HOST, (err?: Error) => {
  if (err) {
    const inUse = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
    console.error(inUse
      ? `Port ${PORT} on ${HOST} is already in use – nothing was started.\n`
        + `If Wahssboard already runs there, open http://${HOST}:${PORT}/. To restart it, stop it first, or restart the service it runs as.\n`
        + `If another program uses the port, choose a different one: PORT=5005 wahss start. The other wahss commands then need WAHSS_URL=http://127.0.0.1:5005.`
      : `Wahssboard could not listen on ${HOST}:${PORT}: ${err.message}`);
    process.exit(1);
  }
  // Loads the queue and executes nothing. This runs before the first request.
  writeQueue.load();
  // Say it out loud when an override is on: one that was left in .env would silently make the
  // server write to other projects.
  if (process.env.WAHSS_CONFIG) {
    console.log(`WARNING: WAHSS_CONFIG is set. The project list is ${REGISTRY_PATH}, not ~/.wahss/config.json.`);
  }
  try {
    const count = loadConfig().projects.length;
    console.log(`Project list: ${REGISTRY_PATH} (${count} ${count === 1 ? 'project' : 'projects'})`);
  } catch (e) {
    console.log(`WARNING: ${e.message}. Every request about a project answers 503 until it is fixed.`);
  }
  // The same: this one lowers the protection of an open card.
  if (ACTIVE_WINDOW_IS_OVERRIDDEN) {
    console.log(`WARNING: WAHSS_LOCK_ACTIVE_WINDOW_MS is set. A lock counts as in use for ${ACTIVE_REFRESH_WINDOW_MS} ms, not 90000. Only for tests.`);
  }
  if (QUEUE_TICK_IS_OVERRIDDEN) {
    console.log(`WARNING: WAHSS_QUEUE_TICK_MS is set. The queue runs every ${QUEUE_TICK_MS} ms, not every 500. Only for tests.`);
  }
  console.log(`Wahssboard is running on http://${HOST}:${PORT}/`);
});
// Executes what is queued after a pause that no write followed, and finds pauses that ran out.
// `unref`, so that it never keeps the process alive.
setInterval(() => writeQueue.tick(), QUEUE_TICK_MS).unref();
// The PROXY must close idle connections, never the server. Tailscale keeps them longer than
// Node's default, and could then send a request on a connection that the server has just
// closed, which gives a 502.
server.keepAliveTimeout = 120_000;
