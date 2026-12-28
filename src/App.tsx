import { useEffect, useLayoutEffect, useMemo, useRef, useState, useCallback, type SetStateAction } from 'react';
import { listProjects } from './lib/api.ts';
import { onShown } from './lib/onShown.ts';
import { readAhead } from './lib/boardKeep.ts';
import { removePagePlaceholder } from './lib/loading.ts';
import { fetchUiState, pushUiPatch, subscribeUiState, saveDoneKeep } from './lib/uiState.ts';
import { normalizeDoneKeep, DONE_KEEP_DEFAULT } from './lib/doneKeep.ts';
import {
  readCachedSettings, writeCachedSettings, APP_NAME, settingsFromUiState,
  readCachedLanguage, writeCachedLanguage
} from './lib/settings.ts';
import { t, rich, normalizeLanguageSetting, type LanguageSetting } from './lib/i18n.ts';
import { useLanguage } from './lib/useLanguage.ts';
import { applyTheme, SYSTEM_DARK_QUERY } from './lib/theme.ts';
import { orderProjects, pin, unpin, projectToShow, projectInHash, HASH_PREFIX } from './lib/projectTabs.ts';
import { useMobileUx } from './lib/useMobileUx.ts';
import type { BoardFilters } from './lib/boardFilter.ts';
import ProjectTabs from './components/ProjectTabs.tsx';
import ProjectMenu from './components/ProjectMenu.tsx';
import Icon from './components/Icon.tsx';
import Board from './components/Board.tsx';

function readHash() {
  return typeof window === 'undefined' ? null : projectInHash(window.location.hash || '');
}

function writeHash(value: string | null) {
  if (typeof window === 'undefined') return;
  if (!value) return;
  const hash = HASH_PREFIX + encodeURIComponent(value);
  if (window.location.hash === hash) return;
  // pushState gives one step in the history per project. A change that comes from the
  // address does not pass here, so there is no loop.
  history.pushState(null, '', hash);
}

const HIDDEN_PROJECTS_KEY = 'wahssboard.hiddenProjects';
const PROJECT_ORDER_KEY = 'wahssboard.projectOrder';
const LAST_PROJECT_KEY = 'wahssboard.lastProject';

// The project opened last. Kept on the device ON PURPOSE and not synced: where the user is
// looking belongs to the device. Needed because an app on the home screen starts without a
// project in the address.
function readLastProject() {
  try { return localStorage.getItem(LAST_PROJECT_KEY) || null; } catch { return null; }
}
function persistLastProject(name: string) {
  try { localStorage.setItem(LAST_PROJECT_KEY, name); } catch {}
}

// localStorage is the cache for the first render, and the server shares it with other
// devices. `hiddenProjects` is the UNPINNED projects, see lib/projectTabs.ts.
function persistHiddenProjects(arr: string[]) {
  try { localStorage.setItem(HIDDEN_PROJECTS_KEY, JSON.stringify(arr)); } catch {}
  pushUiPatch({ hiddenProjects: arr });
}
function persistProjectOrder(arr: string[]) {
  try { localStorage.setItem(PROJECT_ORDER_KEY, JSON.stringify(arr)); } catch {}
  pushUiPatch({ projectOrder: arr });
}

// How long a device without a cached language waits for the server's choice.
const LANGUAGE_WAIT_MS = 1500;

// Null when the browser refuses even the access: reading `window.localStorage` can throw.
function safeStorage() {
  try { return window.localStorage; } catch { return null; }
}

export default function App() {
  const [projects, setProjects] = useState<any[]>([]);
  // Tells "no projects" from "no answer yet".
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [current, setCurrentRaw] = useState(() => readHash() || readLastProject());
  const [error, setError] = useState<string | null>(null);
  // The UNPINNED projects: those without a tab.
  const [hiddenProjects, setHiddenProjects] = useState(() => {
    try {
      const saved = localStorage.getItem(HIDDEN_PROJECTS_KEY);
      return saved ? new Set<string>(JSON.parse(saved)) : new Set<string>();
    } catch { return new Set<string>(); }
  });
  // Has the server answered, or failed? Until then the pins and the order are only this
  // device's cache.
  const [uiHydrated, setUiHydrated] = useState(false);
  // Kept here because several buttons open the menu.
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const tabPlusRef = useRef<HTMLDivElement>(null);
  const tabsMoreRef = useRef<HTMLButtonElement>(null);
  const switchRef = useRef<HTMLButtonElement>(null);
  // Which of the two buttons in the tab row opened the menu.
  const [menuFromMore, setMenuFromMore] = useState(false);
  function toggleProjectMenu(fromMore = false) {
    setMenuFromMore(fromMore);
    setProjectMenuOpen(o => !o);
  }
  // The project that was just pinned HERE, whose tab is animated. One pinned on another
  // device is not.
  const [justPinned, setJustPinned] = useState<string | null>(null);

  // If the focus was INSIDE the menu it goes back to the button that opened it. Otherwise
  // it would end up on <body>, and the next Tab would start from the top of the page. A
  // click outside has already moved it.
  function closeProjectMenu() {
    const active = document.activeElement;
    const inMenu = active instanceof Element && !!active.closest('.pm-panel');
    setProjectMenuOpen(false);
    if (inMenu) (switchRef.current ?? (menuFromMore ? tabsMoreRef.current : null) ?? tabPlusRef.current?.querySelector('button'))?.focus();
  }

  // Only opens: looking at a project does not pin it. The next project is read first, so that the
  // page goes from cards to cards. Only the last choice counts, also
  // when it is the same project again.
  const choiceRef = useRef(0);
  // The project that is being read. The header has its name at once, over the cards of the one before.
  const [opening, setOpening] = useState<string | null>(null);
  function activateProject(name: string) {
    // Not once more: that would stop the reading that is waited for.
    if (name === opening) return;
    const choice = ++choiceRef.current;
    if (name === current) { setOpening(null); return; }
    setOpening(name);
    void readAhead(name).then(() => {
      if (choiceRef.current !== choice) return;
      setOpening(null);
      setCurrent(name);
    });
  }

  // The project gets a tab, first in the row.
  function pinProject(name: string) {
    const next = pin(projectOrder, hiddenProjects, name);
    setHiddenProjects(next.hidden);
    setProjectOrder(next.order);
    persistHiddenProjects([...next.hidden]);
    persistProjectOrder(next.order);
    setJustPinned(name);
  }

  // If it is the open project the user stays in it.
  function unpinProject(name: string) {
    const next = unpin(hiddenProjects, name);
    if (next === hiddenProjects) return;
    setHiddenProjects(next);
    persistHiddenProjects([...next]);
  }

  // Empty: the order of the config.
  const [projectOrder, setProjectOrder] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem(PROJECT_ORDER_KEY);
      return saved ? JSON.parse(saved) : [];
    } catch { return []; }
  });
  // Kept here because Board is mounted anew for each project. Only in memory: a reload
  // starts without filters.
  const [filtersByProject, setFiltersByProject] = useState<Record<string, BoardFilters>>({});

  // The settings follow the user between devices. The cache gives the first render the
  // right values.
  const [settings, setSettings] = useState(() => readCachedSettings(safeStorage()));
  const [cachedLanguage] = useState(() => readCachedLanguage(safeStorage()));
  const [languageSetting, setLanguageSetting] = useState<LanguageSetting>(cachedLanguage ?? 'system');
  function applyLanguageSetting(next: LanguageSetting) {
    setLanguageSetting(next);
    writeCachedLanguage(safeStorage(), next);
  }
  function changeSettings(patch: { defaultAssigned?: string; theme?: string; language?: string; boardName?: string }) {
    const { language, ...rest } = patch;
    if (language !== undefined) {
      const next = normalizeLanguageSetting(language);
      applyLanguageSetting(next);
      pushUiPatch({ language: next });
      return;
    }
    const next = settingsFromUiState({ ...settings, ...rest });
    setSettings(next);
    writeCachedSettings(safeStorage(), next);
    // Only what was changed: the others may be older here than on the server.
    pushUiPatch(Object.fromEntries(Object.keys(rest).map(k => [k, next[k as keyof typeof next]])));
  }
  // An answer from the server, or a change from another device.
  function applyRemoteSettings(state: any) {
    const next = settingsFromUiState(state);
    setSettings(next);
    writeCachedSettings(safeStorage(), next);
    applyLanguageSetting(normalizeLanguageSetting(state?.language));
    setDoneKeep(normalizeDoneKeep(state?.doneKeep));
  }
  // Only the server's value, without a cache. Set when the server has accepted it. A
  // refused value goes on to the menu, which shows the error.
  const [doneKeep, setDoneKeep] = useState(DONE_KEEP_DEFAULT);
  // Names from the settings that were refused after the menu had closed. Above the board and not in it,
  // so that they are still there after a change of project.
  const [nameErrors, setNameErrors] = useState<string[]>([]);
  async function changeDoneKeep(value: number) {
    await saveDoneKeep(value);
    setDoneKeep(value);
  }
  // When the choice changes, and when the system changes and the choice is to follow it.
  useEffect(() => {
    applyTheme(settings.theme);
    if (typeof window === 'undefined' || !window.matchMedia) return undefined;
    const mq = window.matchMedia(SYSTEM_DARK_QUERY);
    const onChange = () => applyTheme(settings.theme);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [settings.theme]);
  // Where Board puts its button. State and not a ref: Board must be drawn again when the
  // place exists.
  const [headerActionsEl, setHeaderActionsEl] = useState<HTMLDivElement | null>(null);

  function saveProjectOrder(names: string[]) {
    setProjectOrder(names);
    persistProjectOrder(names);
  }

  // Keeps the state and the address in step.
  const setCurrent = useCallback((next: SetStateAction<string | null>) => {
    setCurrentRaw(prev => {
      const value = typeof next === 'function' ? next(prev) : next;
      if (value) writeHash(value);
      return value;
    });
  }, []);

  function refresh() {
    return listProjects()
      .then(d => {
        setProjects(d.projects);
        setProjectsLoaded(true);
        setError(null);
      })
      .catch(e => setError(e.message));
  }

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 30000);
    const off = onShown(refresh);
    // Back and forward in the browser.
    function onHash() {
      choiceRef.current++;
      setOpening(null);
      setCurrentRaw(readHash());
    }
    window.addEventListener('hashchange', onHash);
    return () => {
      clearInterval(timer);
      off();
      window.removeEventListener('hashchange', onHash);
    };
  }, []);

  // Fetches the pins and the order. An empty server gets the values of this device. Changes
  // from other tabs and devices are read at intervals.
  useEffect(() => {
    let cancelled = false;
    fetchUiState().then((s) => {
      if (cancelled) return;
      // Also when the server did not answer: the cache is used then, and the choice below
      // must not wait for ever.
      setUiHydrated(true);
      if (!s) return;
      // Before the check for an empty server: the language does not count there, but must
      // apply from the first render.
      if (s.language !== undefined) applyLanguageSetting(normalizeLanguageSetting(s.language));
      const serverEmpty = !s.hiddenProjects?.length && !s.projectOrder?.length
        && !Object.keys(s.hiddenCols || {}).length && !Object.keys(s.collapsedCols || {}).length;
      if (serverEmpty) {
        const hp = [...hiddenProjects];
        if (hp.length) pushUiPatch({ hiddenProjects: hp });
        if (projectOrder.length) pushUiPatch({ projectOrder });
        return;
      }
      setHiddenProjects(new Set(s.hiddenProjects || []));
      setProjectOrder(Array.isArray(s.projectOrder) ? s.projectOrder : []);
      applyRemoteSettings(s);
    });
    const unsub = subscribeUiState((s) => {
      setHiddenProjects(new Set(s.hiddenProjects || []));
      setProjectOrder(Array.isArray(s.projectOrder) ? s.projectOrder : []);
      applyRemoteSettings(s);
    });
    return () => { cancelled = true; unsub(); };
    // Runs once and reads the starting values.
  }, []);

  const sortedProjects = useMemo(() => orderProjects(projects, projectOrder), [projects, projectOrder]);

  // The open project always exists in the config, and existed on disk when it was opened. It
  // does NOT need to be pinned. Otherwise another one is chosen (lib/projectTabs.ts).
  //
  // `skipPersistOnce`: when PLAN.md is missing for the MOMENT, for example during a git
  // checkout, the memory of the last project must NOT be overwritten. The file comes back.
  // A project removed from the config is really gone, and the memory is updated.
  const skipPersistOnce = useRef(false);
  const openedRef = useRef<string | null>(null);
  useEffect(() => {
    if (sortedProjects.length === 0) return;
    if (sortedProjects.find(p => p.name === current)?.exists) openedRef.current = current;
    const { target, keepMemory } = projectToShow(current, sortedProjects, hiddenProjects, openedRef.current);
    // Nothing changes, so the effect below does not run. The flag would then stay and
    // swallow the next REAL change.
    if (target === current) return;
    // Another project is chosen only after the server's answer: without a cache all
    // projects look pinned, and the wrong one would be opened and stay open.
    if (!uiHydrated) return;
    if (keepMemory) skipPersistOnce.current = true;
    setCurrent(target);
  }, [current, sortedProjects, hiddenProjects, uiHydrated, setCurrent]);

  // Puts the project in the address when it came from localStorage. Without it, going BACK
  // to this step in the history would have no project, and another one would be opened and
  // remembered. replaceState, so that no extra step is made.
  const didSyncInitialHash = useRef(false);
  useEffect(() => {
    if (didSyncInitialHash.current) return;
    if (!current) return;
    didSyncInitialHash.current = true;
    if (typeof window !== 'undefined' && !window.location.hash) {
      history.replaceState(null, '', HASH_PREFIX + encodeURIComponent(current));
    }
  }, [current]);

  // In an effect and not in setCurrent, because not every change passes that one. A user
  // who always opens the same project would otherwise never get it stored.
  useEffect(() => {
    if (!current) return;
    // Skip ONE write, see skipPersistOnce above.
    if (skipPersistOnce.current) { skipPersistOnce.current = false; return; }
    persistLastProject(current);
  }, [current]);

  // Makes the browser's history readable.
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const name = settings.boardName || APP_NAME;
    document.title = current ? `${current} · ${name}` : name;
  }, [current, settings.boardName]);

  // On a touch screen the project is changed with the switcher in the header.
  const mobileUx = useMobileUx();
  // A single project has no tab row.
  const single = projects.length === 1;
  const showTabs = !mobileUx && !single;
  const named = opening ?? current;
  const namedProject = sortedProjects.find(p => p.name === named) || null;

  // Where the header ends. The archive starts there (--chrome-bottom). Must be before the
  // early returns below, because of the rules of hooks.
  const chromeEndRef = useRef<HTMLDivElement>(null);
  // Without a cached language, wait a moment for the server rather than show the wrong one
  // first. A late answer still changes it.
  const [languageWaitOver, setLanguageWaitOver] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLanguageWaitOver(true), LANGUAGE_WAIT_MS);
    return () => clearTimeout(timer);
  }, []);
  const language = useLanguage(languageSetting, cachedLanguage !== null || uiHydrated || languageWaitOver);
  useLayoutEffect(() => {
    const el = chromeEndRef.current;
    if (!el) return;
    const root = document.documentElement;
    const measure = () => root.style.setProperty('--chrome-bottom', `${Math.round(el.getBoundingClientRect().bottom)}px`);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    window.addEventListener('resize', measure);
    return () => { ro.disconnect(); window.removeEventListener('resize', measure); };
  }, [showTabs, current, language, projectsLoaded]);

  // Until there is something to show, the grey columns of index.html are. The open project may
  // have to wait for the settings from the server.
  const drawn = !!language && (projects.length === 0 ? projectsLoaded || error !== null : projectsLoaded && !!current);
  useLayoutEffect(() => { if (drawn) removePagePlaceholder(); }, [drawn]);

  if (!language) return null;
  // Only when no list has ever loaded: one failed refresh must not replace an open board,
  // where a panel may have unsaved text.
  if (error && projects.length === 0) return <div className="p-6 text-red-500 text-sm">{t('app.serverError', { message: error })}</div>;
  // The number of projects decides whether there is a tab row. Draw nothing until it is
  // known, so that the content does not jump.
  if (!projectsLoaded) return null;
  if (!current && projects.length === 0) {
    return <div className="p-6 ink-muted text-sm">{rich('app.noProjects', { command: <code className="font-mono">wahss init</code> })}</div>;
  }
  if (!current) return <div className="p-6 ink-muted text-sm">{t('app.initializing')}</div>;

  return (
    // index.css sets the height, which differs between the browser and the installed app.
    <div className="h-full flex flex-col">
      {/* The header is above the board's own layers. The padding at the top keeps it
          clear of the notch when the app is installed. */}
      <header
        ref={showTabs ? undefined : chromeEndRef}
        data-fidelity="app-header"
        // The space before ${…} matters: Tailwind reads class names from the source, and
        // "pb-2${" is not one.
        className={`relative z-70 surface flex items-center gap-2 px-3 pt-2 pb-2 ${showTabs ? '' : 'border-b border-soft'}`}
        style={{ paddingTop: 'calc(env(safe-area-inset-top, 0px) + 10px)' }}
      >
        {/* Inline and not <img>, so that it takes the colour of the text. */}
        <svg
          xmlns="http://www.w3.org/2000/svg"
          viewBox="0 0 32 32"
          width="22"
          height="22"
          aria-hidden="true"
          className="shrink-0 ml-2.5"
          style={{ color: 'var(--accent)' }}
        >
          <g fill="currentColor">
            <rect x="2" y="4" width="4" height="24" rx="1" />
            <rect x="8" y="20" width="4" height="8" rx="1" />
            <rect x="14" y="10" width="4" height="18" rx="1" />
            <rect x="20" y="20" width="4" height="8" rx="1" />
            <rect x="26" y="4" width="4" height="24" rx="1" />
          </g>
        </svg>
        {/* The name of the open project, which opens the project menu. */}
        {!mobileUx && (
          <h1 data-fidelity="app-title" className={settings.boardName ? 'text-[14px] font-medium ink-muted truncate max-w-[min(260px,35%)] shrink-0' : 'sr-only'}>{settings.boardName || APP_NAME}</h1>
        )}
        {!showTabs && (
          <button
            ref={switchRef}
            type="button"
            data-fidelity="project-switch"
            className={mobileUx ? 'project-switch' : 'project-switch beside-title'}
            onClick={() => toggleProjectMenu()}
            aria-label={t('projects.allNow', { name: named! })}
            aria-haspopup="dialog"
            aria-expanded={projectMenuOpen}
          >
            <span className="project-switch-dot" style={{ background: namedProject?.color || '#888' }} />
            <span className="project-switch-name">{named}</span>
            <Icon name="chevron-down" size={15} className="project-switch-chevron" />
          </button>
        )}
        {/* Board puts the settings here, because their menu needs its columns. */}
        <div ref={setHeaderActionsEl} data-fidelity="header-actions" className="ml-auto flex items-center gap-1 shrink-0" />
      </header>
      {/* Without a tab row the header has the line. */}
      {showTabs && (
        <div ref={chromeEndRef} className="relative z-70 surface border-b border-soft">
          <ProjectTabs
            projects={sortedProjects}
            current={named!}
            hiddenProjects={hiddenProjects}
            onSelect={activateProject}
            onReorder={saveProjectOrder}
            onPin={pinProject}
            onUnpin={unpinProject}
            menuOpen={projectMenuOpen}
            menuFromMore={menuFromMore}
            onToggleMenu={toggleProjectMenu}
            plusRef={tabPlusRef}
            moreRef={tabsMoreRef}
            justPinned={justPinned}
            onPopEnd={() => setJustPinned(null)}
          />
        </div>
      )}
      <ProjectMenu
        open={projectMenuOpen}
        onClose={closeProjectMenu}
        anchorRef={showTabs ? (menuFromMore ? tabsMoreRef : tabPlusRef) : switchRef}
        align={showTabs && menuFromMore ? 'right' : 'left'}
        projects={sortedProjects}
        current={named!}
        hiddenProjects={hiddenProjects}
        onSelect={activateProject}
        onPin={pinProject}
        onUnpin={unpinProject}
      />
      {nameErrors.length > 0 && (
        <div role="alert" data-fidelity="name-error" className="shrink-0 px-4 py-2 bg-red-100 dark:bg-red-900/30 border-b border-red-300 dark:border-red-700 text-sm flex items-center justify-between gap-3">
          <span className="text-red-900 dark:text-red-200 flex items-center gap-1.5 min-w-0">
            <Icon name="alert-triangle" size={14} />
            <span className="min-w-0 wrap-anywhere whitespace-pre-line">{nameErrors.join('\n')}</span>
          </span>
          <button type="button" onClick={() => setNameErrors([])} className="text-xs ink-muted hover:underline">
            {t('common.closeInline')}
          </button>
        </div>
      )}
      <main className="flex-1 min-h-0 surface-2 overflow-hidden">
        {/* key={current} mounts Board anew for each project, so that no state leaks
            from one to the next. */}
        <Board
          key={current}
          projectName={current}
          filters={filtersByProject[current]}
          onFiltersChange={f => setFiltersByProject(prev => ({ ...prev, [current]: f }))}
          settings={{ ...settings, language: languageSetting }}
          onSettingsChange={changeSettings}
          doneKeep={doneKeep}
          onDoneKeepChange={changeDoneKeep}
          onNameError={message => setNameErrors(prev => [...prev, t('team.notSaved', { message })])}
          headerActionsEl={headerActionsEl}
        />
      </main>
    </div>
  );
}
