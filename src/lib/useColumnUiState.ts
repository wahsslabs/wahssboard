// Hidden and collapsed columns per project. The server's value wins if it has one for the
// project, otherwise it gets the one from localStorage. Board is mounted anew per project,
// so the hook runs again at a change.
import { useEffect, useState } from 'react';
import { fetchUiState, pushUiPatch, subscribeUiState } from './uiState.ts';

export function useColumnUiState(projectName: string) {
  const HIDDEN_COLS_KEY = `wahssboard.hiddenCols.${projectName}`;
  const COLLAPSED_COLS_KEY = `wahss.collapsedCols.${projectName}`;

  // Only the optional columns can be hidden.
  const [hiddenColIds, setHiddenColIds] = useState(() => {
    try {
      const saved = localStorage.getItem(HIDDEN_COLS_KEY);
      return saved ? new Set<string>(JSON.parse(saved)) : new Set<string>();
    } catch { return new Set<string>(); }
  });
  // True when the server has answered, whatever the answer. Until then hiddenColIds may be
  // an old cache, and no effect should act on it.
  const [hydrated, setHydrated] = useState(false);
  // A hidden column is not shown at all, a collapsed one is a narrow strip with name and
  // count.
  const [collapsedColIds, setCollapsedColIds] = useState(() => {
    try {
      const saved = localStorage.getItem(COLLAPSED_COLS_KEY);
      return saved ? new Set<string>(JSON.parse(saved)) : new Set<string>();
    } catch { return new Set<string>(); }
  });

  function toggleColHidden(colId: string) {
    setHiddenColIds(prev => {
      const next = new Set(prev);
      if (next.has(colId)) next.delete(colId); else next.add(colId);
      try { localStorage.setItem(HIDDEN_COLS_KEY, JSON.stringify([...next])); } catch {}
      pushUiPatch({ hiddenCols: { [projectName]: [...next] } });
      return next;
    });
  }

  // Writes nothing when none of the ids is hidden.
  function unhideCols(ids: string[]) {
    setHiddenColIds(prev => {
      if (!ids.some(id => prev.has(id))) return prev;
      const next = new Set(prev);
      for (const id of ids) next.delete(id);
      try { localStorage.setItem(HIDDEN_COLS_KEY, JSON.stringify([...next])); } catch {}
      pushUiPatch({ hiddenCols: { [projectName]: [...next] } });
      return next;
    });
  }

  function toggleColCollapsed(colId: string) {
    setCollapsedColIds(prev => {
      const next = new Set(prev);
      if (next.has(colId)) next.delete(colId); else next.add(colId);
      try { localStorage.setItem(COLLAPSED_COLS_KEY, JSON.stringify([...next])); } catch {}
      pushUiPatch({ collapsedCols: { [projectName]: [...next] } });
      return next;
    });
  }

  // The server wins if it has a value for the project, otherwise it gets ours. Later
  // changes from other tabs and devices are read at intervals.
  useEffect(() => {
    let cancelled = false;
    fetchUiState().then((s) => {
      if (cancelled) return;
      setHydrated(true);
      if (!s) return;
      const h = s.hiddenCols?.[projectName];
      const c = s.collapsedCols?.[projectName];
      if (Array.isArray(h)) setHiddenColIds(new Set(h));
      else if (hiddenColIds.size) pushUiPatch({ hiddenCols: { [projectName]: [...hiddenColIds] } });
      if (Array.isArray(c)) setCollapsedColIds(new Set(c));
      else if (collapsedColIds.size) pushUiPatch({ collapsedCols: { [projectName]: [...collapsedColIds] } });
    });
    const unsub = subscribeUiState((s) => {
      const h = s.hiddenCols?.[projectName];
      const c = s.collapsedCols?.[projectName];
      if (Array.isArray(h)) setHiddenColIds(new Set(h));
      if (Array.isArray(c)) setCollapsedColIds(new Set(c));
    });
    return () => { cancelled = true; unsub(); };
  }, [projectName]);

  return { hiddenColIds, collapsedColIds, hydrated, toggleColHidden, unhideCols, toggleColCollapsed };
}
