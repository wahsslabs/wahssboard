// Saves a card from the panel: the check before it is sent, the retry after a 409, and the
// order when it is settled. It has no React, so the whole chain can be tested in Node.
//
// The rule: a write is only sent with the mtime of the SAME reading that its fields were
// compared with.
//
// - First send: the fields are compared with the card on the board and sent with the
//   board's mtime.
// - After a 409: the file is read again, the fields are compared with THAT reading, and the
//   retry carries its mtime. If a field clashes nothing is sent, and that same reading is
//   shown, so that the banner tells what was compared.
// - The whole text of a card (`markdown`) is sent with the key of the text (`markdownKey`)
//   from the same reading. The server only overwrites the text that was read. If it has
//   changed the answer is 409 `markdown-changed`, handled in the same way.
// - A retry means that somebody else has changed the file since the board was read, and
//   only the saved card is known. The board therefore keeps its OLD mtime until it has been
//   read again. With the new one, the next save of another card would go out with a fresh
//   mtime compared with an old text.
//
// If the user saves before the answer about the lock has come, `lockId` is a promise. The
// save is registered at once but sent when the answer is there, with the lock. Otherwise
// the server refuses it because of the panel's own lock. The wait has a limit, see
// cardLock.ts.
//
// A forced write (`force`) only passes the card's lock. The check and the retry apply to it
// too.

import * as pendingSaves from './pendingSaves.ts';
import type { ItemChange } from './pendingSaves.ts';
import { clashes, toUpdates, type Edits, type CardLike } from './cardEdits.ts';
import { dropLanded, removeDraft } from './drafts.ts';
import { cardKey } from './cardKey.ts';
import { getRows, updateRows } from './rowStore.ts';
import { drop, onlyUnseen } from './rowEdits.ts';
import { writeWithLock } from './cardLock.ts';
import { t } from './i18n.ts';
import type { ConflictHook } from './api.ts';

// The board from GET /api/board.
export type SaveBoard = { mtime: number; columns: { cards: any[] }[]; [key: string]: any };
export type SaveError = Error & { status?: number; clash?: boolean };

export type SaveIo = {
  project: string;
  // The board as it is now: the file's values, without waiting saves.
  board: () => SaveBoard | null;
  getBoard: (project: string) => Promise<SaveBoard>;
  patchCard: (project: string, cardId: string, updates: Record<string, unknown>, lockId: string | null, force: boolean, onConflict?: ConflictHook) => Promise<any>;
  setBoard: (next: (prev: SaveBoard | null) => SaveBoard | null) => void;
  // The save started, landed (`result`) or failed (null).
  started?: () => void;
  finished?: (result: { cardId: string; card: any; mtime: number; notices?: string[] } | null) => void;
};

export function findCard(columns: { cards: any[] }[], cardId: string): CardLike {
  for (const col of columns) {
    const c = col.cards.find(x => x.id === cardId);
    if (c) return c;
  }
  return null;
}

// Puts the landed card on the board. `mtime` null keeps the board's mtime (after a retry,
// see above).
export function withLandedCard(prev: SaveBoard | null, cardId: string, card: any, mtime: number | null): SaveBoard | null {
  return prev && {
    ...prev,
    ...(mtime !== null && { mtime }),
    columns: prev.columns.map(col => ({ ...col, cards: col.cards.map(c => (c.id === cardId ? card : c)) })),
  };
}

const textKey = (sent: Edits, card: CardLike) => ('markdown' in sent ? { markdownKey: card?.markdownKey ?? null } : {});

function clashError(): SaveError {
  return Object.assign(new Error(t('error.fieldClash')), { status: 409, clash: true });
}

// Archives or deletes a card (`write`). From the user's yes until the write is settled, the
// card is closed for input (pendingSaves.isClosing), so that nothing is written that then
// disappears with it.
//
// With `saveFirst`, for archiving, the changes in the panel are saved first and all waiting
// writes of the card must have landed. If one of them fails nothing is sent: the text would
// have disappeared with the card.
//
// Unsent texts are dropped only when the write has landed, and only those that existed when
// the user said yes. Another tab may have written on the card in the meantime.
export async function closeCard<T>(project: string, cardId: string, write: () => Promise<T>, { saveFirst }: { saveFirst?: () => Promise<unknown> } = {}): Promise<T> {
  const seen = getRows(cardKey(project, cardId));
  const token = pendingSaves.begin(project, cardId, { closing: saveFirst ? 'archive' : 'delete' });
  try {
    if (saveFirst) {
      await saveFirst();
      const fell = await pendingSaves.whenSettled(token);
      if (fell) throw new Error(t(fell === 'text' ? 'error.archiveTextFailed' : 'error.archiveSaveFailed'));
    }
    const done = await write();
    updateRows(cardKey(project, cardId), now => onlyUnseen(now, seen));
    removeDraft(cardKey(project, cardId));
    pendingSaves.settle(token, true);
    return done;
  } catch (e) {
    pendingSaves.settle(token, false, null, e as SaveError);
    throw e;
  }
}

export function createCardSaver(io: SaveIo) {
  // Only the latest reading asked for is used: an older one that arrives last would bring
  // back a card as it was before a later save.
  let rereads = 0;

  // `sent` is the changes to send (cardEdits.unsaved). The promise gives the landed card,
  // or throws, with `clash: true` when a field clashes with the file and nothing was
  // written.
  //
  // `reread` follows a write that did not carry the board's mtime or that was retried. A
  // reading older than the board is never used.
  function reread() {
    const n = ++rereads;
    io.getBoard(io.project)
      .then(b => io.setBoard(prev => (n !== rereads || (prev && prev.mtime > b.mtime) ? prev : b)))
      .catch(() => {});
  }

  // A change of a checklist item or a comment. It carries no mtime: the server finds the
  // line by its key and writes only that line. The board does not know what else has
  // changed in the file, so it keeps its old mtime and reads again. During a write pause
  // the change waits in the queue, and the card shows it in the meantime
  // (pendingSaves.overlay).
  //
  // It is sent at once, with the key the line had at the click. A line whose key is about
  // to change is locked (pendingSaves.overlay), and the project's queue in api.ts keeps the
  // order.
  //
  // A tick, a new item and a new comment pass the card's lock on the server. A changed text
  // and a removal obey the lock, and hold it until they have landed.
  //
  // `textId` is the text in the panel's row field that the write carries. It is dropped
  // when the write has landed. If the write fails the text stays and is unsaved again.
  function saveItem(cardId: string, change: ItemChange, { lockId = null, relock, textId = null }: { lockId?: string | null | Promise<string | null>; relock?: () => Promise<string | null>; textId?: string | null } = {}): Promise<{ card: any; mtime: number }> {
    if (!io.board()) return Promise.reject(new Error(t('error.noBoard')));
    const bound = typeof change.deleteItem === 'string' || (typeof change.itemKey === 'string' && typeof change.item === 'string')
      || typeof change.commentKey === 'string' || typeof change.deleteComment === 'string';
    const token = pendingSaves.begin(io.project, cardId, { item: change, textId, lockId: bound && typeof lockId === 'string' ? lockId : null });
    io.started?.();
    return writeWithLock(lockId, relock, lock => {
      if (bound) pendingSaves.giveLock(token, lock);
      return io.patchCard(io.project, cardId, { ...change }, lock, false, undefined);
    })
      .then(({ card, mtime, notices }) => {
        io.setBoard(prev => withLandedCard(prev, cardId, card, null));
        reread();
        io.finished?.({ cardId, card, mtime, notices });
        // Before settle, as with dropLanded: otherwise the text counts as unsaved in
        // between.
        if (textId) updateRows(cardKey(io.project, cardId), r => drop(r, textId));
        pendingSaves.settle(token, true, card);
        return { card, mtime };
      }, (e: SaveError) => {
        // The item or the card is gone: the board does not show the file.
        reread();
        io.finished?.(null);
        pendingSaves.settle(token, false, null, e);
        throw e;
      });
  }

  function saveCard(cardId: string, sent: Edits, { lockId = null, force = false, relock }: { lockId?: string | null | Promise<string | null>; force?: boolean; relock?: () => Promise<string | null> } = {}): Promise<{ card: any; mtime: number }> {
    const current = io.board();
    if (!current) return Promise.reject(new Error(t('error.noBoard')));
    // The check. The card as the panel sees it, with waiting saves applied.
    const seen = findCard(pendingSaves.overlay(current.columns, io.project), cardId);
    if (clashes(sent, seen).length > 0) return Promise.reject(clashError());

    const token = pendingSaves.begin(io.project, cardId, { updates: toUpdates(sent), sent, lockId: typeof lockId === 'string' ? lockId : null });
    io.started?.();
    let retried = false;
    let compared: SaveBoard | null = null;
    const onConflict = async () => {
      const fresh = await io.getBoard(io.project);
      compared = fresh;
      // The starting values as they are now: an earlier save may have moved them.
      const now = findCard(fresh.columns, cardId);
      if (clashes(pendingSaves.sentOf(token) || sent, now).length > 0) return null;
      retried = true;
      return { mtime: fresh.mtime, body: textKey(sent, now) };
    };
    // The key is the file's, also on a card with waiting saves applied. If a tick of the
    // user's own is ahead in the queue and changes that text, this save gets a 409 and is
    // compared with the reading after it.
    return writeWithLock(lockId, relock, lock => {
      pendingSaves.giveLock(token, lock);
      return io.patchCard(io.project, cardId, { ...toUpdates(sent), ...textKey(sent, seen), mtime: current.mtime }, lock, force, onConflict);
    })
      .then(({ card, mtime, notices }) => {
        // The board before settle: the overlay must not be released before the board has
        // the card.
        // A reading that answered late may have put back an older board during the save. Its
        // columns must not get the new mtime either.
        const older = (b: SaveBoard | null) => b !== null && b.mtime < current.mtime;
        io.setBoard(prev => withLandedCard(prev, cardId, card, retried || older(prev) ? null : mtime));
        if (retried || older(io.board())) reread();
        io.finished?.({ cardId, card, mtime, notices });
        dropLanded(cardKey(io.project, cardId), sent, card);
        pendingSaves.settle(token, true, card);
        return { card, mtime };
      }, (e: SaveError) => {
        const clash = compared !== null && !retried;
        if (clash) {
          const reading = compared;
          io.setBoard(() => reading);
        } else if (e && e.status === 409) {
          // Whichever 409 it is, the board no longer shows the file.
          io.getBoard(io.project).then(b => io.setBoard(() => b)).catch(() => {});
        }
        io.finished?.(null);
        if (clash) e.clash = true;
        pendingSaves.settle(token, false, null, e);
        throw e;
      });
  }

  return Object.assign(saveCard, { item: saveItem });
}
