// The logic of the queue banner (QueueBanner.tsx): which failed agent writes are shown, how
// one is described, and which ones have been closed on this device.
//
// The server's `board.queue` is `{ queued, failed: [entry] }`. It decides for how long an
// entry is included. An entry: `{ queueId, status, writer, finishedAt,
// ops[{op,id?,title?}], error{status?, error, reason?} }`.
//
// The closed ones are stored per device as a list of queueId. An id is never used again, so
// a closed entry can never hide another. Without storage the closing lasts until the page
// is reloaded.

import { DEFAULT_AGENT_NAMES, agentName } from './agents.ts';
import { t, type Key } from './i18n.ts';
import { serverError } from './serverText.ts';

const STORAGE_KEY = 'wahss-queue-dismissed';
// The server keeps no more finished entries than this, so the list stays short and no
// closed entry comes back.
const MAX_DISMISSED = 200;

export function readDismissed(): Set<string> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const list = raw ? JSON.parse(raw) : [];
    return new Set<string>(Array.isArray(list) ? list.filter(x => typeof x === 'string') : []);
  } catch {
    return new Set<string>();
  }
}

// Returns the new set also when the storage throws.
export function dismissIds(current: Iterable<string>, ids: Iterable<string>): Set<string> {
  const next = new Set<string>(current);
  for (const id of ids) next.add(id);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([...next].slice(-MAX_DISMISSED)));
  } catch { /* no storage: closed until the page is reloaded */ }
  return next;
}

// Failed or unknown, not closed, oldest first as the server sends them.
export function visibleFailures(queue: any, dismissed: Set<string>): any[] {
  const list: any[] = queue && Array.isArray(queue.failed) ? queue.failed : [];
  return list.filter(e => e && (e.status === 'failed' || e.status === 'unknown')
    && typeof e.queueId === 'string' && !dismissed.has(e.queueId));
}

// `writer` comes from the client that wrote (chat, code, cowork). An unknown one becomes
// "An agent".
export function writerLabel(writer: string | null | undefined, names: Record<string, string> = DEFAULT_AGENT_NAMES) {
  return agentName(names, writer, { capital: true });
}

// Each operation has two sentences: with the card's title and without.
const OP_TEXTS: Record<string, { titled: Key; bare: Key }> = {
  add: { titled: 'queue.add', bare: 'queue.addBare' },
  edit: { titled: 'queue.edit', bare: 'queue.editBare' },
  move: { titled: 'queue.move', bare: 'queue.moveBare' },
  archive: { titled: 'queue.archive', bare: 'queue.archiveBare' },
  delete: { titled: 'queue.delete', bare: 'queue.deleteBare' },
};
const MAX_OPS_SHOWN = 3;

// `Add "X" · Change "Y" · +2 more`. The title is the operation's own, or the card's current
// one from `titleOf(id)`. Without either, the start of the id is shown, so that the line
// always says what it is about.
export function describeOps(ops: any, titleOf: (id: string) => string | null = () => null) {
  const list = Array.isArray(ops) ? ops : [];
  const parts = list.slice(0, MAX_OPS_SHOWN).map(op => {
    const title = typeof op?.title === 'string' && op.title
      ? op.title
      : (typeof op?.id === 'string' ? (titleOf(op.id) || op.id.slice(0, 8)) : null);
    const texts = OP_TEXTS[op?.op];
    if (texts) return title ? t(texts.titled, { title }) : t(texts.bare);
    if (!op?.op) return title ? t('queue.write', { title }) : t('queue.writeBare');
    return title ? t('queue.other', { verb: String(op.op), title }) : String(op.op);
  });
  if (list.length > MAX_OPS_SHOWN) parts.push(t('common.more', { count: list.length - MAX_OPS_SHOWN }));
  return parts.join(' · ');
}

// Why it failed, and what to do. `unknown` means that the write may have landed: the card
// should be checked before a new try.
export function failureReason(entry: any) {
  const reason = entry?.error?.reason;
  const detail = serverError(entry?.error);
  if (entry?.status === 'unknown') {
    if (reason === 'restart') return t('queue.unknownRestart');
    return t('queue.unknown');
  }
  if (reason === 'pause-expired') return t('queue.pauseExpired');
  if (reason === 'restart') return t('queue.restart');
  return detail ? t('queue.failedDetail', { detail }) : t('queue.failed');
}
