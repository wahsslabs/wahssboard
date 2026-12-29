import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import HtmlEditor from './HtmlEditor.tsx';
import MarkdownText from './MarkdownText.tsx';
import CardComments from './CardComments.tsx';
import CardChecklist from './CardChecklist.tsx';
import { composing } from './FormDialog.tsx';
import LooseTexts from './LooseTexts.tsx';
import Icon, { columnIconName } from './Icon.tsx';
import { getUiSessionId } from '../lib/sessionId.ts';
import { subscribePauseWait, isWaitingForPause } from '../lib/api.ts';
import { readDraft, draftEdits, persistDraft, draftTime } from '../lib/drafts.ts';
import { openNewCard, setFailure } from '../lib/newCardDrafts.ts';
import { write, open, send, drop, sendable, newTextId, hasUnsent, onlyOnWay, onlyUnseen, looseTexts, toChange, slotKind, type Kind, type Rows, type Slot } from '../lib/rowEdits.ts';
import { safeHtml } from '../lib/safeHtml.ts';
import { cardKey } from '../lib/cardKey.ts';
import { caretBox } from '../lib/caret.ts';
import * as rowStore from '../lib/rowStore.ts';
import { shown, setField, unsaved, clashes, keepMine, takeTheirs, afterSave, textField, isMarkdownCard, type Edits, type CardLike } from '../lib/cardEdits.ts';
import * as pendingSaves from '../lib/pendingSaves.ts';
import { closeCard } from '../lib/cardSave.ts';
import type { ItemChange } from '../lib/pendingSaves.ts';
import { askForLock, writeWithLock } from '../lib/cardLock.ts';
import { readPanelLarge, savePanelLarge } from '../lib/panelSize.ts';
import RepairBanner from './RepairBanner.tsx';
import MoveMenu from './MoveMenu.tsx';
import { cardSlotLabel, type CardSlot } from '../lib/sectionMoveLayout.ts';
import { assignedPanelOptions } from '../lib/assigned.ts';
import { agentName, genitive, type Team } from '../lib/team.ts';
import { useTeam } from '../lib/useTeam.ts';
import { t, locale, type Key } from '../lib/i18n.ts';
import { priorityOptions, sizeOptions, typeOptions, withUnknownOption } from '../lib/fieldLabels.ts';

// The empty option means no value.
const withNone = (options: { value: string; label: string }[]) => [{ value: '', label: t('common.noneOption') }, ...options];

// The names of the fields in the banner about a clash, the same as above the fields.
const FIELD_LABELS: { field: string; key: Key }[] = [
  { field: 'title', key: 'panel.title' }, { field: 'description', key: 'panel.text' }, { field: 'markdown', key: 'panel.text' },
  { field: 'priority', key: 'panel.value' }, { field: 'type', key: 'panel.type' },
  { field: 'assigned', key: 'panel.assigned' }, { field: 'size', key: 'panel.size' }, { field: 'planned', key: 'panel.planned' },
];
const fieldLabel = (field: string) => {
  const found = FIELD_LABELS.find(x => x.field === field);
  return found ? t(found.key) : field;
};

const TAB_STOPS = ['a[href]', 'button', 'input', 'select', 'textarea', '[contenteditable="true"]', '[tabindex="0"]'].join();

// The panel where a card is changed (`mode` 'edit') or created ('create'). It is opened for
// a new card from the plus in a column heading. Dragging on the board is off while the
// panel is open.

// `by` is a writer as the server names it. `me` is the user's own other DEVICE and must not
// be named as an agent.
function pendingWriterLabel(by: string, team: Team) {
  if (by === 'me') return t('panel.otherDevice');
  return agentName(team, by, { capital: true });
}

// A lock taken by a panel starts with `ui-`, one id per tab (lib/sessionId.ts). If such a
// lock blocks this panel, the holder is the user's own other tab or device and not an
// agent. `conflict` is the server's 423 answer from POST /api/lock.
function lockedByOwnDevice(conflict: { locker?: string } | null) {
  return String(conflict?.locker || '').startsWith('ui-');
}

// What the panel had when a repair gave the card a new id: the form, and the draft that it offered.
export type Resumed = { edits: Edits; offer: { edits: Edits; savedAt: number } | null };

/** Creating needs onCreate. Editing needs onSave, onArchive and onDelete, and for
   moving onMove and getMoveLayout. */
export default function CardDetailPanel({ mode = 'edit', card, columnName, columnId, projectName, readOnly, onClose, onSave, onCreate, onArchive, onDelete, onDirtyChange, onMove = undefined, getMoveLayout = undefined, onItem = undefined, gone = false, resume = null, idIssues = 0, onRepaired = undefined, defaultAssigned = '' }: {
    mode?: string; card?: any; columnName?: string; columnId?: string | null;
    projectName: string; readOnly?: boolean; onClose: () => void;
    // `sent` is the changes to save (cardEdits.unsaved). `lockId` is a promise while the
    // answer about the lock is on its way (see startSave).
    onSave?: (cardId: string, sent: Edits, lockId: string | null | Promise<string | null>, force: boolean, relock: () => Promise<string | null>) => Promise<{ card: any }>;
    onCreate?: (payload: Record<string, string | null>) => Promise<unknown>;
    onArchive?: (cardId: string, lockId: string | null) => Promise<unknown>;
    onDelete?: (cardId: string, lockId: string | null) => Promise<unknown>;
    onDirtyChange?: (dirty: boolean) => void;
    // A change of a checklist item or a comment. `textId` is the text from a row field that
    // it carries.
    onItem?: (cardId: string, change: ItemChange, lockId: string | null | Promise<string | null>, relock: () => Promise<string | null>, textId?: string) => Promise<unknown>;
    // The card is no longer in the file, and `card` is the last known one. The panel stays
    // open as long as it has something unsaved, so that it can be copied.
    gone?: boolean;
    // The card got a new id while it was open: go on with what was in the form.
    resume?: Resumed | null;
    idIssues?: number;
    onRepaired?: (changes: { oldId: string; newId: string }[], form: Resumed) => Promise<boolean>;
    onMove?: (cardId: string, dest: any, lockId: string | null, force: boolean) => Promise<any>;
    getMoveLayout?: (cardId: string) => any[];
    defaultAssigned?: string;
  }) {
  const isCreate = mode === 'create';
  const team = useTeam();
  const codeName = agentName(team, 'code');

  // ── The form: a list of changes (lib/cardEdits.ts) ──
  //
  // The panel only stores what the user has changed, field → { from, value }, and reads the
  // rest from the card. An untouched field therefore follows the file, and there is no old
  // value that a save could write over somebody else's change. `from` is the file's value
  // when the change began: if the file has another value now, both sides have changed the
  // field, and the banner is shown.
  //
  // The card that the panel SEES is the file's card with waiting saves applied
  // (pendingSaves.overlayCard), so a panel opened during a write pause shows what waits and
  // counts none of it as changed. It is worked out each time (`seen`) from what waits right
  // then, not from the latest render. When a save fails its fields are unsaved at the same
  // moment, also if the panel goes away before it is drawn again. Otherwise the draft would
  // be written for a card that looks saved.
  //
  // A NEW card is the same thing on top of an empty card with the default assignee. That is
  // not something the user wrote, so an untouched form is not changed. It is read once, so
  // that a new setting does not change the value while the panel is open.
  const [blank] = useState<Record<string, string>>(() => ({ assigned: defaultAssigned }));
  useSyncExternalStore(pendingSaves.subscribe, pendingSaves.getVersion);
  const fileRef = useRef<CardLike>(null);
  fileRef.current = isCreate ? blank : card;
  const seen = (): CardLike => (isCreate ? fileRef.current : pendingSaves.overlayCard(fileRef.current, projectName));
  const base = seen();
  const [edits, setEditsState] = useState<Edits>(() => unsaved(resume?.edits ?? {}, base));
  // Late answers read the changes from here and the card from `seen()`, not from the render
  // they were made in. Only one function writes the changes, and it writes the ref first.
  const editsRef = useRef<Edits>(edits);
  function writeEdits(next: (prev: Edits) => Edits) {
    editsRef.current = next(editsRef.current);
    setEditsState(editsRef.current);
  }
  const change = (field: string, value: string) => writeEdits(prev => setField(prev, seen(), field, value, isCreate ? {} : pendingSaves.pendingEdits(projectName, card?.id)));
  const { title, description, markdown, priority, type, assigned, size, planned } = shown(base, edits);
  // The text is one of two fields (cardEdits.ts → EDIT_FIELDS): one line in the editor, or
  // a whole Markdown text (MarkdownText.tsx). A change that has begun decides which one is
  // shown, also when the text has changed kind in the file, so that what the user wrote
  // stays in its field while the banner shows the file's.
  const textKind = isCreate ? 'description' : textField(base, edits);
  // Whether the Markdown text is being edited: chosen with the button, or because a change
  // already exists (a restored draft, a failed save).
  const [textEditing, setTextEditing] = useState(false);
  const editingText = textEditing || 'markdown' in edits;
  // A save of the whole text waits: the card shows the new text, but the rows of the items
  // are the file's. The boxes are not drawn until it has landed.
  const textPending = !isCreate && !!card?.id && 'markdown' in pendingSaves.pendingEdits(projectName, card.id);
  // The texts in the row fields (lib/rowEdits.ts). What is on its way is read from the
  // queue.
  const rowsId: string | null = isCreate ? null : card?.id ?? null;
  const rowsKey = rowsId && cardKey(projectName, rowsId);
  const rows = useSyncExternalStore(rowStore.subscribe, () => rowStore.getRows(rowsKey));
  const unsentRows = () => hasUnsent(rowStore.getRows(rowsKey), pendingSaves.pendingTexts(projectName, rowsId));
  // The card waits to be archived or deleted and is closed for input, also when it has been
  // opened again.
  const closingKind = pendingSaves.closingOf(projectName, rowsId);
  const closing = closingKind !== null;
  // Sends a text to `slot`. It is dropped when the write has landed. If the write fails it
  // is shown in the box (LooseTexts). A locked row takes nothing: the text stays.
  function sendText(id: string, slot: Slot = id) {
    const e = rowStore.getRows(rowsKey)[id];
    if (!e || e.text.trim() === '' || !sendable(slot, seen())) return;
    const textId = newTextId();
    rowStore.updateRows(rowsKey, r => send(r, id, textId, slot));
    // The body is made from the stored text, so what is sent is what is shown if it fails.
    sendItem(toChange(slot, rowStore.getRows(rowsKey)[textId].text), textId).catch(() => {});
  }
  const rowProps = {
    rows,
    waiting: isWaitingForPause(projectName),
    onWrite: (id: string, text: string) => rowStore.updateRows(rowsKey, r => write(r, id, text)),
    onOpen: (slot: Slot, from: string) => rowStore.updateRows(rowsKey, r => open(r, slot, from)),
    onDiscard: (id: string) => rowStore.updateRows(rowsKey, r => drop(r, id)),
    onSend: sendText,
  };
  // Everything that is not on its way is thrown away.
  const discardRows = () => rowStore.updateRows(rowsKey, r => onlyOnWay(r, pendingSaves.pendingTexts(projectName, rowsId)));
  // Archiving and deleting takes what is unsent with it, and the question says so.
  const withUnsent = (question: string) => (unsentRows() ? `${question}\n\n${t('panel.unsentLost')}` : question);
  // On a Markdown card the boxes are in the text, so there are no fields for the checklist.
  const markdownCard = textKind !== 'description' || isMarkdownCard(base);
  const rowFields: Kind[] = isCreate || readOnly || card?.isHeader ? [] : markdownCard ? ['comment'] : ['comment', 'item'];
  const loose = looseTexts(rows, pendingSaves.pendingTexts(projectName, rowsId), base, { fields: rowFields, markdown: markdownCard, gone });
  const looseProps = { canSend: (slot: Slot) => sendable(slot, base), onWrite: rowProps.onWrite, onDiscard: rowProps.onDiscard, onSend: sendText };
  const dirty = Object.keys(unsaved(edits, base)).length > 0 || unsentRows();
  // The fields changed on both sides. Worked out at every render, so the banner has no
  // state of its own that could be left behind. A card that is gone has its own message.
  const clashFields = isCreate || gone ? [] : clashes(edits, base);
  // The other text is shown in the banner: nobody should choose "Keep mine" without having
  // read what is overwritten.
  const clashText = clashFields.some(f => f === 'description' || f === 'markdown');

  // A draft with changes that the file does not have is offered in a banner, neither put in
  // silently nor thrown away. Read once: the panel is a new instance per card.
  // Text in a new card is kept too, so that it survives when the project is changed or the
  // board goes away under the panel. Its drafts are in lib/newCardDrafts.ts.
  const [newCard] = useState(() => (isCreate ? openNewCard(projectName, blank) : null));
  const draftId: string | undefined = card?.id && cardKey(projectName, card.id);
  const [offer, setOfferState] = useState<{ edits: Edits; savedAt: number } | null>(() => {
    if (newCard) return newCard.offered;
    // The stored draft has the form in it too, and only the rest is still a question.
    const draft = resume ? resume.offer : readDraft(draftId);
    const offered = unsaved(resume ? resume.offer?.edits ?? {} : draftEdits(draft, base), base);
    return Object.keys(offered).length > 0 ? { edits: offered, savedAt: typeof draft?.savedAt === 'number' ? draft.savedAt : Date.now() } : null;
  });
  const offerRef = useRef(offer);
  function setOffer(next: { edits: Edits; savedAt: number } | null) {
    offerRef.current = next;
    setOfferState(next);
  }

  // The draft (lib/drafts.ts → persistDraft) is written shortly after the last change, when
  // a save starts, and when the panel goes away, however that happens. Text written while a
  // save is on its way therefore survives.
  //
  // `knownDraftRef` is the draft that this panel read or wrote. If the card is open in
  // another tab there may be another one, which a panel without text of its own leaves
  // alone.
  const knownDraftRef = useRef<number | null | undefined>(undefined);
  if (knownDraftRef.current === undefined) knownDraftRef.current = draftTime(draftId);
  // The draft has moved to the card's new id. Written again under the old one, it could be offered
  // to another card, since such an id comes from the place in the file.
  const movedRef = useRef(false);
  function persist() {
    if (movedRef.current) return;
    if (newCard) { newCard.write(editsRef.current); return; }
    if (!draftId) return;
    knownDraftRef.current = persistDraft(draftId, seen(), {
      offer: offerRef.current?.edits ?? null,
      pending: pendingSaves.pendingEdits(projectName, card.id),
      edits: editsRef.current,
      known: knownDraftRef.current,
    });
  }
  useEffect(() => {
    const handle = setTimeout(persist, 400);
    return () => clearTimeout(handle);
  }, [edits, offer]);
  useEffect(() => () => persist(), []);
  // Another tab was offered the draft of this new card and has taken it or thrown it away.
  // The text is still here, so it is written again.
  useEffect(() => {
    if (!newCard) return;
    const onStorage = (e: StorageEvent) => { if ((e.key === null || e.key === newCard.storageKey) && e.newValue === null) persist(); };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [newCard]);

  function restoreDraft() {
    const offered = offerRef.current;
    if (!offered) return;
    // Only the fields that the draft changed, with their starting values: if the file has
    // changed them since, it shows as a clash.
    writeEdits(prev => (newCard ? newCard.restore(prev) : { ...prev, ...offered.edits }));
    setOffer(null);
  }
  function discardDraft() {
    setOffer(null);
    if (newCard) newCard.discardOffered(); else persist();
  }

  const [saving, setSaving] = useState(false);
  // 'save' | 'create' | 'archive' | 'move' | 'delete'
  const [saveKind, setSaveKind] = useState<string | null>(null);
  // A write waits for a commit hook. An ordinary save closes the panel then (see below
  // `startSave`), since the card shows the new values. Creating, moving, archiving and
  // deleting stay in the panel with a message.
  const [pauseWait, setPauseWait] = useState(() => isWaitingForPause(projectName));
  useEffect(() => subscribePauseWait((proj, waiting) => {
    if (proj === projectName) setPauseWait(waiting);
  }), [projectName]);
  const [{ error, code: errorCode }, setErrorState] = useState<{ error: string | null; code?: string }>({ error: null });
  // The server's text about an unknown card has its id, which says nothing here.
  const setError = (text: string | null, code?: string) => setErrorState({ error: code === 'card-unknown' ? t('panel.goneTitle') : text, code });
  // What the user wanted to do must survive the banner about a clash. Otherwise "Keep mine"
  // would only save, and an archiving that the user has already confirmed would never
  // happen. Set when Archive or Move saves first. Cleared when it is done, on any other
  // error, by an ordinary save, and when the user takes the file's version.
  const pendingActionRef = useRef<{ kind: 'archive'; seen: Rows } | { kind: 'move'; dest: CardSlot } | null>(null);
  // The banner gets focus when it has stopped a save. In an effect, because it may come
  // with the next render.
  const conflictRef = useRef<HTMLDivElement>(null);
  const focusConflictRef = useRef(false);
  useEffect(() => {
    if (!focusConflictRef.current || !conflictRef.current) return;
    focusConflictRef.current = false;
    conflictRef.current.focus();
  });
  const [moveMenuOpen, setMoveMenuOpen] = useState(false);
  const moveButtonRef = useRef<HTMLButtonElement>(null);
  // Focus back to the button after a move. The button is off while saving and takes no
  // focus until it is drawn enabled.
  const [refocusMove, setRefocusMove] = useState(false);
  useEffect(() => {
    if (!refocusMove || saving) return;
    setRefocusMove(false);
    if (moveButtonRef.current) moveButtonRef.current.focus();
  }, [refocusMove, saving]);

  // The lock held while the panel is open. Null: no lock (a new card, an error, or somebody
  // else has it).
  const lockIdRef = useRef<string | null>(null);
  // The answer about the lock while it is on its way: gives the lockId, or null.
  const lockWaitRef = useRef<Promise<string | null> | null>(null);
  // `acquire` from the effect below: a write refused without a lock asks again.
  const acquireRef = useRef<() => Promise<string | null>>(async () => null);
  // The panel's key as a holder in pendingSaves.
  const lockOwnerRef = useRef<object | null>(null);
  const [lockBlocked, setLockBlocked] = useState<{ conflict: { locker?: string } | null } | null>(null); // somebody else holds the card
  // Somebody tried to write to THIS card while the panel holds the lock. The banner lets
  // the user save and close, so that the other write can go through.
  const [pendingWriter, setPendingWriter] = useState<{ by: string } | null>(null);
  // "Force": save although somebody else holds the lock. The server still answers 423 if
  // the holder has refreshed the lock recently. Only the lock is passed: the comparison
  // with the file's fields applies as always.
  const [forceWrite, setForceWrite] = useState(false);

  // The "not saved" mark goes away when the card is opened, and when the panel closes.
  useEffect(() => {
    if (!card?.id || isCreate) return;
    pendingSaves.clearFailed(projectName, card.id);
    return () => pendingSaves.clearFailed(projectName, card.id);
  }, [card?.id, projectName, isCreate]);

  // A save can wait for minutes during a pause, and the user can close the panel. Each save
  // takes a token. If the panel closes the save is detached, and its late answer does not
  // touch a panel that is no longer its own.
  //
  // The lock follows the save and not the panel: the save has its own hold on it
  // (lib/pendingSaves.ts) until `finish()`, so that nobody else can take the card in between.
  const saveTokenRef = useRef(0);
  // The token of the operation that is running, or 0. Stops a double Cmd+Enter from queuing
  // the same save twice.
  const inFlightRef = useRef(0);
  // If the panel goes away without tryClose, its save is detached too.
  useEffect(() => () => { saveTokenRef.current++; }, []);
  function startSave(kind: string) {
    const token = ++saveTokenRef.current;
    const id = card?.id;
    // If the answer about the lock has not come, `lock` is the promise of it. The write
    // waits for it, with a limit. Sent without, it would be refused because of the panel's
    // own lock.
    const lock = lockIdRef.current ?? lockWaitRef.current;
    const holder = {};
    let taken: string | null = null;
    let finished = false;
    const take = (lockId: string | null) => {
      if (finished || !lockId) return;
      taken = lockId;
      pendingSaves.hold(lockId, holder, { beat: true });
    };
    if (typeof lock === 'string') take(lock); else lock?.then(take);
    const relock = () => acquireRef.current();
    inFlightRef.current = token;
    setSaveKind(kind);
    return {
      id,
      lock,
      relock,
      // A write outside the list of changes (archive, move, delete), with the lock.
      withLock: <T,>(write: (lockId: string | null) => Promise<T>) => writeWithLock(lock, relock, write),
      // true: the panel still belongs to this save.
      isCurrent() { return token === saveTokenRef.current; },
      // Called when the save is settled, whether it worked or not.
      finish() {
        finished = true;
        if (taken) pendingSaves.drop(taken, holder);
        if (inFlightRef.current === token) inFlightRef.current = 0;
      },
    };
  }

  // Detaches a running save: the panel lets go of the lock, the save keeps its hold.
  function detachSave() {
    saveTokenRef.current++;
    inFlightRef.current = 0;
    const id = lockIdRef.current;
    lockIdRef.current = null;
    if (id) pendingSaves.drop(id, lockOwnerRef.current);
    setSaving(false);
  }

  // An ordinary save that has to wait closes the panel: the card and the toolbar show that
  // it waits.
  useEffect(() => {
    if (!saving || !pauseWait || saveKind !== 'save') return;
    // But not when a row field has unsent text.
    if (unsentRows()) return;
    detachSave();
    onClose();
  }, [saving, pauseWait, saveKind]);

  // A save of this card is settled while the panel is open, its own or a detached one. Both
  // go the same way into the list of changes (cardEdits.afterSave):
  //
  //   landed  the field is dropped if the form has the sent value, and shows what the server wrote
  //   failed  the sent fields are unsaved changes again; a clash with the file shows the banner
  useEffect(() => pendingSaves.onSettled(ev => {
    if (ev.project !== projectName || ev.cardId !== card?.id || !ev.sent) return;
    writeEdits(prev => afterSave(prev, ev.sent, ev.card || {}));
    // Saved: back to reading, where the boxes can be ticked.
    if ('markdown' in ev.sent && !('markdown' in editsRef.current)) setTextEditing(false);
  }), [projectName, card?.id]);
  useEffect(() => pendingSaves.onFailed(ev => {
    if (ev.project !== projectName || ev.cardId !== card?.id) return;
    // The panel shows the error, so the card needs no mark.
    pendingSaves.clearFailed(projectName, ev.cardId);
    if (ev.sent) writeEdits(prev => afterSave(prev, ev.sent, false));
    // A clash has its banner. Everything else is shown as an error, also a 409 without a
    // clash, when the file changed twice in a row.
    if (!ev.clash) setError(ev.message || t('error.saveFailed'), ev.code);
  }), [projectName, card?.id]);

  // Esc closes. Cmd/Ctrl+Enter saves, not Cmd+S, which is strikethrough in the editor. The
  // listener is bound again at every render, so that it always calls the latest tryClose
  // and handleSave.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') tryClose();
      else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        if (!readOnly) handleSave();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // Stops the page from scrolling behind the panel. In iOS Safari only `position: fixed` on
  // <body> does that. The rest is a second guard for the areas that scroll inside the
  // board.
  const asideRef = useRef<HTMLElement>(null);
  const scrollContentRef = useRef<HTMLDivElement>(null);

  // Focus goes into the panel, or a keyboard and a screen reader would stay on the board
  // behind it. To the panel itself: in a field, iOS would open the keyboard. A new card has
  // focus in its title. When the panel closes, focus goes back to what opened it.
  const openerRef = useRef(document.activeElement);
  useEffect(() => {
    const [panel, opener] = [asideRef.current, openerRef.current];
    if (panel && !panel.contains(document.activeElement)) panel.focus({ preventScroll: true });
    return () => {
      const free = !document.activeElement || document.activeElement === document.body;
      if (free && opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  // What had focus is off while saving, and the browser drops the focus. If the panel is still
  // there afterwards, after an error, it gets it back.
  useEffect(() => {
    if (!saving && document.activeElement === document.body) asideRef.current?.focus({ preventScroll: true });
  }, [saving]);

  // Tab stays in the panel. The Move menu is drawn elsewhere, and Tab closes it.
  function keepTabInside(e: ReactKeyboardEvent) {
    const panel = asideRef.current;
    if (e.key !== 'Tab' || !panel?.contains(e.target as Node)) return;
    const stops = [...panel.querySelectorAll<HTMLElement>(TAB_STOPS)]
      .filter(el => !el.matches(':disabled') && el.tabIndex >= 0 && el.getClientRects().length > 0);
    const [first, last, at] = [stops[0], stops[stops.length - 1], document.activeElement];
    if (!first) return;
    if (e.shiftKey && (at === first || at === panel)) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && at === last) { e.preventDefault(); first.focus(); }
  }

  // At the side or large in the middle of the screen (lib/panelSize.ts). The elements are
  // the same in the same order, and only the CSS differs (`.panel-large` in index.css). What
  // is written, the caret and the undo history are therefore not touched.
  const [large, setLarge] = useState(readPanelLarge);
  function toggleLarge() {
    savePanelLarge(!large);
    setLarge(!large);
    // The menu is placed at a button that moves.
    setMoveMenuOpen(false);
  }
  // The field that is being written in can end up outside the visible part.
  const drawnLarge = useRef(large);
  useLayoutEffect(() => {
    if (drawnLarge.current === large) return;
    drawnLarge.current = large;
    const area = scrollContentRef.current, field = document.activeElement;
    if (!area || !(field instanceof HTMLElement) || !area.contains(field)) return;
    const at = caretBox(field), view = area.getBoundingClientRect();
    if (at.height > view.height || (at.top >= view.top && at.bottom <= view.bottom)) return;
    area.scrollTop += at.top - view.top - (view.height - at.height) / 2;
  }, [large]);
  // The second press of a double click on the button lands on the backdrop, since the panel
  // has moved. It must not close the panel.
  const justToggledRef = useRef(false);
  function onBackdrop(e: { detail: number }) {
    const second = justToggledRef.current && e.detail > 1;
    justToggledRef.current = false;
    if (!second) tryClose();
  }
  useEffect(() => {
    document.documentElement.classList.add('panel-open');

    // 1. Fix <body>, with the scroll position kept through `top`.
    const scrollY = window.scrollY;
    const bodyOriginal = {
      position: document.body.style.position,
      top: document.body.style.top,
      left: document.body.style.left,
      right: document.body.style.right,
      width: document.body.style.width,
      overflow: document.body.style.overflow
    };
    const htmlOriginal = {
      overflow: document.documentElement.style.overflow
    };
    document.body.style.position = 'fixed';
    document.body.style.top = `-${scrollY}px`;
    document.body.style.left = '0';
    document.body.style.right = '0';
    document.body.style.width = '100%';
    document.body.style.overflow = 'hidden';
    document.documentElement.style.overflow = 'hidden';

    // 2. Lock everything that scrolls in the board.
    const lockTargets = (Array.from(
      document.querySelectorAll('.cols-scroll, .cols-scroll [class*="overflow"]')
    ) as HTMLElement[]);
    const original = lockTargets.map(el => ({
      el,
      overflow: el.style.overflow,
      touchAction: el.style.touchAction,
      scrollLeft: el.scrollLeft,
      scrollTop: el.scrollTop
    }));
    lockTargets.forEach(el => {
      el.style.overflow = 'hidden';
      el.style.touchAction = 'none';
    });

    // 3. If something scrolls anyway, put it back.
    const scrollTrapHandlers = original.map(({ el, scrollLeft, scrollTop }) => {
      function onScroll() {
        if (el.scrollLeft !== scrollLeft) el.scrollLeft = scrollLeft;
        if (el.scrollTop !== scrollTop) el.scrollTop = scrollTop;
      }
      el.addEventListener('scroll', onScroll, { passive: true });
      return { el, onScroll };
    });

    // 4. No touch scrolling outside the content of the panel.
    function onTouchMove(e: TouchEvent) {
      const sc = scrollContentRef.current;
      if (sc && sc.contains(e.target as Node)) return;
      e.preventDefault();
    }
    document.addEventListener('touchmove', onTouchMove, { passive: false });

    return () => {
      document.documentElement.classList.remove('panel-open');
      scrollTrapHandlers.forEach(({ el, onScroll }) => el.removeEventListener('scroll', onScroll));
      original.forEach(({ el, overflow, touchAction }) => {
        el.style.overflow = overflow;
        el.style.touchAction = touchAction;
      });
      // In this order, so that the scroll position can be restored.
      document.body.style.position = bodyOriginal.position;
      document.body.style.top = bodyOriginal.top;
      document.body.style.left = bodyOriginal.left;
      document.body.style.right = bodyOriginal.right;
      document.body.style.width = bodyOriginal.width;
      document.body.style.overflow = bodyOriginal.overflow;
      document.documentElement.style.overflow = htmlOriginal.overflow;
      window.scrollTo(0, scrollY);
      document.removeEventListener('touchmove', onTouchMove);
    };
  }, []);

  // Takes a lock on the card while the panel is open, refreshes it and releases it. The
  // lock lives through a couple of missed refreshes, so a short network problem does not
  // lose it, but if the tab crashes the card is free again soon.
  //
  // POST /api/lock cannot be forced. Forcing is done when writing, see forceWrite.
  useEffect(() => {
    if (isCreate) return;
    if (!card?.id || !projectName) return;

    let cancelled = false;
    let refreshHandle: ReturnType<typeof setInterval> | null = null;
    let pendingHandle = null;
    // The panel's hold on the lock: a waiting save can hold the same one, and it is
    // released when the last holder lets go.
    const lockOwner = {};
    lockOwnerRef.current = lockOwner;

    // Asks for the lock: when the panel opens, when the lock has run out, and when a save
    // was refused because the answer never came (cardLock.ts). Gives the lockId, or null
    // when none has come within the limit. A later answer is still taken care of here.
    function acquire(): Promise<string | null> {
      const { answer, wait } = askForLock({ project: projectName, cardId: card.id, locker: 'ui-' + getUiSessionId(), reason: 'panel' });
      lockWaitRef.current = wait;
      void wait.then(() => { if (lockWaitRef.current === wait) lockWaitRef.current = null; });
      void answer.then(({ lockId, blocked, conflict }) => {
        if (cancelled) {
          // The panel went away before the answer: release the lock, unless a save that
          // waited for it or a new panel takes it (pendingSaves.drop waits for them).
          if (!lockId) return;
          pendingSaves.hold(lockId, lockOwner);
          pendingSaves.drop(lockId, lockOwner);
          return;
        }
        if (blocked) setLockBlocked({ conflict });
        // Other errors, or no answer: the panel works without a lock.
        if (!lockId) return;
        lockIdRef.current = lockId;
        pendingSaves.hold(lockId, lockOwner);
        setLockBlocked(null);

        // Refreshes the lock while the panel is open. 404 means that it has run out: take
        // it again, otherwise the panel would go on without a lock and without knowing it.
        if (refreshHandle) clearInterval(refreshHandle);
        refreshHandle = setInterval(async () => {
          const id = lockIdRef.current;
          if (!id) return;
          try {
            const r = await fetch(`api/lock/${encodeURIComponent(id)}/refresh`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ ttlSeconds: 90 }),
            });
            if (r.status === 404 && !cancelled) {
              pendingSaves.drop(id, lockOwner);
              lockIdRef.current = null;
              // Stop this loop first, since acquire() starts a new one.
              if (refreshHandle) clearInterval(refreshHandle);
              void acquire();
            }
          } catch { /* network error: the next round tries again */ }
        }, 30 * 1000);
      });
      return wait;
    }

    acquireRef.current = acquire;
    void acquire();

    // Has somebody tried to write to this card while we hold the lock?
    pendingHandle = setInterval(async () => {
      const id = lockIdRef.current;
      if (!id) return;
      try {
        const r = await fetch(`api/locks/${encodeURIComponent(projectName)}`);
        if (!r.ok || cancelled) return;
        const data = await r.json();
        const mine = (data.locks || []).find((l: any) => l.lockId === id);
        setPendingWriter(mine?.pendingWriter || null);
      } catch { /* network error: the next round tries again */ }
    }, 6 * 1000);

    // A fetch with keepalive survives the closing of the tab. sendBeacon cannot send
    // DELETE.
    function onBeforeUnload() {
      const id = lockIdRef.current;
      if (!id) return;
      try {
        fetch(`api/lock/${encodeURIComponent(id)}`, { method: 'DELETE', keepalive: true });
      } catch { /* last chance */ }
    }
    window.addEventListener('beforeunload', onBeforeUnload);
    window.addEventListener('pagehide', onBeforeUnload);

    return () => {
      cancelled = true;
      window.removeEventListener('beforeunload', onBeforeUnload);
      window.removeEventListener('pagehide', onBeforeUnload);
      if (refreshHandle) clearInterval(refreshHandle);
      if (pendingHandle) clearInterval(pendingHandle);
      setPendingWriter(null);
      const id = lockIdRef.current;
      lockIdRef.current = null;
      if (id) pendingSaves.drop(id, lockOwner);
    };
  }, [card?.id, projectName, isCreate]);

  // Releases the lock at once, without waiting for the unmount, which does it too if this
  // was missed.
  function releaseLockNow() {
    const id = lockIdRef.current;
    if (!id) return;
    lockIdRef.current = null;
    pendingSaves.drop(id, lockOwnerRef.current);
  }

  // Hides the banner and lets the NEXT save be forced.
  function handleForceWrite() {
    setLockBlocked(null);
    setForceWrite(true);
  }

  const isDirty = () => Object.keys(unsaved(editsRef.current, seen())).length > 0 || unsentRows();

  // A change of a checklist item: a write of its own, which does not wait for Save.
  function sendItem(change: ItemChange, textId?: string): Promise<unknown> {
    if (!onItem || !card?.id) return Promise.reject(new Error(t('error.saveFailed')));
    setError(null);
    // The lock, or the promise of it, as in startSave.
    return onItem(card.id, change, lockIdRef.current ?? lockWaitRef.current, () => acquireRef.current(), textId);
  }
  function cancelTextEdit() {
    if ('markdown' in unsaved(editsRef.current, seen()) && !window.confirm(t('panel.confirmDiscard'))) return;
    writeEdits(prev => Object.fromEntries(Object.entries(prev).filter(([f]) => f !== 'markdown')));
    setTextEditing(false);
  }

  // Tells the board, which then does not replace what is being written.
  useEffect(() => {
    if (onDirtyChange) onDirtyChange(dirty);
  }, [dirty]);
  useEffect(() => () => { if (onDirtyChange) onDirtyChange(false); }, []);

  // The card is gone from the file. With nothing unsaved, and no text on its way that could
  // fail, the panel closes. Read after the render, from the changes as they are NOW, since
  // a save that just failed has put its fields back. Not during the panel's own archiving
  // or deletion, which closes it.
  useEffect(() => {
    if (!gone || saving || isDirty() || pendingSaves.pendingTexts(projectName, rowsId).size > 0) return;
    releaseLockNow();
    onClose();
  });

  function tryClose() {
    // The card waits to be archived or deleted: nothing to ask about. If that fails, the
    // texts are there the next time the card is opened.
    if (closing && !saving) {
      releaseLockNow();
      onClose();
      return;
    }
    // Detach the running save and close. It finishes when it can and holds the lock until
    // then. What was written AFTER it was sent goes into the draft (see persist).
    if (saving) {
      detachSave();
      onClose();
      return;
    }
    if (isDirty()) {
      const ok = window.confirm(t('panel.confirmDiscard'));
      if (!ok) return;
      // Throwing away means both what is unsaved and an offered draft, which would
      // otherwise come back as a question that has been answered. What waits in a save is
      // not unsaved and stays in the draft until it has landed.
      writeEdits(() => ({}));
      setOffer(null);
    }
    discardRows();
    releaseLockNow();
    onClose();
  }

  // A clash is shown by its banner, which gets focus. Everything else is shown as an error.
  function showFailure(e: any, fallback: string) {
    if (e && e.clash) {
      setError(null);
      focusConflictRef.current = true;
      // The banner may already be there.
      if (conflictRef.current) conflictRef.current.focus();
      return false;
    }
    setError((e && e.message) || fallback, e?.body?.code);
    return true;
  }

  function handleSave() {
    // One operation at a time, and nothing on a closed card.
    if (inFlightRef.current || closing) return;
    // An ordinary save is no archiving. Otherwise a flag left by an archiving that failed
    // could archive the card later, through "Keep mine".
    pendingActionRef.current = null;
    // The card is gone: there is nowhere to save.
    if (gone) return;
    const now = shown(seen(), editsRef.current);
    if (!now.title.trim()) {
      setError(t('error.emptyTitle'));
      return;
    }

    if (isCreate) {
      setSaving(true);
      setError(null);
      const payload = {
        title: now.title.trim(),
        description: now.description || '',
        priority: now.priority || null,
        type: now.type || null,
        assigned: now.assigned || null,
        size: now.size || null,
        planned: now.planned || null
      };
      // Board adds column and position.
      persist();
      newCard!.sent();
      const save = startSave('create');
      onCreate!(payload)
        .then(() => {
          save.finish();
          newCard!.landed();
          if (!save.isCurrent()) return;
          setSaving(false);
          releaseLockNow();
          onClose();
        })
        .catch(e => {
          save.finish();
          newCard!.failed();
          // The panel is closed: the board tells it. The text is offered the next time.
          if (!save.isCurrent()) {
            setFailure(projectName, e.message ? t('error.withContext', { context: t('error.create'), message: e.message }) : t('error.create'));
            return;
          }
          setSaving(false);
          setError(e.message || t('error.create'));
        });
      return;
    }

    // Only what has been changed and is not already in the file.
    const sent = unsaved(editsRef.current, seen());
    if (Object.keys(sent).length === 0) {
      // Nothing to save, but a text in a row field must not disappear without a question.
      tryClose();
      return;
    }

    setError(null);
    // Written when the save starts, not only by the timer: if the tab is closed or reloaded
    // while the save waits, the draft is the only copy. It is cleared field by field when
    // the save has landed (drafts.ts → dropLanded).
    persist();
    const save = startSave('save');
    // With a clash nothing is sent, and the banner gets focus.
    setSaving(true);
    onSave!(card.id, sent, save.lock, forceWrite, save.relock)
      .then(({ card: landed }) => {
        save.finish();
        if (!save.isCurrent()) return;
        setSaving(false);
        setForceWrite(false);
        // If more has been written in the meantime the panel stays open with it.
        if (Object.keys(unsaved(editsRef.current, landed)).length > 0 || unsentRows()) return;
        releaseLockNow();
        onClose();
      })
      .catch(e => {
        save.finish();
        if (!save.isCurrent()) return;
        setSaving(false);
        showFailure(e, t('error.saveFailed'));
      });
  }

  // "Keep mine": the user has seen what the file has and picks their own version. The
  // changes now start from what the file showed, so the save passes the check, unless the
  // field changes once more.
  function resolveKeepMine() {
    writeEdits(prev => keepMine(prev, seen()));
    // If the clash came from archiving, the whole thing is completed: save AND archive,
    // without a second question. The same for a move.
    const action = pendingActionRef.current;
    if (action && action.kind === 'archive') {
      // Something written in a row field after the answer has not been asked about.
      if (hasUnsent(onlyUnseen(rowStore.getRows(rowsKey), action.seen), pendingSaves.pendingTexts(projectName, rowsId))) handleArchive();
      else runArchive();
      return;
    }
    if (action && action.kind === 'move') {
      runMove(action.dest);
      return;
    }
    handleSave();
  }
  // Only the clashing fields are dropped. Changes in OTHER fields stay.
  function resolveTakeServer() {
    writeEdits(prev => takeTheirs(prev, seen()));
    setTextEditing(false);
    // An archiving that waits is NOT completed: the text has changed, and the user has
    // never confirmed that version. The same for a move.
    pendingActionRef.current = null;
  }

  function handleArchive() {
    // A new answer. After a no, an earlier wish to archive or move must be gone, or the
    // next "Keep mine" would complete it.
    pendingActionRef.current = null;
    // Checked before the question. The dialog shows the title in the PANEL, which is what
    // is archived.
    if (!title.trim()) {
      setError(t('error.emptyTitle'));
      return;
    }
    if (!window.confirm(withUnsent(t('panel.confirmArchive', { title: title.trim() })))) return;
    runArchive();
  }

  // Archive and Move first save what is unsaved, with the same checks as Save: the card is
  // handled as it looks in the panel.
  function saveFirst({ lock, relock }: { lock: string | null | Promise<string | null>; relock: () => Promise<string | null> }): Promise<unknown> {
    const sent = unsaved(editsRef.current, seen());
    if (Object.keys(sent).length === 0) return Promise.resolve();
    persist();
    return onSave!(card.id, sent, lock, forceWrite, relock);
  }

  // Separate from handleArchive, so that resolveKeepMine can go on after a clash without
  // asking again.
  function runArchive() {
    if (inFlightRef.current) return;
    // Must be checked HERE too: the way through the banner does not pass handleArchive, and
    // the title may have been emptied in the meantime.
    if (!shown(seen(), editsRef.current).title.trim()) {
      setError(t('error.emptyTitle'));
      return;
    }
    setSaving(true);
    setError(null);
    // Read by resolveKeepMine if the save clashes.
    pendingActionRef.current = { kind: 'archive', seen: rowStore.getRows(rowsKey) };
    // The id stays the same when the title changes. Archiving sends no mtime, so the save's
    // new one gives no 409. If the save fails nothing is archived, and the changes stay in
    // the panel and the draft.
    const save = startSave('archive');
    closeCard(projectName, save.id, () => save.withLock(lock => onArchive!(save.id, lock)), { saveFirst: () => saveFirst(save) })
      .then(() => {
        // An offered draft no longer belongs to anything.
        setOffer(null);
        save.finish();
        if (!save.isCurrent()) return;
        pendingActionRef.current = null;
        setSaving(false);
        setForceWrite(false);
        releaseLockNow();
        onClose();
      })
      .catch(e => {
        save.finish();
        if (!save.isCurrent()) return;
        setSaving(false);
        // After a clash the flag STAYS, so that "Keep mine" completes the archiving. After
        // any other error the wish is gone.
        if (showFailure(e, t('error.archive'))) pendingActionRef.current = null;
      });
  }

  // Moves the card. Unsaved changes are saved FIRST, as for archiving. The panel stays open
  // and focus goes back to the button. After a clash "Keep mine" completes the move, and
  // the other button stops it.
  function runMove(dest: CardSlot) {
    if (inFlightRef.current) return;
    if (!shown(seen(), editsRef.current).title.trim()) {
      setError(t('error.emptyTitle'));
      return;
    }
    setSaving(true);
    setError(null);
    pendingActionRef.current = { kind: 'move', dest };
    const save = startSave('move');
    saveFirst(save)
      .then(() => save.withLock(lock => onMove!(save.id, dest, lock, forceWrite)))
      .then(() => {
        save.finish();
        if (!save.isCurrent()) return;
        pendingActionRef.current = null;
        setSaving(false);
        setForceWrite(false);
        setRefocusMove(true);
      })
      .catch(e => {
        save.finish();
        if (!save.isCurrent()) return;
        setSaving(false);
        if (showFailure(e, t('error.move'))) pendingActionRef.current = null;
      });
  }

  function handleDelete() {
    if (!window.confirm(withUnsent(t('panel.confirmDelete', { title: card.title })))) return;
    if (inFlightRef.current) return;
    setSaving(true);
    setError(null);
    const save = startSave('delete');
    closeCard(projectName, save.id, () => save.withLock(lock => onDelete!(save.id, lock)))
      .then(() => {
        // Nothing in the panel may become a draft of a card that is gone.
        writeEdits(() => ({}));
        setOffer(null);
        save.finish();
        if (!save.isCurrent()) return;
        setSaving(false);
        releaseLockNow();
        onClose();
      })
      .catch(e => {
        save.finish();
        if (!save.isCurrent()) return;
        setSaving(false);
        setError(e.message || t('error.delete'), e.body?.code);
      });
  }

  if (!card && !isCreate) return null;

  return (
    <>
      {/* The backdrop is ABOVE the header and the tabs. Otherwise a click on a tab
          would change project and remove the panel without asking about unsaved text. */}
      <div
        data-fidelity="panel-backdrop"
        className="fixed inset-0 bg-[rgba(0,0,0,0.3)] z-75"
        style={{ touchAction: 'none' }}
        onClick={onBackdrop}
        onTouchMove={e => e.preventDefault()}
      />
      {/* dvh follows Safari's address bar, and the safe area insets keep the panel
          clear of the notch and the home button. */}
      <aside
        ref={asideRef}
        data-fidelity="panel"
        role="dialog"
        aria-modal="true"
        aria-label={isCreate ? t('panel.newCard') : `${t('common.edit')}: ${card.title}`}
        tabIndex={-1}
        onKeyDown={keepTabInside}
        className={`panel ${large ? 'panel-large' : ''} outline-hidden fixed z-80 surface shadow-2xl flex flex-col overflow-x-hidden
                   inset-0
                   sm:inset-auto sm:top-0 sm:right-0 sm:bottom-0 sm:left-auto sm:w-[400px] sm:border-l sm:border-t-0 border-t border-soft`}
        style={{
          paddingTop: 'env(safe-area-inset-top, 0)',
          paddingBottom: 'env(safe-area-inset-bottom, 0)'
        }}
        onClick={e => e.stopPropagation()}
      >
        <header className="flex items-center justify-between px-4 py-3 border-b border-soft">
          <div className="flex items-center gap-2 min-w-0">
            <h2 data-fidelity="panel-title" className="text-base font-semibold truncate">{isCreate ? t('panel.newCard') : t('common.edit')}</h2>
            {columnName && (
              <span data-fidelity="panel-col-tag" className="text-[10px] ink-muted uppercase tracking-wider px-1.5 py-0.5 surface-2 rounded-sm inline-flex items-center gap-1 whitespace-nowrap">
                {columnIconName(columnId) && <Icon name={columnIconName(columnId)!} size={11} />}
                {columnName}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {/* The width is the same as in index.css → .panel-large. */}
            <button
              type="button"
              data-fidelity="panel-size"
              onMouseDown={e => e.preventDefault()} // keeps focus and the caret in the field
              onClick={() => { justToggledRef.current = true; toggleLarge(); }}
              className="ink-muted hover:opacity-70 w-[26px] h-[26px] hidden min-[1024px]:flex items-center justify-center"
              aria-label={t(large ? 'panel.shrink' : 'panel.enlarge')}
              title={t(large ? 'panel.shrink' : 'panel.enlarge')}
            >
              <Icon name={large ? 'minimize-2' : 'maximize-2'} size={16} />
            </button>
            <button
              onClick={tryClose}
              className="ink-muted hover:opacity-70 p-1 flex items-center justify-center"
              aria-label={t('common.close')}
            >
              <Icon name="x" size={18} />
            </button>
          </div>
        </header>

        {/* ONE scrolling area: the text grows with its content, and the checklist and
            the comments follow. */}
        <div ref={scrollContentRef} className="body flow flex-1 overflow-y-auto overflow-x-hidden overscroll-contain p-4 flex flex-col gap-4 min-h-0">
          {/* On a closed card every field and button is off. So are those of a new card
              that is being written: what is on the screen is what is saved. */}
          <fieldset disabled={closing || (isCreate && saving)} className="contents">
          {/* The groups `panel-*` are only used by the large panel. At the side they have no
              box of their own. */}
          <div className="panel-notes contents">
          {gone && !saving && (
            <div
              data-testid="panel-banner-gone"
              role="alert"
              className="shrink-0 text-xs bg-amber-50 dark:bg-amber-950/30 border border-amber-300 dark:border-amber-800 rounded-sm px-2 py-1.5"
            >
              <div className="flex items-center gap-1.5 mb-1 font-semibold">
                <Icon name="alert-triangle" size={13} />
                <span>{t('panel.goneTitle')}</span>
              </div>
              <div className="opacity-80">{t('panel.goneBody')}</div>
            </div>
          )}
          {/* The banners come first, so that they are seen on a card with a long text
              too. */}
          {offer && clashFields.length === 0 && !gone && (
            <div
              data-fidelity="panel-banner-draft"
              role="status"
              className="shrink-0 text-xs bg-amber-50 dark:bg-amber-950/30 border border-amber-300 dark:border-amber-800 rounded-sm px-2 py-1.5 flex items-center gap-2"
            >
              <span className="flex-1">
                {t('panel.draft', { time: new Date(offer.savedAt).toLocaleString(locale(), { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' }) })}
              </span>
              <button
                type="button"
                onClick={restoreDraft}
                className="px-2 py-0.5 text-[11px] rounded-sm border border-amber-400 hover:opacity-80 font-semibold"
              >
                {t('panel.restore')}
              </button>
              <button
                type="button"
                onClick={discardDraft}
                className="px-2 py-0.5 text-[11px] rounded-sm border border-soft hover:opacity-80"
              >
                {t('panel.discard')}
              </button>
            </div>
          )}

          {clashFields.length > 0 && (
            <div
              ref={conflictRef}
              tabIndex={-1}
              data-fidelity="panel-banner-conflict"
              role="alert"
              className="shrink-0 text-xs bg-amber-50 dark:bg-amber-950/30 border border-amber-300 dark:border-amber-800 rounded-sm px-2 py-1.5 outline-hidden focus:ring-2 focus:ring-amber-400/60"
            >
              <div className="flex items-center gap-1.5 mb-1.5 font-semibold">
                <Icon name="alert-triangle" size={13} />
                <span data-fidelity="panel-banner-conflict-fields">{t('panel.conflictTitle', { fields: clashFields.map(fieldLabel).join(', ') })}</span>
              </div>
              <div className="opacity-80">
                {t('panel.conflictBody')}
              </div>
              {clashText && (
                <div className="panel-banner-theirs">
                  <div className="panel-banner-theirs-label">{t('panel.theirsText', { owner: genitive(codeName) })}</div>
                  {/* The file's text as it is now. */}
                  <div className="panel-banner-theirs-text" data-testid="panel-banner-theirs" tabIndex={0} role="region" aria-label={t('panel.theirsText', { owner: genitive(codeName) })}>
                    {isMarkdownCard(base)
                      ? base!.markdown
                      : (base?.description ? <span dangerouslySetInnerHTML={{ __html: safeHtml(base.description) }} /> : <span className="ink-muted">{t('panel.theirsEmpty')}</span>)}
                  </div>
                </div>
              )}
              <div className="flex flex-wrap gap-2 mt-2">
                <button
                  type="button"
                  onClick={resolveKeepMine}
                  className="panel-banner-btn px-2 py-0.5 text-[11px] rounded-sm border border-amber-400 hover:opacity-80 font-semibold"
                >
                  {t('panel.keepMine')}
                </button>
                <button
                  type="button"
                  onClick={resolveTakeServer}
                  className="panel-banner-btn px-2 py-0.5 text-[11px] rounded-sm border border-soft hover:opacity-80"
                >
                  {t('panel.takeTheirs', { owner: genitive(codeName) })}
                </button>
              </div>
            </div>
          )}

          {pendingWriter && !lockBlocked && (
            <div
              data-fidelity="panel-banner-pending"
              role="status"
              className="shrink-0 text-xs bg-indigo-50 dark:bg-indigo-950/30 border border-indigo-300 dark:border-indigo-800 rounded-sm px-2 py-1.5"
            >
              <div className="flex items-center gap-1.5 font-semibold mb-1">
                <Icon name="pencil" size={13} />
                <span data-fidelity="panel-banner-pending-text">{t('panel.pendingWriter', { name: pendingWriterLabel(pendingWriter.by, team) })}</span>
              </div>
              <div className="opacity-80">
                {t('panel.pendingBody')}
              </div>
            </div>
          )}

          {lockBlocked && (
            <div
              data-fidelity="panel-banner-locked"
              role="alert"
              className="shrink-0 text-xs bg-amber-50 dark:bg-amber-950/30 border border-amber-300 dark:border-amber-800 rounded-sm px-2 py-1.5"
            >
              <div className="flex items-center gap-1.5 mb-1.5 font-semibold">
                <Icon name="alert-triangle" size={13} />
                <span data-fidelity="panel-banner-locked-text">
                  {lockedByOwnDevice(lockBlocked.conflict)
                    ? t('panel.lockedOwn')
                    : t('panel.lockedAgent', { name: agentName(team, 'code', { capital: true }) })}
                </span>
              </div>
              <div className="mb-2 opacity-80">
                {/* The text must not promise too much: the server refuses to force
                    past a holder that has refreshed its lock recently. */}
                {lockedByOwnDevice(lockBlocked.conflict)
                  ? t('panel.lockedOwnBody')
                  : t('panel.lockedAgentBody', { name: codeName })}
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={handleForceWrite}
                  className="px-2 py-0.5 text-[11px] rounded-sm border border-amber-400 hover:opacity-80 font-semibold"
                >
                  {t('panel.force')}
                </button>
              </div>
            </div>
          )}

          {/* For creating and moving. Archiving and deleting tell it in the footer,
              and an ordinary save closes the panel. */}
          {pauseWait && saving && !closing && saveKind !== 'save' && (
            <div
              data-fidelity="panel-banner-pause"
              role="status"
              className="shrink-0 text-xs rounded-lg px-2 py-1.5 flex items-center gap-1.5 surface-2 border border-soft ink-muted"
            >
              <Icon name="pause-circle" size={13} className="shrink-0" />
              <span>{t('panel.pauseBanner')}</span>
            </div>
          )}
          {error && (
            <div
              data-fidelity="panel-banner-error"
              role="alert"
              className="shrink-0 text-xs rounded-lg px-2 py-1.5 flex items-center gap-1.5"
              style={{
                backgroundColor: 'color-mix(in srgb, var(--prio-high) 13%, var(--surface))',
                border: '1px solid color-mix(in srgb, var(--prio-high) 45%, transparent)',
                color: 'var(--ink)',
              }}
            >
              <Icon
                data-fidelity="panel-banner-error-icon"
                name="alert-triangle"
                size={13}
                style={{ color: 'var(--prio-high)' }}
              />
              <span>{error}</span>
            </div>
          )}
          {/* The card needs an id of its own first. */}
          {error && onRepaired && (errorCode === 'id-would-change' || errorCode === 'card-id-shared') && (
            <div className="shrink-0 rounded-lg border border-soft overflow-hidden">
              <RepairBanner
                projectName={projectName}
                idIssues={Math.max(idIssues, 1)}
                lockId={() => lockIdRef.current}
                onRepaired={async changes => {
                  persist();
                  movedRef.current = true;
                  const done = await onRepaired(changes, {
                    edits: { ...pendingSaves.pendingEdits(projectName, card.id), ...editsRef.current }, offer: offerRef.current,
                  });
                  // Of two cards with the same id, one keeps it, and its panel just goes on.
                  movedRef.current = done && changes.some(c => c.oldId === card.id);
                  if (done && !movedRef.current) setError(null);
                }}
              />
            </div>
          )}
          </div>

          <div className="panel-heading shrink-0">
            <label htmlFor="panel-title-field" className="block text-xs ink-muted mb-1">{t('panel.title')}</label>
            <input
              id="panel-title-field"
              type="text"
              value={title}
              onChange={e => change('title', e.target.value)}
              // With Cmd or Ctrl the listener on window saves.
              onKeyDown={e => {
                if (e.key !== 'Enter' || e.metaKey || e.ctrlKey || composing(e.nativeEvent)) return;
                e.preventDefault();
                handleSave();
              }}
              disabled={readOnly}
              // At least 16 px, otherwise iOS Safari zooms in on focus.
              data-fidelity="panel-field-input"
              className="w-full h-9 px-3 py-0 surface-2 border border-soft rounded-sm text-base font-medium"
              placeholder={t('panel.title')}
              // Only for a new card: otherwise iOS opens the keyboard over half the panel.
              autoFocus={isCreate}
            />
          </div>

          {/* A native date field gives exactly the format that the server wants. */}
          {/* The type has the longest words, and gets a little more of a narrow phone. */}
          <div className="panel-fields shrink-0 grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.12fr)] gap-2">
            <div>
              <label htmlFor="panel-value-field" className="block text-xs ink-muted mb-1">{t('panel.value')}</label>
              <select
                id="panel-value-field"
                value={priority}
                onChange={e => change('priority', e.target.value)}
                disabled={readOnly}
                className="w-full h-9 px-2 surface-2 border border-soft rounded-sm text-base"
              >
                {withUnknownOption(withNone(priorityOptions()), priority).map(o => (
                  <option key={o.value} value={o.value} disabled={o.disabled}>{o.label}</option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="panel-size-field" className="block text-xs ink-muted mb-1">{t('panel.size')}</label>
              <select
                id="panel-size-field"
                value={size}
                onChange={e => change('size', e.target.value)}
                disabled={readOnly}
                className="w-full h-9 px-2 surface-2 border border-soft rounded-sm text-base"
              >
                {withUnknownOption(withNone(sizeOptions()), size).map(o => (
                  <option key={o.value} value={o.value} disabled={o.disabled}>{o.label}</option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="panel-type-field" className="block text-xs ink-muted mb-1">{t('panel.type')}</label>
              <select
                id="panel-type-field"
                value={type}
                onChange={e => change('type', e.target.value)}
                disabled={readOnly}
                className="w-full h-9 px-2 surface-2 border border-soft rounded-sm text-base"
              >
                {withUnknownOption(withNone(typeOptions()), type).map(o => (
                  <option key={o.value} value={o.value} disabled={o.disabled}>{o.label}</option>
                ))}
              </select>
            </div>
          </div>
          <div className="panel-fields shrink-0 grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="panel-assigned-field" className="block text-xs ink-muted mb-1">{t('panel.assigned')}</label>
              <select
                id="panel-assigned-field"
                value={assigned}
                onChange={e => change('assigned', e.target.value)}
                disabled={readOnly}
                className="w-full h-9 px-2 surface-2 border border-soft rounded-sm text-base"
              >
                {withUnknownOption(assignedPanelOptions(team, assigned), assigned).map(o => (
                  <option key={o.value} value={o.value} disabled={o.disabled}>{o.label}</option>
                ))}
              </select>
            </div>
            {/* min-w-0: in iOS a date field has a minimum width of its own and would
                stick out of the panel. */}
            <div className="min-w-0">
              <label data-fidelity="panel-planned-label" className="block text-xs ink-muted mb-1" htmlFor="planned-date">{t('panel.planned')}</label>
              {/* A button to clear the date: `appearance: none` removes the browser's
                  own, and the one in the iOS picker does not update React. */}
              <div className="relative min-w-0">
                <input
                  id="planned-date"
                  type="date"
                  value={planned}
                  onChange={e => change('planned', e.target.value)}
                  disabled={readOnly}
                  className={`w-full min-w-0 h-9 px-2 surface-2 border border-soft rounded-sm text-base ${planned && !readOnly ? 'pr-8' : ''}`}
                />
                {planned && !readOnly && (
                  <button
                    type="button"
                    onClick={() => change('planned', '')}
                    title={t('panel.clearPlanned')}
                    aria-label={t('panel.clearPlanned')}
                    className="absolute right-1 top-1/2 -translate-y-1/2 w-7 h-7 flex items-center justify-center rounded-sm ink-muted hover:bg-(--surface-2) text-sm leading-none"
                  >
                    ✕
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* See `textKind`. */}
          <div className="panel-text contents">
          {textKind === 'markdown' ? (
            <MarkdownText
              text={(base?.markdown as string | null) || ''}
              value={markdown}
              items={textPending || !Array.isArray(base?.checklist) ? [] : base.checklist}
              editing={editingText}
              disabled={readOnly || gone}
              onStart={() => setTextEditing(true)}
              onCancel={cancelTextEdit}
              onChange={value => change('markdown', value)}
              onTick={(key, done) => { sendItem({ itemKey: key, itemDone: done }).catch(() => {}); }}
            />
          ) : (
            <div>
              <HtmlEditor
                html={description}
                onChange={html => change('description', html)}
                disabled={readOnly || closing || (isCreate && saving)}
              />
            </div>
          )}
          </div>

          <div className="panel-side contents">
          {/* Shown also when the card is gone from the file, so that unsent text can
              be copied. */}
          {!isCreate && !markdownCard && (
            <CardChecklist
              items={Array.isArray(base?.checklist) ? base.checklist : []}
              disabled={readOnly}
              onChange={sendItem}
              {...rowProps}
            />
          )}
          <LooseTexts texts={loose.filter(e => slotKind(e.slot) === 'item')} {...looseProps} />

          {/* The comments, on every kind of card. */}
          <LooseTexts texts={loose.filter(e => slotKind(e.slot) === 'comment')} {...looseProps} />
          {!isCreate && !card?.isHeader && (
            <CardComments
              comments={Array.isArray(base?.comments) ? base.comments : []}
              team={team}
              disabled={readOnly}
              onChange={sendItem}
              {...rowProps}
            />
          )}

          {!isCreate && (
            <div className="shrink-0 text-[11px] ink-muted italic space-y-0.5">
              <div className="flex flex-wrap items-center gap-x-3">
                {card?.added && <span>{t('panel.added', { date: card.added })}</span>}
                {card?.started && <span>{t('panel.started', { date: card.started })}</span>}
              </div>
              {card?.done && <div>{t('panel.done', { date: card.done })}</div>}
            </div>
          )}
          </div>

          {/* What can be done with the whole card. The large panel shows it in the footer,
              still with the same buttons. */}
          {!readOnly && !isCreate && !gone && (
            <div className="panel-actions shrink-0 pt-2 border-t border-soft flex flex-wrap items-center justify-start gap-2">
              {onMove && getMoveLayout && (
                <button
                  ref={moveButtonRef}
                  type="button"
                  data-fidelity="panel-move"
                  aria-haspopup="menu"
                  aria-expanded={moveMenuOpen}
                  onClick={() => setMoveMenuOpen(v => !v)}
                  disabled={saving}
                  className="text-xs px-3 py-1.5 rounded-sm border border-soft surface-2 hover:opacity-80 disabled:opacity-50 inline-flex items-center gap-1.5"
                >
                  <Icon name="move" size={13} /> {t('move.button')}
                </button>
              )}
              {moveMenuOpen && onMove && getMoveLayout && (
                <MoveMenu
                  anchorRef={moveButtonRef}
                  align="left"
                  title={title.trim() || card.title}
                  ariaLabel={t('move.card')}
                  groups={getMoveLayout(card.id)}
                  slotLabel={cardSlotLabel}
                  onSelect={(group, slot) => { setMoveMenuOpen(false); runMove(slot); }}
                  onClose={() => setMoveMenuOpen(false)}
                />
              )}
              <button
                onClick={handleArchive}
                disabled={saving}
                className="text-xs px-3 py-1.5 rounded-sm border border-soft surface-2 hover:opacity-80 disabled:opacity-50 inline-flex items-center gap-1.5"
              >
                <Icon name="archive" size={13} /> {t('panel.archive')}
              </button>
              <button
                onClick={handleDelete}
                data-fidelity="btn-danger"
                disabled={saving}
                className="text-xs px-3 py-1.5 rounded-sm border border-red-300 dark:border-red-900 text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/30 disabled:opacity-50 inline-flex items-center gap-1.5"
              >
                <Icon name="trash" size={13} /> {t('panel.delete')}
              </button>
            </div>
          )}

          </fieldset>
        </div>

        {!readOnly && (
          <footer data-fidelity="panel-footer" className="flex flex-wrap items-center justify-end gap-2 px-4 py-3 border-t border-soft surface-2">
            {/* A closed card says why, in the footer because the area above scrolls. */}
            {closingKind && (
              <div role="status" data-testid="panel-closing" className="basis-full text-xs">
                {closingKind === 'archive' ? t(pauseWait ? 'panel.archivingAfterCommit' : 'panel.archiving') : t(pauseWait ? 'panel.deletingAfterCommit' : 'panel.deleting')}
              </div>
            )}
            <button
              onClick={tryClose}
              data-fidelity="btn-cancel"
              disabled={saving}
              className="px-3 py-1.5 text-sm rounded-md surface-2 border border-soft hover:opacity-80 disabled:opacity-50"
            >
              {t('common.cancel')}
            </button>
            <button
              onClick={handleSave}
              data-fidelity="btn-primary"
              disabled={saving || gone || closing}
              className="px-4 py-1.5 text-sm rounded-sm font-medium bg-(--accent-strong) text-(--accent-fg) hover:brightness-95 disabled:opacity-50"
            >
              {saving && !closing ? (isCreate ? t('panel.creating') : t('panel.saving')) : (isCreate ? t('panel.create') : t('panel.save'))}
            </button>
          </footer>
        )}
      </aside>
    </>
  );
}
