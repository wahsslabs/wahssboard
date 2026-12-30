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
import CardDetailPanel, { type Resumed } from './CardDetailPanel.tsx';
import Icon from './Icon.tsx';
import ArchiveView from './ArchiveView.tsx';
import StaleServerBanner from './StaleServerBanner.tsx';
import RepairBanner from './RepairBanner.tsx';
import { moveDraft } from '../lib/drafts.ts';
import { moveRows } from '../lib/rowStore.ts';
import { cardKey } from '../lib/cardKey.ts';
import QueueBanner from './QueueBanner.tsx';
import BoardPlaceholder from './BoardPlaceholder.tsx';
import { stayFor } from '../lib/loading.ts';
import BannerStack from './BannerStack.tsx';
import BoardToolbar from './BoardToolbar.tsx';
import SettingsMenu from './SettingsMenu.tsx';
import TeamDialog, { type TeamDialogTarget } from './TeamDialog.tsx';
import ColumnDialog, { type ColumnDialogTarget } from './ColumnDialog.tsx';
import LooseCardsDialog from './LooseCardsDialog.tsx';
import { firstBoard, keepBoard, keptBoard, loadingSince } from '../lib/boardKeep.ts';
import { getBoard, saveBoard, patchCard, archiveCard, createCard, deleteCard, createHeader, createColumn, renameColumn, deleteColumn, applyOps, changeTeam, getTeam, subscribePauseWait, isWaitingForPause } from '../lib/api.ts';
import * as pendingSaves from '../lib/pendingSaves.ts';
import type { ItemChange } from '../lib/pendingSaves.ts';
import { createCardSaver, findCard, type SaveBoard } from '../lib/cardSave.ts';
import type { Edits } from '../lib/cardEdits.ts';
import { getUiSessionId } from '../lib/sessionId.ts';
import {
  cardMatchesFilters, filterCardsKeepingParentHeaders, reorderForDisplay,
  EMPTY_FILTERS, isFilterActive, countCards, placeAmongAll
} from '../lib/boardFilter.ts';
import type { BoardFilters } from '../lib/boardFilter.ts';
import { onShown } from '../lib/onShown.ts';
import { missingPlanPath, failedRead, oneAtATime, READ_LIMIT_MS } from '../lib/boardRead.ts';
import { subscribeFailures, failureIn, setFailure } from '../lib/newCardDrafts.ts';
import { mergePoll, mergeWriteResponse } from '../lib/boardMerge.ts';
import { computeSectionMove, sectionCardIds } from '../../server/section-move.ts';
import { colsToUnhide } from '../lib/hiddenColumns.ts';
import { columnErrorText, type ColumnOp } from '../lib/columnForm.ts';
import { canCollapse, columnRow, hasListView, hiddenOnBoard, isReviewOrDone, REDUCED_MOTION_QUERY, rightIds, scrollToShow } from '../lib/columnRow.ts';
import { MOBILE_UX_QUERY } from '../lib/useMobileUx.ts';
import { buildSectionMoveLayout, buildCardMoveLayout, cardMovePosition, headingAbove } from '../lib/sectionMoveLayout.ts';
import { looseErrorText, looseMove, looseOps, type LooseMove } from '../lib/looseCards.ts';
import type { CardSlot } from '../lib/sectionMoveLayout.ts';
import { cardsWithout, dragDisplayColumns, dropDest, initialPreview, sectionDragSlot } from '../lib/sectionDrag.ts';
import type { DragPreview } from '../lib/sectionDrag.ts';
import { dropPlace, type DropPlace } from '../lib/columnDrop.ts';
import { dropAgain } from '../lib/dropAgain.ts';
import { useColumnUiState } from '../lib/useColumnUiState.ts';
import { agentName, nameOf, readTeam, lastWriterOf, teamErrorText, type TeamOp } from '../lib/team.ts';
import { assignedForNew } from '../lib/assigned.ts';
import type { LastWriter } from '../lib/team.ts';
import { t, tn, rich } from '../lib/i18n.ts';
import { isFileConflict } from '../lib/serverText.ts';
import type { Member } from '../../server/team.ts';
import { TeamContext, useTeam } from '../lib/useTeam.ts';

// The board from GET /api/board and the answers from writes. The server adds more fields
// (server, repair, queue, locks …).
export type BoardData = { mtime: number; columns: BoardColumn[]; [k: string]: any };
// The heading that is dragged, its column, and how many cards are under it.
type SectionDrag = { headerId: string; sourceColumnId: string; count: number };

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
  const team = useTeam();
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
        <span className="flex items-center gap-1.5 text-(--accent-strong) font-semibold animate-pulse">
          <Icon name="bot" size={13} stroke={2} />
          <span>{t('status.writing', { name: agentName(team, 'code', { capital: true }) })}</span>
        </span>
      );
    }
  }
  if (lastWriter && lastWriteAt) {
    const iconName = lastWriter === 'code' ? 'bot' : lastWriter === 'me' ? 'user' : 'pencil';
    const label = lastWriter === 'code' ? t('status.editedByAgent', { name: agentName(team, 'code') })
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
  settings, onSettingsChange, doneKeep, onDoneKeepChange, onNameError, headerActionsEl
}: {
  projectName: string;
  filters: BoardFilters | undefined; onFiltersChange: (filters: BoardFilters) => void;
  settings: { defaultAssigned: string; theme: string; language: string; boardName: string };
  onSettingsChange: (patch: { defaultAssigned?: string; theme?: string; language?: string; boardName?: string }) => void;
  doneKeep: number; onDoneKeepChange: (value: number) => Promise<void>;
  // A name that was refused after its field was gone. Here the message would go with the board, when
  // the user changes project.
  onNameError: (message: string) => void;
  headerActionsEl: HTMLElement | null;
}) {
  const [board, setBoard] = useState<BoardData | null>(() => keptBoard(projectName));
  // The board is the kept one until the file has been read.
  const isKeptRef = useRef(board !== null);
  const [error, setError] = useState<string | null>(null);
  // Where the server looked for the missing PLAN.md.
  const [missingPath, setMissingPath] = useState<string | null>(null);
  // The error page is shown, and there is no board to read again.
  const loadFailedRef = useRef(false);
  const firstAskedRef = useRef(0);
  // When the loading that the placeholders show began.
  const [loadingFrom, setLoadingFrom] = useState(() => loadingSince(projectName));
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
  // The card that the panel goes on with after a repair gave it a new id.
  const [resumed, setResumed] = useState<{ id: string; form: Resumed } | null>(null);
  // The column of the form for a new card.
  const [createInColumn, setCreateInColumn] = useState<string | null>(null);
  // Where in the column the new card goes, among all its cards. Null lets the server choose.
  const [createPosition, setCreatePosition] = useState<number | null>(null);
  // The same place among the cards that are drawn, for the dashed box.
  const [createShownAt, setCreateShownAt] = useState<number | null>(null);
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
  // How many times the names were read or changed here (handleTeamOp).
  const nameChangesRef = useRef(0);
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
  const { hiddenColIds: storedHiddenIds, collapsedColIds, hydrated, toggleColHidden, unhideCols, toggleColCollapsed } =
    useColumnUiState(projectName);
  // The server decides which columns can be hidden. The list here is for an older server
  // that does not send it.
  const togglableDefs: { id: string; name: string }[] = board?.togglableColumns || [
    { id: 'discovery', name: 'Discovery' },
    { id: 'waiting',   name: 'Waiting' },
    { id: 'later',     name: 'Later' }
  ];
  const togglableIds = new Set(togglableDefs.map(d => d.id));
  const hiddenColIds = hiddenOnBoard(board?.columns || [], storedHiddenIds, togglableIds);
  // A column with cards must not be hidden: a card that ends up there would disappear from
  // the board. Runs only when the server's list of hidden columns is here, otherwise it
  // would act on an old cache. Counts all cards, not the filtered ones.
  useEffect(() => {
    if (!hydrated || !board) return;
    const ids = colsToUnhide(board.columns, storedHiddenIds);
    if (ids.length > 0) unhideCols(ids);
  }, [board, storedHiddenIds, hydrated]);
  // A column opened from the strip to the right grows out of view, so it is scrolled into it,
  // and focus goes to its button, since the one that was pressed is gone. Only after the
  // user's own press here: the ref is empty when the change comes from another tab.
  const rowRef = useRef<HTMLDivElement>(null);
  const openedFromStripRef = useRef<string | null>(null);
  function openFromStrip(colId: string) {
    if (board && rightIds(reorderForDisplay(board.columns)).has(colId)) openedFromStripRef.current = colId;
    toggleColCollapsed(colId);
  }
  useLayoutEffect(() => {
    const colId = openedFromStripRef.current;
    openedFromStripRef.current = null;
    const row = rowRef.current;
    const column = colId && row?.querySelector(`[data-col-scroll="${colId}"]`)?.closest('.cols-column');
    if (!row || !column) return;
    column.querySelector<HTMLElement>('[data-col-collapse]')?.focus({ preventScroll: true });
    const left = scrollToShow(column.getBoundingClientRect(), row.getBoundingClientRect(), 12);
    // At once on a touch screen too: a swipe up or down while the row is still moving could be
    // taken by the row. scrollBy and not scrollIntoView, which can also scroll up or down.
    const atOnce = [MOBILE_UX_QUERY, REDUCED_MOTION_QUERY].some(q => window.matchMedia(q).matches);
    if (left !== 0) row.scrollBy({ left, behavior: atOnce ? 'auto' : 'smooth' });
  }, [collapsedColIds]);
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
  // Not in the middle of a drag or a write: then the board shows what may never be saved.
  useEffect(() => () => {
    keepBoard(projectName, activeCardRef.current || savingRef.current ? null : boardRef.current);
  }, [projectName]);
  useLayoutEffect(() => {
    const saved = scrollRestoreRef.current;
    if (!saved) return;
    document.querySelectorAll<HTMLElement>('[data-col-scroll]').forEach((el) => {
      const v = saved[el.dataset.colScroll!];
      if (v != null) el.scrollTop = v;
    });
    scrollRestoreRef.current = null;
  }, [dragSeq]);

  // Focus after a dialog: a section heading, or else Settings, where the dialog was opened. A new or
  // renamed column is scrolled into view. In an effect, so that it has been drawn.
  const [focusAfterDialog, setFocusAfterDialog] = useState<{ columnId: string | null; headerId?: string } | null>(null);
  useEffect(() => {
    if (!focusAfterDialog) return;
    const { columnId: id, headerId } = focusAfterDialog;
    if (id) document.querySelector(`[data-col-scroll="${CSS.escape(id)}"]`)?.closest('.cols-column')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const heading = headerId ? document.querySelector<HTMLElement>(`[data-heading-row="${CSS.escape(headerId)}"]`) : null;
    (heading ?? document.querySelector<HTMLElement>('[data-fidelity="settings-button"]'))?.focus();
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
  const dragOriginRef = useRef<{ board: BoardData; columnId: string; index: number } | null>(null);
  // True once the pointer has been in another column, so that the first column is marked
  // too if it comes back.
  const hasLeftSourceRef = useRef(false);
  // The card is drawn at the top because the pointer is below the cards (lib/columnDrop.ts).
  const heldTopRef = useRef<{ columnId: string; place: DropPlace } | null>(null);

  function showLoaded(b: BoardData) {
    setBoard(b);
    if (b.writer && b.mtime) {
      setLastWriter(lastWriterOf(b.writer));
      setLastWriteAt(b.mtime);
    }
  }

  useEffect(() => {
    // The repeated reading below starts at once.
    if (isKeptRef.current) return;
    let cancelled = false;
    setBoard(null);
    setError(null);
    setPendingUpdate(null);
    // Do not show the previous project's writer while the new one loads.
    setLastWriter(null);
    setLastWriteAt(null);
    firstAskedRef.current = Date.now();
    // Not when a repeated reading has already shown the board: this answer is older.
    firstBoard(projectName)
      .then(async b => {
        const wait = stayFor(loadingFrom, performance.now());
        if (wait > 0) await new Promise(r => setTimeout(r, wait));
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
      const saves = pendingSaves.getVersion(), names = nameChangesRef.current;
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
        // old, that a queued write failed, that the last id has been repaired, or a name that
        // was changed in another project.
        const ownNames = nameChangesRef.current !== names;
        setBoard(prev => mergePoll(prev, fresh, { ownNames }));
        if (Math.abs(fresh.mtime - local.mtime) <= 1 && !isKeptRef.current) return; // no change
        isKeptRef.current = false;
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
          setBoard(prev => (prev ? { ...fresh, team: mergePoll(prev, fresh, { ownNames }).team } : fresh));
        }
      } catch (e: any) {
        // Not in the middle of a drag or a write, as above.
        if (!reading.isNewest() || !active || activeCardRef.current || savingRef.current) return;
        const failed = failedRead(e, { hasBoard: !!boardRef.current && !isKeptRef.current, misses });
        misses = failed.misses;
        if (failed.show === 'page') {
          // An open panel goes away with the board and writes its draft.
          showLoadError(e);
          setBoard(null);
        } else if ((failed.show === 'message' || isKeptRef.current) && pollErrorRef.current !== e.message) {
          // Shown once, so that it does not come back after it has been closed. The next
          // poll that works removes it.
          pollErrorRef.current = e.message;
          setError(e.message);
        }
      } finally {
        reading.end();
      }
    }

    if (isKeptRef.current) void poll();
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

  // Saves a drop. The whole order is sent, so if the file has changed since the board was read
  // only the dragged card or section is put on a fresh board and sent once more. `before` is
  // the board when the drag started.
  //
  // The board can be exchanged during the drag, by an earlier drop that lands or by a reading
  // that answers late, so it can be newer or older than `before`. The older mtime of the two is
  // sent. Only when they are the same reading, and the file is too, is the order written as it is.
  function persist(updatedColumns: BoardColumn[], draggedId: string, before: BoardData) {
    const layout = (columns: BoardColumn[]) => columns.map(c => ({
      id: c.id,
      cards: c.cards.map(card => ({ id: card.id }))
    }));
    const onConflict = async () => {
      const fresh: BoardData = await getBoard(projectName);
      const columns = dropAgain(draggedId, before.columns, updatedColumns, fresh.columns);
      return columns && { mtime: fresh.mtime, body: { columns: layout(columns) } };
    };
    const payload = {
      mtime: Math.min(before.mtime, boardRef.current?.mtime ?? before.mtime),
      columns: layout(updatedColumns),
      // Hidden cards count too, so with a filter a card dragged to Done could be archived
      // at once without the user seeing why.
      skipAutoArchive: isFilterActive(filters)
    };
    setSaving(true);
    const reqId = ++lastSaveRef.current;
    saveBoard(projectName, payload, onConflict)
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
  //
  // Over loose cards it only asks. The board is not changed before the answer, so there is
  // nothing to put back if the user cancels.
  function handleMoveSection(headerId: string, dest: Parameters<MoveSection>[1], before = boardRef.current) {
    const current = boardRef.current;
    if (!current || !before) return;
    // null: the heading is gone.
    const newColumns = computeSectionMove(current.columns, headerId, dest);
    if (!newColumns) return;
    const loose = looseMove(current.columns, headerId, dest);
    if (loose) { setLooseCards(loose); return; }
    setBoard({ ...current, columns: newColumns });
    persist(newColumns, headerId, before);
  }

  // The answer to the question above. One write, with the mtime of the board that the
  // operations were worked out on.
  const [looseCards, setLooseCards] = useState<LooseMove | null>(null);
  async function handleLooseMove(move: LooseMove, title: string, signal: AbortSignal): Promise<void> {
    const current = boardRef.current;
    if (!current) throw new Error(t('error.boardNotLoaded'));
    const ops = looseOps(current.columns, move, title);
    if (!ops) throw new Error(looseErrorText({}, true));
    const onConflict = async () => {
      const b: BoardData = await getBoard(projectName);
      const again = looseOps(b.columns, move, title);
      return again && { mtime: b.mtime, body: { ops: again } };
    };
    try {
      await runMutation(() => applyOps(projectName, { ops, mtime: current.mtime }, { signal, onConflict }), { rethrow: true });
    } catch (e: any) {
      const fresh: BoardData | null = await getBoard(projectName).catch(() => null);
      if (fresh) setBoard(fresh);
      // Without an answer it can still have been written.
      if (e.status === undefined && fresh?.columns.find(c => c.id === move.columnId)?.cards[0]?.id === move.headerId) return;
      throw new Error(looseErrorText(e, !!fresh && !looseOps(fresh.columns, move, title)));
    }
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

  const getHeadingAbove = (headerId: string) => headingAbove(boardRef.current?.columns ?? [], headerId);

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

  // `columnId` is the column that was added or renamed. It is scrolled into view.
  const [columnDialog, setColumnDialog] = useState<ColumnDialogTarget | null>(null);
  function closeColumnDialog(columnId: string | null) {
    setColumnDialog(null);
    setFocusAfterDialog({ columnId });
  }

  // A change of the people and agents, in every project. PLAN.md is only written when somebody is
  // removed and gives their cards away. Rejected with a finished text, the server's `code` and how many
  // cards everybody has (`counts`), after the list has been read again: somebody may be gone.
  async function handleTeamOp(op: TeamOp, signal?: AbortSignal): Promise<void> {
    const gives = op.action === 'delete' && !!op.giveTo;
    // Some of the cards may have been moved also when the answer is an error.
    const rereadIfGiven = async () => {
      const fresh = gives ? await getBoard(projectName).catch(() => null) : null;
      if (fresh) showLoaded(fresh);
    };
    try {
      const answer = await changeTeam(op, signal);
      showTeam(answer);
      await rereadIfGiven();
      const notices = [
        ...(gives && answer.moved?.cards ? [tn('team.given', answer.moved.cards, { to: nameOf(readTeam(answer.team).get(op.giveTo!)!), name: nameOf(op.member) })] : []),
        ...(answer.gained ? [tn('team.gained', answer.gained, { id: answer.member.id })] : []),
        ...(op.action !== 'rename' && !answer.member.builtIn && answer.unread?.length ? [t('team.unread', { projects: answer.unread.join(', '), id: answer.member.id })] : []),
      ];
      if (notices.length) setWriteNotices(notices);
    } catch (e: any) {
      const fresh = await getTeam().catch(() => null);
      if (fresh) showTeam(fresh);
      await rereadIfGiven();
      throw Object.assign(new Error(teamErrorText(e, readTeam((fresh ?? boardRef.current)?.team), gives)), { code: e.body?.code, counts: fresh?.team });
    }
  }
  function showTeam({ team: list }: { team: Member[] }) {
    nameChangesRef.current++;
    setBoard(prev => (prev ? { ...prev, team: list } : prev));
  }
  const [teamDialog, setTeamDialog] = useState<TeamDialogTarget | null>(null);

  function handleHeaderDelete(headerId: string) {
    const current = boardRef.current;
    if (!current) return;
    runMutation(() => deleteCard(projectName, headerId), {
      errorLabel: t('error.deleteHeader')
    });
  }

  // A repair gave cards new ids. What is written on them follows, and an open card stays open.
  // Returns false when the board could not be read.
  async function handleRepaired(changes: { oldId: string; newId: string }[], form?: Resumed): Promise<boolean> {
    // No poll in between: it would say that the open card is gone.
    setSaving(true);
    try {
      const fresh = await getBoard(projectName);
      for (const { oldId, newId } of changes) {
        const [from, to] = [cardKey(projectName, oldId), cardKey(projectName, newId)];
        moveDraft(from, to);
        moveRows(from, to);
      }
      setBoard(fresh);
      const open = changes.find(c => c.oldId === selectedCardIdRef.current);
      if (open) {
        if (form) setResumed({ id: open.newId, form });
        setSelectedCardId(open.newId);
      }
      return true;
    } catch (e: any) {
      setError(e.message);
      return false;
    } finally {
      setSaving(false);
    }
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
        dragOriginRef.current = { board: current, columnId: col.id, index: idx };
        heldTopRef.current = null;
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
    // On the background or a strip the section goes last, also in Review and Done, where a card
    // dropped on the strip goes first: at the top the heading would take over the loose cards.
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

  // As hybridCollisionDetection, but for a card from another column over an open Review or Done
  // the place in the column comes with the answer, in `data.place`.
  function detectCollisions(args: Parameters<typeof pointerWithin>[0]) {
    const collisions = hybridCollisionDetection(args);
    const origin = dragOriginRef.current;
    const y = args.pointerCoordinates?.y;
    if (y === undefined || !origin || sectionDragRef.current) return collisions;
    const onColumn = pointerWithin(args).find(c => isReviewOrDone(String(c.id)));
    if (!onColumn || onColumn.id === origin.columnId || onColumn.data?.droppableContainer.data.current?.isSpine) return collisions;
    const cards = (boardRef.current?.columns.find(c => c.id === onColumn.id)?.cards || []).flatMap(c => {
      const rect = args.droppableRects.get(c.id);
      return rect ? [{ id: c.id, top: rect.top, bottom: rect.bottom }] : [];
    });
    const box = document.querySelector(`[data-col-scroll="${onColumn.id}"]`)?.getBoundingClientRect();
    if (!box) return collisions;
    const held = heldTopRef.current;
    const place = dropPlace(y, box, cards, String(args.active.id), held && held.columnId === onColumn.id ? held.place : null);
    return place ? [{ ...onColumn, data: { ...onColumn.data, place } }] : collisions;
  }

  // The place for this event, which is also remembered while the card is drawn at the top. The
  // column is read from the collision: `over` can still be the one before.
  function takePlace(event: DragMoveEvent | DragOverEvent): DropPlace | null {
    const hit = event.collisions?.[0];
    const place: DropPlace | null = hit?.data?.place ?? null;
    heldTopRef.current = place?.below !== undefined ? { columnId: String(hit!.id), place } : null;
    return place && event.over?.id === hit!.id ? place : null;
  }

  // The place can change without a new target: from between two cards, or beside them, to below.
  function handleCardDragMove(event: DragMoveEvent) {
    if (!activeCardRef.current) return;
    const place = takePlace(event);
    if (place) moveDraggedCard(event, place);
  }

  function handleDragOver(event: DragOverEvent) {
    const { over } = event;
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

    moveDraggedCard(event, takePlace(event));
  }

  // Shows the card in the column under the pointer.
  function moveDraggedCard({ active, over }: DragMoveEvent | DragOverEvent, place: DropPlace | null) {
    if (!over) return;
    const originId = dragOriginRef.current?.columnId;
    setBoard(prev => {
      if (!prev) return prev;
      const activeCol = findColumnByCard(prev.columns, active.id);
      if (!activeCol || !activeCol.writable) return prev;

      let overCol = prev.columns.find(c => c.id === over.id);
      if (!overCol) overCol = findColumnByCard(prev.columns, over.id);
      if (!overCol || !overCol.writable) return prev;

      if (activeCol.id === overCol.id && !place) return prev;

      const cols = prev.columns.map(c => ({ ...c, cards: [...c.cards] }));
      const src = cols.find(c => c.id === activeCol.id)!;
      const dst = cols.find(c => c.id === overCol.id)!;
      const cardIdx = src.cards.findIndex(card => card.id === active.id);
      if (cardIdx < 0) return prev;
      const [moved] = src.cards.splice(cardIdx, 1);
      if (over.id === dst.id) {
        if (isReviewOrDone(dst.id) && dst.id !== originId) {
          // On the background, or on a strip, no place has been chosen. Review and Done then get
          // the card first, as when the server chooses, whatever the filter shows. Further
          // down in Done it would be archived before older cards.
          const idx = place?.before ? Math.max(0, dst.cards.findIndex(c => c.id === place.before)) : 0;
          if (dst === src && idx === cardIdx) return prev;
          dst.cards.splice(idx, 0, moved);
        } else if (isFilterActive(filters)) {
          // Dropped on the background of the column: last. With a filter, last is behind
          // cards that are not seen, where Done could archive the card at once. It then goes
          // before the first visible card, or on top.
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
      if (dest) handleMoveSection(drag.headerId, dest, origin?.board);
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
          // The columns with the mtime they were read with, never a newer one.
          setBoard({ ...current, columns: updated });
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

    persist(updated, String(active.id), origin.board);
  }

  // Settings are in the header of the app but drawn from here through a portal, because the
  // menu needs the columns. It is part of ALL the returns below, otherwise the button would
  // disappear while the board loads or has failed. The same goes for the people and agents.
  const team = useMemo(() => readTeam(board?.team), [board?.team]);
  const withNames = (el: ReactNode) => <TeamContext.Provider value={team}>{el}</TeamContext.Provider>;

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
          onColumnDialog={setColumnDialog}
          projectName={projectName}
          onTeamOp={handleTeamOp}
          onTeamDialog={setTeamDialog}
          onLateError={onNameError}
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
          onClick={() => { setError(null); setLoadingFrom(performance.now()); getBoard(projectName).then(setBoard).catch(showLoadError); }}
          className="px-3 py-1 surface border border-soft rounded-sm text-xs"
        >
          {t('common.retry')}
        </button>
      </div>
    );
  }
  if (!board) {
    return withNames(<>{settingsPortal}<BoardPlaceholder project={projectName} since={loadingFrom} /></>);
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
  // The columns give places among the cards they show.
  const placeIn = (colId: string, position: number) =>
    placeAmongAll(renderColumns.find(c => c.id === colId)?.cards ?? [], board.columns.find(c => c.id === colId)?.cards ?? [], position);
  const openCreate = (colId: string, position?: number) => {
    setCreateInColumn(colId);
    setCreateShownAt(position ?? null);
    setCreatePosition(position === undefined ? null : placeIn(colId, position));
    setSelectedCardId('__new__');
  };
  const createHeaderIn = (colId: string, position: number, title: string) => handleCreateHeader(colId, placeIn(colId, position), title);
  // The counter includes the cards under the dragged heading.
  const extraCountFor = (colId: string) => (sectionDrag && sectionDrag.sourceColumnId === colId ? sectionDrag.count : 0);
  // Cards in the shown columns. A hidden column is not counted as filtered, and is always
  // empty.
  const totalCardCount = countCards(viewColumns.filter(c => !hiddenColIds.has(c.id)));
  const assignees = board.columns.flatMap(c => c.cards.map(k => k.assigned));
  const shownCardCount = filtering ? countCards(renderColumns) : totalCardCount;
  // "Saved after the commit" is only shown while a pause lasts. An ordinary save is over
  // too quickly and would only flicker.
  const pendingByCardId = new Map();
  if (pauseWait) for (const id of pendingSaves.pendingIds(projectName)) pendingByCardId.set(id, 'pending');
  for (const id of pendingSaves.failedIds(projectName)) pendingByCardId.set(id, 'failed');
  const onRight = rightIds(renderColumns);
  const rowItems = columnRow<BoardColumn>(renderColumns, { collapsedIds: collapsedColIds, optionalIds: togglableIds, listId: expandedColId });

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
          onRepaired={handleRepaired}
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
        shownCount={shownCardCount} totalCount={totalCardCount} assignees={assignees}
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
            <strong className="font-semibold">{t('board.conflictTitle', { name: agentName(team, 'code') })}</strong>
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
          <Icon name="refresh-cw" size={15} stroke={2} className="shrink-0 text-(--accent-strong)" data-fidelity="pending-update-icon" />
          <span className="flex-1 min-w-0">
            {/* Only names a writer that the server knows: 'me' is the user's other
                device, 'code' an agent. */}
            {pendingUpdate.board?.writer === 'me'
              ? t('board.changedElsewhere')
              : pendingUpdate.board?.writer === 'code'
                ? t('board.changedBy', { name: agentName(team, 'code') })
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
        <div role="alert" className="px-4 py-2 bg-red-100 dark:bg-red-900/30 border-b border-red-300 dark:border-red-700 text-sm flex items-center justify-between gap-3">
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
        collisionDetection={detectCollisions}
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
        onDragMove={(e) => { if (sectionDragRef.current) handleSectionDragOver(e); else handleCardDragMove(e); }}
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
        <div ref={rowRef} className="cols-scroll flex gap-3 overflow-x-auto p-3 flex-1">
          {rowItems.map(item => {
            // Each row has the id of its column as drop target, so dropping works as on a
            // single one.
            if (item.kind === 'rail') {
              return (
                <SpineRail
                  key={`rail-${item.columns.map(c => c.id).join('-')}:${dragSeq}`}
                  columns={item.columns}
                  onExpand={(colId) => (expandedColId !== null ? setExpandedColId(null) : openFromStrip(colId))}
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
                  onCreateCard={openCreate}
                  onCreateHeader={createHeaderIn}
                  onHeaderUpdate={handleHeaderUpdate}
                  onHeaderDelete={handleHeaderDelete}
                  onMoveSection={handleMoveSection}
                  getSectionMoveLayout={getSectionMoveLayout}
                  getSectionCardCount={getSectionCardCount}
                  getHeadingAbove={getHeadingAbove}
                  sortStrategy={sectionDrag ? NO_SHIFT : undefined}
                  extraCount={extraCountFor(col.id)}
                  headerDragDisabled={filtering}
                  createInColumn={createInColumn}
                  createPosition={createShownAt}
                />
              );
            }
            // A collapsed column. In the list view every OTHER column is one, and a click
            // then leaves the list view. A card can be dropped on it (handleDragOver).
            if (item.kind === 'spine') {
              return (
                <SpineStrip
                  key={`${col.id}:${dragSeq}`}
                  column={col}
                  onExpand={() => (expandedColId !== null ? setExpandedColId(null) : openFromStrip(col.id))}
                  acceptsDrop={expandedColId === null}
                  isDragTarget={dragTargetColId === col.id}
                />
              );
            }
            return (
              <Column
                key={`${col.id}:${dragSeq}`}
                column={col}
                onSelectCard={setSelectedCardId}
                onCreateCard={openCreate}
                onCreateHeader={createHeaderIn}
                onHeaderUpdate={handleHeaderUpdate}
                onHeaderDelete={handleHeaderDelete}
                onMoveSection={handleMoveSection}
                getSectionMoveLayout={getSectionMoveLayout}
                getSectionCardCount={getSectionCardCount}
                getHeadingAbove={getHeadingAbove}
                sortStrategy={sectionDrag ? NO_SHIFT : undefined}
                extraCount={extraCountFor(col.id)}
                headerDragDisabled={filtering}
                isDragTarget={dragTargetColId === col.id}
                dragDisabled={selectedCardId !== null || visibleLocks.length > 0}
                flashCardId={flashCardId}
                lockedByCardId={lockedByCardId}
                pendingByCardId={pendingByCardId}
                createInColumn={createInColumn}
                createPosition={createShownAt}
                collapsesRight={onRight.has(col.id)}
                onCollapse={canCollapse(col, togglableIds) ? () => toggleColCollapsed(col.id) : null}
                onExpand={hasListView(col.id) ? () => toggleColExpanded(col.id) : null}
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
            onClose={() => { setSelectedCardId(null); setCreateInColumn(null); setCreatePosition(null); setCreateShownAt(null); setPanelDirty(false); }}
            onCreate={handlePanelCreate}
            onDirtyChange={setPanelDirty}
            defaultAssigned={assignedForNew(settings?.defaultAssigned ?? '', team)}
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
            onClose={() => { setSelectedCardId(null); setResumed(null); setPanelDirty(false); }}
            resume={resumed?.id === selectedCardId ? resumed.form : null}
            idIssues={board.repair?.idIssues || 0}
            onRepaired={handleRepaired}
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
          target={columnDialog}
          columns={board.columns}
          waiting={pauseWait}
          onSubmit={handleColumnOp}
          onDone={closeColumnDialog}
          onCancel={() => closeColumnDialog(null)}
        />
      )}
      {looseCards && (
        <LooseCardsDialog
          move={looseCards}
          waiting={pauseWait}
          onSubmit={handleLooseMove}
          onDone={() => { setLooseCards(null); setFocusAfterDialog({ columnId: null, headerId: looseCards.headerId }); }}
        />
      )}
      {teamDialog && (
        <TeamDialog
          target={teamDialog}
          onSubmit={handleTeamOp}
          onDone={() => { setTeamDialog(null); setFocusAfterDialog({ columnId: null }); }}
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
