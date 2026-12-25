import { useEffect, useLayoutEffect, useMemo, useState, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  DndContext, closestCorners, pointerWithin, MouseSensor, TouchSensor, useSensor, useSensors, DragOverlay,
  MeasuringStrategy,
  type DragStartEvent, type DragMoveEvent, type DragOverEvent, type DragEndEvent, type UniqueIdentifier
} from '@dnd-kit/core';
import { arrayMove } from '@dnd-kit/sortable';
import Column from './Column.tsx';
import type { BoardColumn } from './Column.tsx';
import type { MoveSection } from './Card.tsx';
import SpineStrip, { SpineRail } from './SpineStrip.tsx';
import ColumnListView from './ColumnListView.tsx';
import CardDetailPanel from './CardDetailPanel.tsx';
import Icon from './Icon.tsx';
import ArchiveView from './ArchiveView.tsx';
import StaleServerBanner from './StaleServerBanner.tsx';
import RepairBanner from './RepairBanner.tsx';
import QueueBanner from './QueueBanner.tsx';
import BannerStack from './BannerStack.tsx';
import BoardToolbar from './BoardToolbar.tsx';
import SettingsMenu from './SettingsMenu.tsx';
import ColumnDialog, { type ColumnDialogTarget } from './ColumnDialog.tsx';
import { getBoard, saveBoard, patchCard, archiveCard, createCard, deleteCard, createHeader, createColumn, renameColumn, deleteColumn, subscribePauseWait, isWaitingForPause } from '../lib/api.ts';
import * as pendingSaves from '../lib/pendingSaves.ts';
import type { ItemChange } from '../lib/pendingSaves.ts';
import { createCardSaver, findCard, type SaveBoard } from '../lib/cardSave.ts';
import type { Edits } from '../lib/cardEdits.ts';
import { getUiSessionId } from '../lib/sessionId.ts';
import {
  cardMatchesFilters, filterCardsKeepingParentHeaders, reorderForDisplay,
  EMPTY_FILTERS, isFilterActive, countCards
} from '../lib/boardFilter.ts';
import type { BoardFilters } from '../lib/boardFilter.ts';
import { onShown } from '../lib/onShown.ts';
import { missingPlanPath, failedRead, oneAtATime, READ_LIMIT_MS } from '../lib/boardRead.ts';
import { subscribeFailures, failureIn, setFailure } from '../lib/newCardDrafts.ts';
import { mergeWriteResponse } from '../lib/boardMerge.ts';
import { computeSectionMove, sectionCardIds } from '../../server/section-move.ts';
import { colsToUnhide, columnCardCount } from '../lib/hiddenColumns.ts';
import { columnActions, columnErrorText, type ColumnOp } from '../lib/columnForm.ts';
import { buildSectionMoveLayout, buildCardMoveLayout, cardMovePosition } from '../lib/sectionMoveLayout.ts';
import type { CardSlot } from '../lib/sectionMoveLayout.ts';
import { cardsWithout, dragDisplayColumns, dropDest, initialPreview, sectionDragSlot } from '../lib/sectionDrag.ts';
import type { DragPreview } from '../lib/sectionDrag.ts';
import { useColumnUiState } from '../lib/useColumnUiState.ts';
import { agentName, normalizeAgentNames, lastWriterOf } from '../lib/agents.ts';
import type { LastWriter } from '../lib/agents.ts';
import { t, tn, rich } from '../lib/i18n.ts';
import { isFileConflict } from '../lib/serverText.ts';
import { AgentNamesContext, useAgentNames } from '../lib/useAgentNames.ts';

// The board from GET /api/board and the answers from writes. The server adds more fields
// (server, repair, queue, locks …).
type BoardData = { mtime: number; columns: BoardColumn[]; [k: string]: any };
// The heading that is dragged, its column, and how many cards are under it.
type SectionDrag = { headerId: string; sourceColumnId: string; count: number };
// A place in the row: a column, the list view, one collapsed column or several together.
type RenderItem = { kind: 'column' | 'list' | 'spine' | 'rail'; columns: BoardColumn[] };

function findColumnByCard(columns: BoardColumn[], cardId: UniqueIdentifier) {
  return columns.find(c => c.cards.some(card => card.id === cardId));
}

function relativeTime(ms: number) {
  if (!ms) return null;
  const delta = Date.now() - ms;
  const s = Math.max(0, Math.floor(delta / 1000));
  // Never seconds: they would tick visibly.
  if (s < 60) return t('time.justNow');
  const m = Math.floor(s / 60);
  if (m < 60) return t('time.minutesAgo', { count: m });
  const h = Math.floor(m / 60);
  if (h < 24) return t('time.hoursAgo', { count: h });
  return t('time.daysAgo', { count: Math.floor(h / 24) });
}

function shortenPath(path: string) {
  if (!path) return path;
  return path.replace(/^\/Users\/[^/]+\//, '~/');
}

// What the header says about writing, in order of priority:
// 1. A write waits for a commit hook to finish. FIRST, because `saving` is true the whole
//   time, and "saving…" would look like a save that never ends. The same text is used when
//   agent writes are queued. Only FAILED queued writes get a banner.
// 2. Our own write is going on.
// 3. The command line holds a lock: "{name} is writing…".
// 4. Who wrote last, and when. The caller has removed our own locks. WHICH card is locked
//   is shown on the card itself.
function WriterStatus({ saving, pauseWait, queued, lastWriter, lastWriteAt, activeLocks }: {
  saving: boolean; pauseWait: boolean; queued: number;
  lastWriter: LastWriter | null; lastWriteAt: number | null; activeLocks: any[];
}) {
  const names = useAgentNames();
  if (pauseWait || queued > 0) {
    return (
      <span data-fidelity="toolbar-pause-wait" className="flex items-center gap-1.5">
        <Icon name="pause-circle" size={13} />
        <span>{t('status.waitingForCommit')}</span>
        {queued > 0 && (
          <span
            data-fidelity="toolbar-queued-count"
            title={tn('status.queuedTitle', queued)}
          >
            · {tn('status.queued', queued)}
          </span>
        )}
      </span>
    );
  }
  if (saving) return <span>{t('status.saving')}</span>;
  // Locks from other tabs are only shown on the card.
  if (activeLocks && activeLocks.length > 0) {
    const hasCliLock = activeLocks.some(l => typeof l.locker === 'string' && l.locker.startsWith('cli'));
    if (hasCliLock) {
      return (
        <span className="flex items-center gap-1.5 text-(--accent) font-semibold animate-pulse">
          <Icon name="bot" size={13} stroke={2} />
          <span>{t('status.writing', { name: agentName(names, 'code', { capital: true }) })}</span>
        </span>
      );
    }
  }
  if (lastWriter && lastWriteAt) {
    const iconName = lastWriter === 'code' ? 'bot' : lastWriter === 'me' ? 'user' : 'pencil';
    const label = lastWriter === 'code' ? t('status.editedByAgent', { name: agentName(names, 'code') })
      : lastWriter === 'me' ? t('status.editedByMe') : t('status.changed');
    return (
      <span className="flex items-center gap-1.5">
        <Icon name={iconName} size={13} />
        <span>{label}</span>
        <span>· {relativeTime(lastWriteAt)}</span>
      </span>
    );
  }
  return null;
}

// closestCorners alone misses empty columns, which have nothing to snap to. So the column
// under the pointer is tried first, and closestCorners is used when there is none.
//
// During the drag of a section nothing is shifted: the placeholder is where the state puts
// it, and must not also get the transform of a sorting strategy.
const NO_SHIFT = () => null;

// Where the pointer was when the drag started, mouse or touch.
function pointerStart(ev: (MouseEvent & TouchEvent) | null) {
  if (!ev) return null;
  const t = ev.touches && ev.touches[0] ? ev.touches[0] : (ev.changedTouches && ev.changedTouches[0]) || null;
  const p = t || ev;
  return typeof p.clientX === 'number' ? { x: p.clientX, y: p.clientY } : null;
}

function hybridCollisionDetection(args: Parameters<typeof pointerWithin>[0]) {
  const pointerCollisions = pointerWithin(args);
  if (pointerCollisions.length > 0) return pointerCollisions;
  return closestCorners(args);
}

export default function Board({
  projectName,
  filters: filtersProp, onFiltersChange: setFilters,
  settings, onSettingsChange, doneKeep, onDoneKeepChange, headerActionsEl
}: {
  projectName: string;
  filters: BoardFilters | undefined; onFiltersChange: (filters: BoardFilters) => void;
  settings: { defaultAssigned: string; theme: string; language: string };
  onSettingsChange: (patch: { defaultAssigned?: string; theme?: string; language?: string }) => void;
  doneKeep: number; onDoneKeepChange: (value: number) => Promise<void>;
  headerActionsEl: HTMLElement | null;
}) {
  const [board, setBoard] = useState<BoardData | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Where the server looked for the missing PLAN.md.
  const [missingPath, setMissingPath] = useState<string | null>(null);
  // The error page is shown, and there is no board to read again.
  const loadFailedRef = useRef(false);
  const firstAskedRef = useRef(0);
  function showLoadError(e: any) {
    loadFailedRef.current = true;
    setMissingPath(missingPlanPath(e));
    setError(e.message);
  }
  // A new card could not be written, and its panel was closed. Not before there is a board:
  // without one an error is shown as a page.
  const createFailure = useSyncExternalStore(subscribeFailures, () => failureIn(projectName));
  const hasBoard = board !== null;
  useEffect(() => {
    if (!createFailure || !hasBoard) return;
    setError(createFailure);
    setFailure(projectName, null);
  }, [createFailure, hasBoard, projectName]);
  // The error shown by the last poll, so that the next one that works removes just that.
  const pollErrorRef = useRef<string | null>(null);
  // A conflict is a banner and not an error: somebody else wrote to the file, and it has
  // been read again.
  const [conflict, setConflict] = useState<{ message: string; when: number } | null>(null);
  const [saving, setSaving] = useState(false);
  const [activeCard, setActiveCard] = useState<any>(null);
  // The section being dragged and where it would land. The board itself does not change
  // during the drag: the drawn columns are worked out from these two (lib/sectionDrag.ts),
  // and the drop is written from the WHOLE board.
  const [sectionDrag, setSectionDrag] = useState<SectionDrag | null>(null);
  const [sectionPreview, setSectionPreview] = useState<DragPreview | null>(null);
  const sectionDragRef = useRef<SectionDrag | null>(null);
  const sectionPreviewRef = useRef<DragPreview | null>(null);
  // Where the pointer was when the preview place last changed (see handleSectionDragOver).
  const sectionPreviewAtRef = useRef<{ x: number; y: number } | null>(null);
  // The card in the panel. Dragging is off while it is open.
  const [selectedCardId, setSelectedCardId] = useState<string | null>(null);
  // The column of the form for a new card.
  const [createInColumn, setCreateInColumn] = useState<string | null>(null);
  // Where in the column the new card goes. Null lets the server choose.
  const [createPosition, setCreatePosition] = useState<number | null>(null);
  // The card that was just saved blinks, so that the eye finds it again.
  const [flashCardId, setFlashCardId] = useState<string | null>(null);
  // A newer file that waits for the user's yes, because a new card is being written.
  const [pendingUpdate, setPendingUpdate] = useState<{ board: BoardData } | null>(null);
  const [panelDirty, setPanelDirty] = useState(false);
  // Who wrote last, and when.
  const [lastWriter, setLastWriter] = useState<LastWriter | null>(null);
  const [lastWriteAt, setLastWriteAt] = useState<number | null>(null); // ms timestamp
  // `notices` from a write that went through, for example that a text became much shorter.
  // Shown as information, never as a question: clearing a text is allowed.
  const [writeNotices, setWriteNotices] = useState<string[] | null>(null);
  // Redraws, so that the relative times are updated.
  const [, setTick] = useState(0);
  // Refs, so that the poll reads the latest values without being bound again.
  const activeCardRef = useRef<any>(null);
  const panelDirtyRef = useRef(false);
  const selectedCardIdRef = useRef<string | null>(null);
  // The chosen card as it last was in the file (see `gone` below).
  const lastSelectedRef = useRef<{ id: string; card: any; columnName: string; columnId: string | null; readOnly: boolean } | null>(null);
  // No polling while our own write is on its way: it would be reported as a change from
  // outside.
  const savingRef = useRef(false);
  // A write waits for a commit hook. This is not an error: a waiting save from the panel is
  // applied on top of the columns (`pendingSaves`), so the card shows the new values.
  const [pauseWait, setPauseWait] = useState(() => isWaitingForPause(projectName));
  useEffect(() => subscribePauseWait((proj, waiting) => {
    if (proj === projectName) setPauseWait(waiting);
  }), [projectName]);
  // Redraws when the waiting saves change.
  useSyncExternalStore(pendingSaves.subscribe, pendingSaves.getVersion);
  // The column under the pointer during a drag. `isOver` from useDroppable cannot be used:
  // it turns off when the pointer is over a card in the column.
  const [hoverColumnId, setHoverColumnId] = useState<string | null>(null);
  const lastSaveRef = useRef(0);
  // Always the latest board. The drag handlers are called many times between renders and
  // would otherwise see an old one.
  const boardRef = useRef<BoardData | null>(null);
  // Goes up after every drag and is part of the key of each column, which mounts them anew.
  // dnd-kit otherwise leaves a `transform` behind, which draws the title on top of the card
  // next to it.
  const [dragSeq, setDragSeq] = useState(0);
  // Mounting the columns anew also resets how far they are scrolled. It is remembered
  // before, and put back before the next paint.
  const scrollRestoreRef = useRef<Record<string, number> | null>(null);
  function captureColumnScroll() {
    const snap: Record<string, number> = {};
    document.querySelectorAll<HTMLElement>('[data-col-scroll]').forEach((el) => {
      snap[el.dataset.colScroll!] = el.scrollTop;
    });
    scrollRestoreRef.current = snap;
  }
  // Kept in App per project, because Board is mounted anew when the project changes. Not
  // stored: a reload starts without a filter.
  const filters = filtersProp || EMPTY_FILTERS;
  const [archiveOpen, setArchiveOpen] = useState(false);
  const { hiddenColIds, collapsedColIds, hydrated, toggleColHidden, unhideCols, toggleColCollapsed } =
    useColumnUiState(projectName);
  // A column with cards must not be hidden: a card that ends up there would disappear from
  // the board. Runs only when the server's list of hidden columns is here, otherwise it
  // would act on an old cache. Counts all cards, not the filtered ones.
  useEffect(() => {
    if (!hydrated || !board) return;
    const ids = colsToUnhide(board.columns, hiddenColIds);
    if (ids.length > 0) unhideCols(ids);
  }, [board, hiddenColIds, hydrated]);
  // List view: one column takes the whole width, and the others are collapsed. Not stored.
  const [expandedChoice, setExpandedColId] = useState<string | null>(null);
  // The column can be deleted while it is shown as a list. Without this line the other
  // columns would stay collapsed.
  const expandedColId = board && board.columns.some(c => c.id === expandedChoice) ? expandedChoice : null;
  function toggleColExpanded(colId: string) {
    setExpandedColId(prev => (prev === colId ? null : colId));
  }
  // In a layout effect: a drop right after a dragOver must see the latest board.
  useLayoutEffect(() => {
    boardRef.current = board;
  }, [board]);
  useLayoutEffect(() => { activeCardRef.current = activeCard; }, [activeCard]);
  useLayoutEffect(() => { panelDirtyRef.current = panelDirty; }, [panelDirty]);
  useLayoutEffect(() => { selectedCardIdRef.current = selectedCardId; }, [selectedCardId]);
  useLayoutEffect(() => { savingRef.current = saving; }, [saving]);
  useLayoutEffect(() => {
    const saved = scrollRestoreRef.current;
    if (!saved) return;
    document.querySelectorAll<HTMLElement>('[data-col-scroll]').forEach((el) => {
      const v = saved[el.dataset.colScroll!];
      if (v != null) el.scrollTop = v;
    });
    scrollRestoreRef.current = null;
  }, [dragSeq]);

  // Focus after the column dialog. In an effect, so that a new column has been drawn. A
  // column without a menu button (built-in, hidden or collapsed) gives the focus to
  // Settings.
  const [focusAfterDialog, setFocusAfterDialog] = useState<{ columnId: string | null } | null>(null);
  useEffect(() => {
    if (!focusAfterDialog) return;
    const id = focusAfterDialog.columnId;
    const button = id ? document.querySelector<HTMLElement>(`[data-column-menu="${CSS.escape(id)}"]`) : null;
    (button ?? document.querySelector<HTMLElement>('[data-fidelity="settings-button"]'))?.focus();
  }, [focusAfterDialog]);

  // Minutes are the smallest unit shown, so there is no need to redraw more often.
  useEffect(() => {
    if (!board) return;
    const t = setInterval(() => setTick(n => n + 1), 30000);
    return () => clearInterval(t);
  }, [board]);

  // Updates the times at once when the user comes back to the window.
  useEffect(() => {
    function refresh() { setTick(n => n + 1); }
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);

  // Where the drag started. dnd-kit reports `over.id === active.id` when a card is dropped
  // on its own new place, which can still be a move to another column.
  const dragOriginRef = useRef<{ cardId: string; columnId: string; index: number } | null>(null);
  // True once the pointer has been in another column, so that the first column is marked
  // too if it comes back.
  const hasLeftSourceRef = useRef(false);

  function showLoaded(b: BoardData) {
    setBoard(b);
    if (b.writer && b.mtime) {
      setLastWriter(lastWriterOf(b.writer));
      setLastWriteAt(b.mtime);
    }
  }

  useEffect(() => {
    let cancelled = false;
    setBoard(null);
    setError(null);
    setPendingUpdate(null);
    // Do not show the previous project's writer while the new one loads.
    setLastWriter(null);
    setLastWriteAt(null);
    firstAskedRef.current = Date.now();
    // Not when a repeated reading has already shown the board: this answer is older.
    getBoard(projectName)
      .then(b => {
        if (!cancelled && !boardRef.current) showLoaded(b);
      })
      .catch(e => { if (!cancelled && !boardRef.current) showLoadError(e); });
    return () => { cancelled = true; };
  }, [projectName]);

  // Reads the file again at intervals, but not during a drag. A change is shown at once,
  // except while a new card is being written: then the user gets a button. The error page is
  // read again too, so that it goes away when the file is back.
  useEffect(() => {
    if (!projectName) return;
    const POLL_MS = 5000;
    let active = true;
    let misses = 0;
    const readings = oneAtATime();

    async function poll(again = false) {
      if (!active) return;
      if (activeCardRef.current) return; // dragging
      if (savingRef.current) return;     // our own write is on its way
      const local = boardRef.current;
      // The first reading is on its way. If it never answers the repeated ones take over.
      if (!local && !loadFailedRef.current && Date.now() - firstAskedRef.current < READ_LIMIT_MS) return;
      const reading = readings.begin(again);
      if (!reading) return;
      const saves = pendingSaves.getVersion();
      try {
        const fresh = await getBoard(projectName);
        if (!reading.isNewest()) return;
        misses = 0;
        if (!local) {
          if (!active || boardRef.current) return;
          pollErrorRef.current = null;
          setError(null);
          showLoaded(fresh);
          return;
        }
        if (active && pollErrorRef.current !== null) {
          const shown = pollErrorRef.current;
          pollErrorRef.current = null;
          setError(prev => (prev === shown ? null : prev));
        }
        // Check again AFTER the wait: a drag or a write may have started. Changing the
        // columns in the middle of a drag would save a mix of two boards. The next poll
        // takes the change.
        if (!active || activeCardRef.current || savingRef.current) return;
        // Nor if something was saved or read while this answer was on its way: it can be
        // older than what the board shows.
        if (boardRef.current?.mtime !== local.mtime || pendingSaves.getVersion() !== saves) return;
        // These can change without PLAN.md changing, so they are updated BEFORE the mtime
        // is compared. Otherwise an open tab would never show that the server's code is
        // old, that a queued write failed, or that the last id has been repaired.
        if (fresh.server || fresh.repair || fresh.queue || 'agents' in fresh) {
          setBoard(prev => (prev ? {
            ...prev,
            ...(fresh.server && { server: fresh.server }),
            ...(fresh.repair && { repair: fresh.repair }),
            ...(fresh.queue && { queue: fresh.queue }),
            ...('agents' in fresh && { agents: fresh.agents }),
          } : prev));
        }
        if (Math.abs(fresh.mtime - local.mtime) <= 1) return; // no change
        // `writer` tells whether the change came through the server, from the user or an
        // agent, or directly in the file.
        setLastWriter(lastWriterOf(fresh.writer));
        setLastWriteAt(fresh.mtime);
        // Only a NEW card stops the new file: its place is an index in the column as it was
        // read. An open card takes the file at once, since the panel only stores what the
        // user changed (lib/cardEdits.ts), and a field changed on both sides is shown as a
        // clash.
        if (selectedCardIdRef.current === '__new__' && panelDirtyRef.current) {
          setPendingUpdate({ board: fresh });
        } else {
          setPendingUpdate(null);
          setBoard(fresh);
        }
      } catch (e: any) {
        // Not in the middle of a drag or a write, as above.
        if (!reading.isNewest() || !active || activeCardRef.current || savingRef.current) return;
        const failed = failedRead(e, { hasBoard: !!boardRef.current, misses });
        misses = failed.misses;
        if (failed.show === 'page') {
          // An open panel goes away with the board and writes its draft.
          showLoadError(e);
          setBoard(null);
        } else if (failed.show === 'message' && pollErrorRef.current !== e.message) {
          // Shown once, so that it does not come back after it has been closed. The next
          // poll that works removes it.
          pollErrorRef.current = e.message;
          setError(e.message);
        }
      } finally {
        reading.end();
      }
    }

    const interval = setInterval(poll, POLL_MS);
    const off = onShown(() => { void poll(true); });
    return () => { active = false; clearInterval(interval); off(); };
  }, [projectName]);

  // The banner is about a file that the board does not have. If the board has been read
  // again since, there is nothing left to load, and the button would bring back an older
  // one.
  useEffect(() => {
    if (board) setPendingUpdate(p => (p && board.mtime >= p.board.mtime ? null : p));
  }, [board]);

  function applyPendingUpdate() {
    if (panelDirtyRef.current) {
      const ok = window.confirm(t('board.confirmDiscardReload'));
      if (!ok) return;
      setSelectedCardId(null); // closes the panel and drops its changes
    }
    if (pendingUpdate?.board) {
      setBoard(pendingUpdate.board);
    }
    setPendingUpdate(null);
  }

  const sensors = useSensors(
    // Not PointerSensor: it takes touch too, and would start a drag after a small movement
    // without waiting for the long press.
    useSensor(MouseSensor, { activationConstraint: { distance: 4 } }),
    // Long press on touch screens, otherwise scrolling starts a drag.
    useSensor(TouchSensor, { activationConstraint: { delay: 400, tolerance: 6 } })
  );

  // A changed file gives a banner and is read again. Other errors are shown as errors.
  function handleApiError(e: any, contextLabel: string) {
    setSaving(false);
    if (isFileConflict(e)) {
      setConflict({
        message: t('board.conflictMessage'),
        when: Date.now()
      });
      getBoard(projectName)
        .then(b => {
          setBoard(b);
          // Long enough to be noticed.
          setTimeout(() => {
            setConflict(prev => (prev && Date.now() - prev.when >= 5000 ? null : prev));
          }, 5500);
        })
        .catch(refetchErr => {
          setError(t('error.withContext', { context: contextLabel, message: refetchErr.message }));
        });
    } else {
      setError(e.message);
      // Only used for PUT /api/board. A 400 there means that the layout does not match the
      // file, and a 409 that the card cannot be moved. Nothing was written, so read the
      // file again.
      if (e && (e.status === 400 || e.status === 409)) {
        getBoard(projectName)
          .then(setBoard)
          .catch(refetchErr => {
            setError(t('error.withContext', { context: contextLabel, message: refetchErr.message }));
          });
      }
    }
  }

  function persist(updatedColumns: BoardColumn[]) {
    const current = boardRef.current;
    if (!current) return;
    const payload = {
      mtime: current.mtime,
      columns: updatedColumns.map(c => ({
        id: c.id,
        cards: c.cards.map(card => ({ id: card.id }))
      })),
      // Hidden cards count too, so with a filter a card dragged to Done could be archived
      // at once without the user seeing why.
      skipAutoArchive: isFilterActive(filters)
    };
    setSaving(true);
    const reqId = ++lastSaveRef.current;
    saveBoard(projectName, payload)
      .then(b => {
        if (reqId !== lastSaveRef.current) return;
        setBoard(prev => mergeWriteResponse(prev, b));
        setWriteNotices(b.notices ?? null);
        setSaving(false);
        setLastWriter('me');
        setLastWriteAt(b.mtime);
      })
      .catch(e => handleApiError(e, t('error.saveFailed')));
  }

  // For writes whose answer is a WHOLE board. handlePanelSave and handleHeaderUpdate get
  // one card back and do their own thing.
  //
  // - flash: (b) => id of a card to blink
  // - errorLabel: show the error on the board, with this text if it has none
  // - rethrow: pass the error on, for a panel that waits and shows it itself
  function runMutation(thunk: () => Promise<any>, { flash, errorLabel, rethrow }: { flash?: (b: any) => string | undefined; errorLabel?: string; rethrow?: boolean; } = {}) {
    setSaving(true);
    return thunk()
      .then(b => {
        // Keeps the fields that only GET /api/board carries.
        setBoard(prev => mergeWriteResponse(prev, b));
        setSaving(false);
        setLastWriter('me');
        setLastWriteAt(b.mtime);
        if (flash) {
          const id = flash(b);
          if (id) triggerFlash(id);
        }
      })
      .catch(e => {
        setSaving(false);
        if (e && e.status === 409) {
          getBoard(projectName).then(setBoard).catch(() => {});
        }
        if (errorLabel) setError(e.message || errorLabel);
        if (rethrow) throw e;
      });
  }

  // Saves from the panel. The checks and the retry are in lib/cardSave.ts. Here is only
  // what belongs to the board.
  //
  // The save is registered in `pendingSaves` BEFORE it is sent, and until it lands the
  // board draws the new values on top of the columns. `board` itself always has the values
  // of the file.
  //
  // The saver is created once per board, since it counts its readings, and reaches the
  // functions of the latest render through the ref.
  const saveHooksRef = useRef({ setWriteNotices, setLastWriter, setLastWriteAt, triggerFlash });
  saveHooksRef.current = { setWriteNotices, setLastWriter, setLastWriteAt, triggerFlash };
  const cardSaverRef = useRef<ReturnType<typeof createCardSaver> | null>(null);
  if (!cardSaverRef.current) {
    cardSaverRef.current = createCardSaver({
      project: projectName,
      board: () => boardRef.current,
      getBoard,
      patchCard,
      setBoard: next => setBoard(prev => next(prev as SaveBoard | null) as BoardData | null),
      started: () => setSaving(true),
      finished: landed => {
        setSaving(false);
        if (!landed) return;
        const h = saveHooksRef.current;
        // Shown on the board and not in the panel, so that it stays when the panel closes.
        h.setWriteNotices(landed.notices && landed.notices.length ? landed.notices : null);
        h.setLastWriter('me');
        h.setLastWriteAt(landed.mtime);
        h.triggerFlash(landed.cardId);
      },
    });
  }
  function handlePanelSave(cardId: string, sent: Edits, lockId: string | null | Promise<string | null>, force: boolean, relock: () => Promise<string | null>) {
    return cardSaverRef.current!(cardId, sent, { lockId, force, relock });
  }
  // A write of the item's own line (cardSave.ts → saveItem).
  function handlePanelItem(cardId: string, change: ItemChange, lockId: string | null | Promise<string | null>, relock: () => Promise<string | null>, textId?: string) {
    return cardSaverRef.current!.item(cardId, change, { lockId, relock, textId });
  }

  function handlePanelCreate(payload: Record<string, string | null>) {
    const current = boardRef.current;
    if (!current || !createInColumn) return Promise.reject(new Error(t('error.noCreateMode')));
    const body: Record<string, unknown> = { ...payload, column: createInColumn, mtime: current.mtime };
    if (createPosition !== null) body.position = createPosition;
    return runMutation(() => createCard(projectName, body), {
      flash: b => b.created?.id,
      rethrow: true
    });
  }

  function handlePanelArchive(cardId: string, lockId: string | null) {
    const current = boardRef.current;
    if (!current) return Promise.reject(new Error(t('error.noBoard')));
    return runMutation(() => archiveCard(projectName, cardId, lockId), { rethrow: true });
  }

  // Moves a card from the panel. The place is symbolic (top, under a heading, last) and is
  // counted on a FRESH board here: the panel may just have saved. The move is a PATCH with
  // column and position, so the panel's lock applies and the server sets the dates. The
  // answer has no layout, so the board is read again.
  async function handleCardMove(cardId: string, dest: CardSlot, lockId: string | null, force: boolean) {
    setSaving(true);
    try {
      const fresh = await getBoard(projectName);
      const position = cardMovePosition(fresh.columns, cardId, dest);
      const src = findColumnByCard(fresh.columns, cardId);
      if (position === null || !src) {
        setBoard(fresh);
        throw new Error(t('error.slotGone'));
      }
      const srcIdx = src.cards.findIndex(c => c.id === cardId);
      if (src.id === dest.columnId && srcIdx === position) {
        setBoard(fresh);
        return;
      }
      // After a 409 the move is tried again on a fresh board, but only if the place has the
      // same position there.
      const onConflict = async () => {
        const b = await getBoard(projectName);
        return cardMovePosition(b.columns, cardId, dest) === position ? b.mtime : null;
      };
      await patchCard(projectName, cardId, { column: dest.columnId, position, mtime: fresh.mtime }, lockId, force, onConflict);
      const after = await getBoard(projectName);
      setBoard(prev => mergeWriteResponse(prev, after));
      setLastWriter('me');
      setLastWriteAt(after.mtime);
      triggerFlash(cardId);
    } catch (e: any) {
      if (e && e.status === 409) getBoard(projectName).then(setBoard).catch(() => {});
      throw e;
    } finally {
      setSaving(false);
    }
  }

  function getCardMoveLayout(cardId: string) {
    if (!board) return [];
    return buildCardMoveLayout(board.columns, cardId).filter(g => !hiddenColIds.has(g.columnId));
  }

  function handlePanelDelete(cardId: string, lockId: string | null) {
    const current = boardRef.current;
    if (!current) return Promise.reject(new Error(t('error.noBoard')));
    return runMutation(() => deleteCard(projectName, cardId, lockId), { rethrow: true });
  }

  // Section headings are cards with isHeader=true, so changing and deleting them uses the
  // same endpoints. Returns a promise, so that the inline field can close when it is done.
  function handleCreateHeader(columnId: string, position: number, title: string) {
    const current = boardRef.current;
    if (!current) return Promise.resolve();
    const trimmed = (title || '').trim();
    if (!trimmed) return Promise.resolve();
    const body: { column: any; title: string; mtime: any; position?: number } = { column: columnId, title: trimmed, mtime: current.mtime };
    if (typeof position === 'number') body.position = position;
    return runMutation(() => createHeader(projectName, body), {
      errorLabel: t('error.createHeader'),
      rethrow: true
    });
  }

  function handleHeaderUpdate(headerId: string, newTitle: string) {
    const current = boardRef.current;
    if (!current) return;
    // After a 409 the change is tried again only if the heading itself is untouched: a name
    // that somebody else has given it is never overwritten.
    const before = findCard(current.columns, headerId)?.title;
    const onConflict = async () => {
      const b = await getBoard(projectName);
      return before !== undefined && findCard(b.columns, headerId)?.title === before ? b.mtime : null;
    };
    setSaving(true);
    patchCard(projectName, headerId, { title: newTitle, mtime: current.mtime }, null, false, onConflict)
      .then(({ mtime }) => {
        setSaving(false);
        setLastWriter('me');
        setLastWriteAt(mtime);
        return getBoard(projectName).then(setBoard);
      })
      .catch(e => {
        setSaving(false);
        if (e && e.status === 409) {
          getBoard(projectName).then(setBoard).catch(() => {});
        }
        setError(e.message || t('error.updateHeader'));
      });
  }

  // Moves a whole section: the heading and the cards under it. Always built from boardRef,
  // the whole board: the server refuses a layout where a card is missing, so a view with
  // cards hidden by a drag or a filter can never be saved.
  function handleMoveSection(headerId: string, dest: Parameters<MoveSection>[1]) {
    const current = boardRef.current;
    if (!current) return;
    // null: the heading is gone.
    const newColumns = computeSectionMove(current.columns, headerId, dest);
    if (!newColumns) return;
    setBoard({ ...current, columns: newColumns });
    persist(newColumns);
  }

  // Hidden columns are not listed.
  function getSectionMoveLayout(srcHeaderId: string) {
    if (!board) return [];
    return buildSectionMoveLayout(board.columns, srcHeaderId)
      .filter(g => !hiddenColIds.has(g.columnId));
  }

  // Counted on the WHOLE board: moving and deleting takes all cards under the heading, also
  // those that a filter hides.
  function getSectionCardCount(headerId: string) {
    if (!board) return 0;
    return Math.max(0, sectionCardIds(board.columns, headerId).size - 1);
  }

  // Gives the id of the column afterwards, or null when it was deleted. On an error the
  // board is read again, and the promise is rejected with a finished text.
  async function handleColumnOp(op: ColumnOp, signal?: AbortSignal): Promise<string | null> {
    const current = boardRef.current;
    if (!current) throw new Error(t('error.boardNotLoaded'));
    const ids = (b: { columns: BoardColumn[] }) => b.columns.map(c => c.id).join('\n');
    // The commit rewrites PLAN.md during the pause. The waiting write is tried again, but
    // only if the columns are the same.
    const onPauseConflict = async () => {
      const b = await getBoard(projectName);
      return ids(b) === ids(current) ? b.mtime : null;
    };
    const { mtime } = current;
    let result: any = null;
    const request = () => {
      if (op.action === 'add') return createColumn(projectName, { name: op.name, ...(op.before && { before: op.before }), mtime }, { signal, onPauseConflict });
      if (op.action === 'rename') return renameColumn(projectName, op.column.id, { name: op.name, mtime }, { signal, onPauseConflict });
      return deleteColumn(projectName, op.column.id, { signal });
    };
    try {
      await runMutation(() => request().then(r => (result = r)), { rethrow: true });
    } catch (e: any) {
      const fresh = await getBoard(projectName).catch(() => null);
      if (fresh) setBoard(fresh);
      throw new Error(columnErrorText(op, e, (fresh || current).columns));
    }
    const id: string | null = result.column?.id ?? null;
    // The id may still be stored as hidden, from a column that was removed from the file
    // earlier. Without this the new column would not be seen.
    if (op.action === 'add' && id) unhideCols([id]);
    return id;
  }

  // `from` is where the dialog was opened. Focus goes back there, or to the column that was
  // added or renamed.
  const [columnDialog, setColumnDialog] = useState<{ target: ColumnDialogTarget; from: 'settings' | 'header' } | null>(null);
  function closeColumnDialog(focusColumnId: string | null) {
    setColumnDialog(null);
    setFocusAfterDialog({ columnId: focusColumnId });
  }

  function handleHeaderDelete(headerId: string) {
    const current = boardRef.current;
    if (!current) return;
    runMutation(() => deleteCard(projectName, headerId), {
      errorLabel: t('error.deleteHeader')
    });
  }

  function triggerFlash(cardId: string) {
    setFlashCardId(cardId);
    setTimeout(() => {
      setFlashCardId(prev => (prev === cardId ? null : prev));
    }, 1200);
  }

  function handleDragStart(event: DragStartEvent) {
    const current = boardRef.current;
    if (!current) return;
    const id = event.active.id as string;
    for (const col of current.columns) {
      const idx = col.cards.findIndex(card => card.id === id);
      if (idx >= 0) {
        setActiveCard(col.cards[idx]);
        dragOriginRef.current = { cardId: id, columnId: col.id, index: idx };
        hasLeftSourceRef.current = false;
        // A heading is always dragged with its section.
        if (col.cards[idx].isHeader) {
          const drag = {
            headerId: id,
            sourceColumnId: col.id,
            count: Math.max(0, sectionCardIds(current.columns, id).size - 1),
          };
          const preview = initialPreview(current.columns, id);
          sectionDragRef.current = drag;
          sectionPreviewRef.current = preview;
          setSectionDrag(drag);
          setSectionPreview(preview);
        }
        return;
      }
    }
  }

  function endSectionDrag() {
    sectionDragRef.current = null;
    sectionPreviewRef.current = null;
    sectionPreviewAtRef.current = null;
    setSectionDrag(null);
    setSectionPreview(null);
  }

  // Only works out the preview place. `over` gives the target column, and the index is the
  // place of the card under the pointer, one further down when the pointer is below its
  // middle. sectionDragSlot then moves it to an allowed place. In the list view the drag
  // stays in the column.
  //
  // Two guards stop the placeholder from swinging back and forth. Every change of place
  // moves the cards under it, so `over` changes although the pointer has not moved:
  // - The place only changes when the pointer has moved since the last change. Without
  //   this, a drop between two cards was an endless loop.
  // - Over the space between cards the place is kept if it already is in the column,
  //   otherwise it goes last.
  function handleSectionDragOver({ over, activatorEvent, delta }: DragMoveEvent) {
    const drag = sectionDragRef.current;
    const cur = boardRef.current;
    if (!drag || !cur || !over) return;
    if (over.id === drag.headerId) return; // the pointer is on the placeholder
    // The pointer: where the drag started plus the movement. Not the middle of the drag
    // image, which is narrower than a list row.
    const start = pointerStart(activatorEvent as MouseEvent & TouchEvent);
    const mid = start ? { x: start.x + delta.x, y: start.y + delta.y } : null;
    const last = sectionPreviewAtRef.current;
    if (mid && last && Math.abs(mid.x - last.x) < 2 && Math.abs(mid.y - last.y) < 2) return;
    const overIsColumn = cur.columns.some(c => c.id === over.id);
    let colId = overIsColumn ? over.id : (findColumnByCard(cur.columns, over.id)?.id ?? null);
    if (expandedColId !== null) colId = drag.sourceColumnId;
    const col = colId ? cur.columns.find(c => c.id === colId) : null;
    if (!col || !col.writable || hiddenColIds.has(col.id)) return;
    setHoverColumnId(col.id);
    const prev = sectionPreviewRef.current;
    const cards = cardsWithout(col.cards, sectionCardIds(cur.columns, drag.headerId));
    const overIdx = overIsColumn ? -1 : cards.findIndex(c => c.id === over.id);
    if (overIdx < 0 && prev && prev.columnId === col.id) return;
    let rawIdx = cards.length;
    if (overIdx >= 0) {
      const below = mid && over.rect && mid.y > (over.rect.top + over.rect.height / 2);
      rawIdx = overIdx + (below ? 1 : 0);
    }
    const slotIndex = sectionDragSlot(cards, rawIdx);
    if (prev && prev.columnId === col.id && prev.slotIndex === slotIndex) return;
    const next = { columnId: col.id, slotIndex };
    sectionPreviewRef.current = next;
    sectionPreviewAtRef.current = mid;
    setSectionPreview(next);
  }

  function handleDragOver(event: DragOverEvent) {
    const { active, over } = event;
    // An event can arrive after the drag has ended.
    if (!activeCardRef.current) return;
    if (sectionDragRef.current) { handleSectionDragOver(event); return; }
    if (!over) {
      setHoverColumnId(null);
      return;
    }

    // The column itself, or the column of the card under the pointer.
    const cur = boardRef.current;
    if (cur) {
      const isCol = cur.columns.some(c => c.id === over.id);
      const colId = isCol ? over.id as string : (findColumnByCard(cur.columns, over.id)?.id ?? null);
      const origin = dragOriginRef.current;
      setHoverColumnId(colId);
      if (colId && origin && colId !== origin.columnId) {
        hasLeftSourceRef.current = true;
      }
    }

    setBoard(prev => {
      if (!prev) return prev;
      const activeCol = findColumnByCard(prev.columns, active.id);
      if (!activeCol || !activeCol.writable) return prev;

      let overCol = prev.columns.find(c => c.id === over.id);
      if (!overCol) overCol = findColumnByCard(prev.columns, over.id);
      if (!overCol || !overCol.writable) return prev;

      if (activeCol.id === overCol.id) return prev;

      // Show the card in the other column.
      const cols = prev.columns.map(c => ({ ...c, cards: [...c.cards] }));
      const src = cols.find(c => c.id === activeCol.id)!;
      const dst = cols.find(c => c.id === overCol.id)!;
      const cardIdx = src.cards.findIndex(card => card.id === active.id);
      if (cardIdx < 0) return prev;
      const [moved] = src.cards.splice(cardIdx, 1);
      if (over.id === dst.id) {
        // Dropped on the background of the column: last. With a filter, last is behind
        // cards that are not seen, where Done could archive the card at once. It then goes
        // before the first visible card, or on top.
        if (isFilterActive(filters)) {
          const firstVisibleIdx = dst.cards.findIndex(c => !c.isHeader && cardMatchesFilters(c, filters));
          dst.cards.splice(firstVisibleIdx >= 0 ? firstVisibleIdx : 0, 0, moved);
        } else {
          dst.cards.push(moved);
        }
      } else {
        const overIdx = dst.cards.findIndex(card => card.id === over.id);
        dst.cards.splice(overIdx >= 0 ? overIdx : dst.cards.length, 0, moved);
      }
      return { ...prev, columns: cols };
    });
  }

  function handleDragEnd(event: DragEndEvent) {
    const { active, over } = event;
    setActiveCard(null);
    setHoverColumnId(null);
    captureColumnScroll();
    setDragSeq(s => s + 1);
    const origin = dragOriginRef.current;
    dragOriginRef.current = null;
    hasLeftSourceRef.current = false;
    const drag = sectionDragRef.current;
    if (drag) {
      const preview = sectionPreviewRef.current;
      endSectionDrag();
      if (!over || !boardRef.current) return;
      // Counted from the WHOLE board, never from the drawn columns, where the cards of the
      // section are taken away. Null: dropped where the drag started.
      const dest = dropDest(boardRef.current.columns, drag.headerId, preview);
      if (dest) handleMoveSection(drag.headerId, dest);
      return;
    }
    if (!over || !origin) return;

    // From the ref: `board` in this closure is old.
    const current = boardRef.current;
    if (!current) return;

    const activeCol = findColumnByCard(current.columns, active.id);
    if (!activeCol || !activeCol.writable) return;

    let updated = current.columns;

    // Sorting within a column. Moves between columns have already been made by dragOver,
    // and `over.id === active.id` means that the card already is in its new place.
    const overIsColumn = current.columns.some(c => c.id === over.id);
    if (!overIsColumn && over.id !== active.id) {
      const overCol = findColumnByCard(current.columns, over.id);
      if (overCol && overCol.id === activeCol.id && overCol.writable) {
        const oldIdx = activeCol.cards.findIndex(c => c.id === active.id);
        const newIdx = activeCol.cards.findIndex(c => c.id === over.id);
        if (oldIdx >= 0 && newIdx >= 0 && oldIdx !== newIdx) {
          updated = current.columns.map(c =>
            c.id === activeCol.id ? { ...c, cards: arrayMove(c.cards, oldIdx, newIdx) } : c
          );
          setBoard(prev => ({ ...prev!, columns: updated }));
        }
      }
    }

    // The card is back where it started, but dragOver may have moved things on the way:
    // read the file instead of trusting the state.
    const finalCol = findColumnByCard(updated, active.id);
    const finalIdx = finalCol ? finalCol.cards.findIndex(c => c.id === active.id) : -1;
    if (finalCol && finalCol.id === origin.columnId && finalIdx === origin.index) {
      getBoard(projectName).then(setBoard).catch(() => {});
      return;
    }

    persist(updated);
  }

  // Settings are in the header of the app but drawn from here through a portal, because the
  // menu needs the columns. It is part of ALL the returns below, otherwise the button would
  // disappear while the board loads or has failed. The same goes for the agent names.
  const agentNames = useMemo(() => normalizeAgentNames(board?.agents), [board?.agents]);
  const withNames = (el: ReactNode) => <AgentNamesContext.Provider value={agentNames}>{el}</AgentNamesContext.Provider>;

  const settingsPortal = headerActionsEl
    ? createPortal(
        <SettingsMenu
          settings={settings}
          onSettingsChange={onSettingsChange}
          doneKeep={doneKeep}
          onDoneKeepChange={onDoneKeepChange}
          board={board}
          hiddenColIds={hiddenColIds}
          onToggleColHidden={toggleColHidden}
          // A built-in name is its own id, and without `before` the column gets its usual
          // place.
          onAddColumn={id => handleColumnOp({ action: 'add', name: id, before: null }).catch(e => setError(e.message))}
          onColumnDialog={target => setColumnDialog({ target, from: 'settings' })}
        />,
        headerActionsEl
      )
    : null;

  // Only when there is no board to show at all.
  if (error && !board) {
    return withNames(
      <div className="p-6 text-sm">
        {settingsPortal}
        {missingPath ? (
          <div className="mb-3 max-w-[560px] leading-normal">
            <div className="font-semibold">{t('board.fileMissingTitle', { project: projectName })}</div>
            {rich('board.fileMissing', {
              path: <code className="font-mono break-all">{missingPath}</code>,
              command: <code className="font-mono">wahss init</code>,
            })}
          </div>
        ) : (
          <div className="text-red-500 mb-2">{t('board.errorPrefix', { message: error })}</div>
        )}
        <button
          onClick={() => { setError(null); getBoard(projectName).then(setBoard).catch(showLoadError); }}
          className="px-3 py-1 surface border border-soft rounded-sm text-xs"
        >
          {t('common.retry')}
        </button>
      </div>
    );
  }
  if (!board) {
    return withNames(<div className="p-6 text-sm ink-muted">{settingsPortal}{t('board.loading', { project: projectName })}</div>);
  }

  // The drag handlers still read `board.columns` through boardRef, so that places are right
  // also when cards are hidden.
  const filtering = isFilterActive(filters);
  // Waiting saves are applied on top. `board.columns` has the values of the file.
  const viewColumns: BoardColumn[] = pendingSaves.overlay(board.columns, projectName);
  // A filter turns off dragging of headings, so the view is unfiltered during such a drag.
  const shownColumns = filtering
    ? viewColumns.map(c => ({ ...c, cards: filterCardsKeepingParentHeaders(c.cards, filters) }))
    : viewColumns;
  const renderColumns = reorderForDisplay<any>(
    (sectionDrag ? dragDisplayColumns(shownColumns, sectionDrag.headerId, sectionPreview) : shownColumns)
      .filter(c => !hiddenColIds.has(c.id))
  );
  // The counter includes the cards under the dragged heading.
  const extraCountFor = (colId: string) => (sectionDrag && sectionDrag.sourceColumnId === colId ? sectionDrag.count : 0);
  // Cards in the shown columns. A hidden column is not counted as filtered, and is always
  // empty.
  const totalCardCount = countCards(viewColumns.filter(c => !hiddenColIds.has(c.id)));
  const shownCardCount = filtering ? countCards(renderColumns) : totalCardCount;
  // "Saved after the commit" is only shown while a pause lasts. An ordinary save is over
  // too quickly and would only flicker.
  const pendingByCardId = new Map();
  if (pauseWait) for (const id of pendingSaves.pendingIds(projectName)) pendingByCardId.set(id, 'pending');
  for (const id of pendingSaves.failedIds(projectName)) pendingByCardId.set(id, 'failed');
  // Collapsed columns go to the LEFT, open ones to the right. If a column went back to its
  // fixed place among the others, the board would jump each time one is opened.
  //
  // In the list view Discovery, Waiting and Later stay to the left of the open column and
  // the rest go to the right.
  const LIST_EXTRA_IDS = ['discovery', 'waiting', 'later'];
  const orderedColumns = expandedColId !== null
    ? [
        ...renderColumns.filter(c => LIST_EXTRA_IDS.includes(c.id) && c.id !== expandedColId),
        ...renderColumns.filter(c => c.id === expandedColId),
        ...renderColumns.filter(c => !LIST_EXTRA_IDS.includes(c.id) && c.id !== expandedColId)
      ]
    : [
        ...renderColumns.filter(c => collapsedColIds.has(c.id)),
        ...renderColumns.filter(c => !collapsedColIds.has(c.id))
      ];
  // Collapsed columns next to each other share one strip.
  const renderItems: RenderItem[] = [];
  {
    let pendingSpines: BoardColumn[] = [];
    const flushSpines = () => {
      if (pendingSpines.length === 1) renderItems.push({ kind: 'spine', columns: pendingSpines });
      else if (pendingSpines.length > 1) renderItems.push({ kind: 'rail', columns: pendingSpines });
      pendingSpines = [];
    };
    for (const col of orderedColumns) {
      const isSpine = expandedColId !== null ? col.id !== expandedColId : collapsedColIds.has(col.id);
      if (isSpine) { pendingSpines.push(col); continue; }
      flushSpines();
      renderItems.push({ kind: expandedColId === col.id ? 'list' : 'column', columns: [col] });
    }
    flushSpines();
  }
  // The server decides which columns can be hidden. The list here is for an older server
  // that does not send it.
  const togglableDefs: { id: string; name: string }[] = board.togglableColumns || [
    { id: 'discovery', name: 'Discovery' },
    { id: 'waiting',   name: 'Waiting' },
    { id: 'later',     name: 'Later' }
  ];
  const togglableIds = new Set(togglableDefs.map(d => d.id));

  // Our own lock is not shown to us, but those of other tabs and the command line are.
  const ownLocker = 'ui-' + getUiSessionId();
  const visibleLocks = (board.locks || []).filter((lock: any) => {
    const l = lock && lock.locker;
    if (typeof l !== 'string') return true;
    if (l.startsWith('ui-') && l === ownLocker) return false;
    return true;
  });
  // For the lock mark on the card.
  const lockedByCardId = new Map();
  for (const lock of visibleLocks) {
    if (lock && lock.cardId) lockedByCardId.set(lock.cardId, lock.locker || t('card.unknownLocker'));
  }

  // Which column to mark as the target. The column where the drag started is marked only
  // after the pointer has been outside it, otherwise it would be marked at once.
  const dragTargetColId =
    activeCard !== null &&
    hoverColumnId &&
    (dragOriginRef.current?.columnId !== hoverColumnId || hasLeftSourceRef.current)
      ? hoverColumnId
      : null;

  return withNames(
    <div className="relative h-full flex flex-col">
      {settingsPortal}
      {/* In order of seriousness. */}
      <BannerStack>
        {/* The running server is older than its code. */}
        <StaleServerBanner server={board.server} />
        {/* Queued agent writes that failed. */}
        <QueueBanner queue={board.queue} columns={board.columns} />
        {/* Ids that are missing or broken after an edit by hand. */}
        <RepairBanner
          projectName={projectName}
          idIssues={board.repair?.idIssues || 0}
          panelOpen={!!selectedCardId || !!createInColumn}
          onRepaired={() => getBoard(projectName).then(setBoard).catch(e => setError(e.message))}
        />
      </BannerStack>
      {/* The status is built here, where its data is. It may shrink, so that the
          counter on the Filter button fits on a phone. */}
      <BoardToolbar
        writerStatus={
          (saving || pauseWait || (board.queue?.queued > 0) || (lastWriter && lastWriteAt) || visibleLocks.length > 0) && (
            <span className="min-w-0 overflow-hidden whitespace-nowrap" title={shortenPath(board.path)}>
              <WriterStatus
                saving={saving}
                pauseWait={pauseWait}
                queued={board.queue?.queued || 0}
                lastWriter={lastWriter}
                lastWriteAt={lastWriteAt}
                activeLocks={visibleLocks}
              />
            </span>
          )
        }
        filters={filters} onFiltersChange={setFilters}
        shownCount={shownCardCount} totalCount={totalCardCount}
        onOpenArchive={() => setArchiveOpen(true)}
      />
      {/* Somebody else wrote to the file first. The board has already been read again,
          and the button does it at once. */}
      {conflict && (
        <div
          data-fidelity="sync-banner"
          role="alert"
          className="sync-banner-conflict shrink-0 flex items-center gap-2.5 px-4 py-2.5 text-[13px]"
        >
          <Icon name="alert-triangle" size={15} stroke={2} className="text-(--prio-high)" />
          <div className="flex flex-col flex-1 min-w-0">
            <strong className="font-semibold">{t('board.conflictTitle', { name: agentName(agentNames, 'code') })}</strong>
            <span className="text-[12px] ink-muted">{conflict.message}</span>
          </div>
          <button
            type="button"
            onClick={() => {
              setConflict(null);
              getBoard(projectName).then(setBoard).catch(() => {});
            }}
            className="shrink-0 text-xs px-2 py-1 surface border rounded-sm hover:opacity-80 inline-flex items-center gap-1"
            style={{ borderColor: 'color-mix(in srgb, var(--ink) 32%, transparent)' }}
          >
            <Icon name="refresh-cw" size={12} stroke={2} /> {t('common.reload')}
          </button>
          <button
            type="button"
            onClick={() => setConflict(null)}
            className="shrink-0 p-0.5 rounded-sm ink-muted hover:bg-(--surface-2)"
            aria-label={t('common.close')}
          >
            <Icon name="x" size={14} />
          </button>
        </div>
      )}
      {/* The write WENT THROUGH, so this is neither an error nor has a button to
          reload. It only makes a loss visible while the user still remembers the
          change. */}
      {writeNotices && (
        <div
          data-fidelity="write-notice"
          role="status"
          className="shrink-0 flex items-start gap-2.5 px-4 py-2.5 text-[13px] surface-2 border-b border-soft"
        >
          <Icon data-fidelity="write-notice-icon" name="alert-triangle" size={15} stroke={2} className="shrink-0 mt-0.5 text-(--prio-medium)" />
          <div className="flex flex-col flex-1 min-w-0 gap-0.5">
            {writeNotices.map((n, i) => (
              <span key={i} data-fidelity="write-notice-text" className="text-xs ink-muted wrap-break-word">{n}</span>
            ))}
          </div>
          <button
            type="button"
            onClick={() => setWriteNotices(null)}
            // Not a background on hover: the banner already has that colour.
            className="shrink-0 p-0.5 rounded-sm ink-muted hover:opacity-70"
            aria-label={t('common.close')}
          >
            <Icon name="x" size={14} />
          </button>
        </div>
      )}
      {pendingUpdate && (
        <div
          data-fidelity="pending-update"
          role="status"
          className="shrink-0 box-border min-h-10 px-4 py-2.5 text-[12px] leading-[1.4] text-(--ink) border-b flex items-center gap-2.5 bg-[color-mix(in_srgb,var(--accent)_12%,var(--surface))] border-[color-mix(in_srgb,var(--accent)_40%,transparent)]"
        >
          <Icon name="refresh-cw" size={15} stroke={2} className="shrink-0 text-(--accent)" data-fidelity="pending-update-icon" />
          <span className="flex-1 min-w-0">
            {/* Only names a writer that the server knows: 'me' is the user's other
                device, 'code' an agent. */}
            {pendingUpdate.board?.writer === 'me'
              ? t('board.changedElsewhere')
              : pendingUpdate.board?.writer === 'code'
                ? t('board.changedBy', { name: agentName(agentNames, 'code') })
                : t('board.changedUnknown')}
          </span>
          <button type="button" onClick={applyPendingUpdate} className="banner-btn inline-flex items-center gap-1">
            <Icon name="refresh-cw" size={12} stroke={2} /> {t('common.reload')}
          </button>
          <button
            type="button"
            onClick={() => setPendingUpdate(null)}
            className="shrink-0 p-0.5 rounded-sm ink-muted hover:bg-(--surface-2) hover:text-(--ink)"
            aria-label={t('common.close')}
          >
            <Icon name="x" size={14} />
          </button>
        </div>
      )}
      {/* No banner for a change that was shown automatically: the header tells who
          wrote. */}
      {error && board && (
        <div className="px-4 py-2 bg-red-100 dark:bg-red-900/30 border-b border-red-300 dark:border-red-700 text-sm flex items-center justify-between gap-3">
          <span className="text-red-900 dark:text-red-200 flex items-center gap-1.5">
            <Icon name="alert-triangle" size={14} />
            {error}
          </span>
          <button
            onClick={() => setError(null)}
            className="text-xs ink-muted hover:underline"
          >
            {t('common.closeInline')}
          </button>
        </div>
      )}
      <DndContext
        sensors={sensors}
        collisionDetection={hybridCollisionDetection}
        modifiers={[]}
        // By default the columns are measured once when the drag starts, and scrolling
        // sideways then gives the wrong target.
        measuring={{ droppable: { strategy: MeasuringStrategy.Always } }}
        // Automatic scrolling during a drag gets stuck in Safari, and the places of the
        // columns no longer match the pointer. The user scrolls instead.
        autoScroll={false}
        // The default text describes dragging with the keyboard, which the board does not
        // have.
        accessibility={{ screenReaderInstructions: { draggable: t('board.screenReaderDrag') } }}
        onDragStart={handleDragStart}
        onDragOver={handleDragOver}
        // The place also changes when the pointer moves over the SAME card, and onDragOver
        // only comes when the target changes.
        onDragMove={(e) => { if (sectionDragRef.current) handleSectionDragOver(e); }}
        onDragEnd={handleDragEnd}
        onDragCancel={() => {
          endSectionDrag();
          setActiveCard(null);
          setHoverColumnId(null);
          captureColumnScroll();
          setDragSeq(s => s + 1);
          dragOriginRef.current = null;
          hasLeftSourceRef.current = false;
          // dragOver may have moved things: show what the file has.
          getBoard(projectName).then(setBoard).catch(() => {});
        }}
      >
        <div className="cols-scroll flex gap-3 overflow-x-auto p-3 flex-1">
          {renderItems.map(item => {
            // Each row has the id of its column as drop target, so dropping works as on a
            // single one.
            if (item.kind === 'rail') {
              return (
                <SpineRail
                  key={`rail-${item.columns.map(c => c.id).join('-')}:${dragSeq}`}
                  columns={item.columns}
                  onExpand={(colId) => (expandedColId !== null ? setExpandedColId(null) : toggleColCollapsed(colId))}
                  // No drops between columns in the list view.
                  acceptsDrop={expandedColId === null}
                  dragTargetColId={dragTargetColId}
                />
              );
            }
            const col = item.columns[0];
            // The list view takes the whole width.
            if (item.kind === 'list') {
              return (
                <ColumnListView
                  key={`${col.id}:${dragSeq}`}
                  column={col}
                  onSelectCard={setSelectedCardId}
                  onClose={() => setExpandedColId(null)}
                  onCreateCard={(colId, position) => {
                    setCreateInColumn(colId);
                    setCreatePosition(typeof position === 'number' ? position : null);
                    setSelectedCardId('__new__');
                  }}
                  onCreateHeader={handleCreateHeader}
                  onHeaderUpdate={handleHeaderUpdate}
                  onHeaderDelete={handleHeaderDelete}
                  onMoveSection={handleMoveSection}
                  getSectionMoveLayout={getSectionMoveLayout}
                  getSectionCardCount={getSectionCardCount}
                  sortStrategy={sectionDrag ? NO_SHIFT : undefined}
                  extraCount={extraCountFor(col.id)}
                  headerDragDisabled={filtering}
                  createInColumn={createInColumn}
                  createPosition={createPosition}
                />
              );
            }
            // A collapsed column. In the list view every OTHER column is one, and a click
            // then leaves the list view. A card can be dropped on it and goes last in the
            // column.
            if (item.kind === 'spine') {
              return (
                <SpineStrip
                  key={`${col.id}:${dragSeq}`}
                  column={col}
                  onExpand={() => (expandedColId !== null ? setExpandedColId(null) : toggleColCollapsed(col.id))}
                  acceptsDrop={expandedColId === null}
                  isDragTarget={dragTargetColId === col.id}
                />
              );
            }
            // Only optional and custom columns can be collapsed.
            const isTogglable = togglableIds.has(col.id) || col.custom === true;
            const can = columnActions(col, togglableIds);
            // The columns that tend to get long.
            const isExpandable = col.id === 'backlog' || col.id === 'discovery';
            return (
              <Column
                key={`${col.id}:${dragSeq}`}
                column={col}
                onSelectCard={setSelectedCardId}
                onCreateCard={(colId, position) => {
                  setCreateInColumn(colId);
                  setCreatePosition(typeof position === 'number' ? position : null);
                  setSelectedCardId('__new__');
                }}
                onCreateHeader={handleCreateHeader}
                onHeaderUpdate={handleHeaderUpdate}
                onHeaderDelete={handleHeaderDelete}
                onMoveSection={handleMoveSection}
                getSectionMoveLayout={getSectionMoveLayout}
                getSectionCardCount={getSectionCardCount}
                sortStrategy={sectionDrag ? NO_SHIFT : undefined}
                extraCount={extraCountFor(col.id)}
                headerDragDisabled={filtering}
                isDragTarget={dragTargetColId === col.id}
                dragDisabled={selectedCardId !== null || visibleLocks.length > 0}
                flashCardId={flashCardId}
                lockedByCardId={lockedByCardId}
                pendingByCardId={pendingByCardId}
                createInColumn={createInColumn}
                createPosition={createPosition}
                onCollapse={isTogglable ? () => toggleColCollapsed(col.id) : null}
                onExpand={isExpandable ? () => toggleColExpanded(col.id) : null}
                totalCardCount={columnCardCount(board.columns.find(c => c.id === col.id))}
                onRename={can.rename ? () => setColumnDialog({ target: { action: 'rename', column: col }, from: 'header' }) : null}
                onDelete={can.remove ? () => setColumnDialog({ target: { action: 'delete', column: col }, from: 'header' }) : null}
                // Says that Done only keeps the latest cards, and where the rest are.
                foot={col.id === 'done' && col.cards.some(c => !c.isHeader) ? (
                  <div data-fidelity="done-foot" className="column-foot">
                    <span>{t('board.doneFoot', { count: doneKeep })}</span>
                    <button type="button" className="column-foot-link" onClick={() => setArchiveOpen(true)}>{t('board.openArchive')}</button>
                  </div>
                ) : null}
              />
            );
          })}
        </div>
        <DragOverlay dropAnimation={null}>
          {activeCard && activeCard.isHeader ? (
            // A dragged heading is a pile with the number of cards, in the list view a
            // compact row.
            <div
              className={`section-pile ${expandedColId !== null ? 'section-pile--row' : ''}`}
              data-section-count={sectionDrag && sectionDrag.count > 0 ? sectionDrag.count : undefined}
            >
              <span className="section-pile-title">{activeCard.title}</span>
              {sectionDrag && sectionDrag.count > 0 && <span className="section-pile-chip">{tn('board.pile', sectionDrag.count)}</span>}
            </div>
          ) : activeCard ? (
            // In the list view a flat row, without the lifted look of a card.
            expandedColId !== null ? (
              <div className="rounded-md border border-soft surface-card px-3 py-1.5 text-[12px] font-medium max-w-[700px] truncate cursor-grabbing opacity-90">
                {activeCard.title}
              </div>
            ) : (
              <div className="card-drag-overlay rounded-lg border border-soft surface-card px-3 py-2 text-sm font-medium">
                {activeCard.title}
              </div>
            )
          ) : null}
        </DragOverlay>
      </DndContext>
      {/* Who is writing is shown in the header, see WriterStatus. */}
      {/* Opened by the plus in a column heading. */}
      {selectedCardId === '__new__' && createInColumn && (() => {
        const col = board.columns.find(c => c.id === createInColumn);
        return (
          <CardDetailPanel
            mode="create"
            card={null}
            columnName={col ? col.name : ''}
            columnId={col ? col.id : null}
            projectName={projectName}
            readOnly={false}
            onClose={() => { setSelectedCardId(null); setCreateInColumn(null); setCreatePosition(null); setPanelDirty(false); }}
            onCreate={handlePanelCreate}
            onDirtyChange={setPanelDirty}
            defaultAssigned={settings?.defaultAssigned ?? ''}
          />
        );
      })()}
      {selectedCardId && selectedCardId !== '__new__' && (() => {
        let selected: any = null;
        let columnName: string | null = null;
        let columnId: string | null = null;
        let columnReadOnly = false;
        // The file's card, without waiting saves. The panel applies them itself, so that it
        // knows what is in the file and what is on its way.
        for (const col of board.columns) {
          const c = col.cards.find(x => x.id === selectedCardId);
          if (c) { selected = c; columnName = col.name; columnId = col.id; columnReadOnly = !col.writable; break; }
        }
        // The card is gone from the file. The panel gets the last known card and `gone`: if
        // it has something unsaved it stays open and says so, otherwise it closes itself.
        // The panel decides and not the board, because `panelDirty` is one render old: when
        // a save fails because the card is gone, its fields become unsaved at the same
        // moment.
        let gone = false;
        if (selected) {
          lastSelectedRef.current = { id: selectedCardId, card: selected, columnName: columnName!, columnId, readOnly: columnReadOnly };
        } else {
          const last = lastSelectedRef.current;
          if (!last || last.id !== selectedCardId) return null;
          gone = true;
          ({ card: selected, columnName, columnId, readOnly: columnReadOnly } = last);
        }
        return (
          <CardDetailPanel
            // A new panel per card: the form, the draft and the lock belong to the card.
            key={selectedCardId}
            card={selected}
            columnName={columnName!}
            columnId={columnId}
            projectName={projectName}
            readOnly={columnReadOnly || selected.isHeader}
            onClose={() => { setSelectedCardId(null); setPanelDirty(false); }}
            onSave={handlePanelSave}
            onArchive={handlePanelArchive}
            onDelete={handlePanelDelete}
            onMove={handleCardMove}
            getMoveLayout={getCardMoveLayout}
            onItem={handlePanelItem}
            gone={gone}
            onDirtyChange={setPanelDirty}
          />
        );
      })()}
      {columnDialog && (
        <ColumnDialog
          target={columnDialog.target}
          columns={board.columns}
          waiting={pauseWait}
          onSubmit={handleColumnOp}
          onDone={closeColumnDialog}
          onCancel={() => closeColumnDialog(
            columnDialog.from === 'header' && columnDialog.target.action !== 'add' ? columnDialog.target.column.id : null
          )}
        />
      )}
      {archiveOpen && (
        <ArchiveView
          projectName={projectName}
          onClose={() => setArchiveOpen(false)}
        />
      )}
    </div>
  );
}
