import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  DndContext, closestCenter, MouseSensor, TouchSensor, useSensor, useSensors, MeasuringStrategy
} from '@dnd-kit/core';
import type { DragEndEvent, Modifier } from '@dnd-kit/core';
import { SortableContext, horizontalListSortingStrategy, useSortable, arrayMove } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import Icon from './Icon.tsx';
import { isPinned, countHiddenTabs, revealTab } from '../lib/projectTabs.ts';
import { t, tn } from '../lib/i18n.ts';

// The tab row. From the left:
//
// 1. THE PLUS TAB opens the project menu. If the open project is not pinned, it widens and
//   shows the project with a pin.
// 2. The PINNED projects as tabs. A double click unpins one. If it is the open one, the
//   user stays in the project.
// 3. "+N MORE", only when tabs are outside the row. Opens the project menu.
//
// See lib/projectTabs.ts for what pinned means. The row is only for a mouse and at least
// two projects. Otherwise the header has a project switcher (App.tsx).

// Tabs can only be dragged sideways.
function restrictToHorizontalAxis({ transform }: Parameters<Modifier>[0]) {
  return { ...transform, y: 0 };
}

function ActiveUnderline() {
  return (
    <span
      aria-hidden="true"
      className="absolute left-1 right-1 bottom-0 h-[2px] bg-(--accent) rounded-t-[2px]"
    />
  );
}

// The transition is only on while sorting, otherwise the tabs would slide once more after a
// drop. pan-x keeps the row scrollable by touch.
function SortableTab({ p, isActive, popping, onPopEnd, onTabClick, onTabDoubleClick }: {
  p: any; isActive: boolean; popping: boolean; onPopEnd: () => void;
  onTabClick: (name: string) => void; onTabDoubleClick: (name: string) => void;
}) {
  const {
    attributes, listeners, setNodeRef, transform, transition, isDragging, isSorting
  } = useSortable({ id: p.name, disabled: !p.exists });

  const style = {
    transform: CSS.Translate.toString(transform),
    transition: isSorting ? transition : 'none',
    touchAction: 'pan-x'
  };

  return (
    <button
      ref={setNodeRef}
      style={style}
      {...attributes}
      {...listeners}
      data-fidelity={isActive ? 'tab-active' : 'tab'}
      aria-current={isActive ? 'page' : undefined}
      onClick={() => onTabClick(p.name)}
      onDoubleClick={(e) => { e.preventDefault(); onTabDoubleClick(p.name); }}
      // The class is removed when the animation has ended, so that it does not run again at
      // a later render.
      onAnimationEnd={popping ? onPopEnd : undefined}
      disabled={!p.exists}
      className={`relative shrink-0 select-none inline-flex items-center gap-2 px-2.5 py-1.5 text-[13px] leading-4 whitespace-nowrap transition-opacity rounded-t-[5px] border border-b-0 border-transparent ${
        isActive ? 'font-semibold opacity-100' : 'opacity-65 hover:opacity-100'
      } ${!p.exists ? 'opacity-40 cursor-not-allowed' : ''} ${isDragging ? 'opacity-40 z-10' : ''} ${popping ? 'tab-pop' : ''}`}
      title={p.exists ? t('projects.unpinHint') : t('projects.missing')}
    >
      <span
        data-fidelity="tab-dot"
        className="w-2 h-2 rounded-full shrink-0"
        style={{ background: p.color || '#888' }}
      />
      {p.name}
      {isActive && <ActiveUnderline />}
    </button>
  );
}

export default function ProjectTabs({
  projects, current, hiddenProjects,
  onSelect, onReorder, onPin, onUnpin,
  menuOpen, menuFromMore, onToggleMenu, plusRef, moreRef,
  justPinned, onPopEnd
}: {
    projects: any[]; current: string; hiddenProjects: Set<string>;
    onSelect: (name: string) => void; onReorder: (names: string[]) => void;
    onPin: (name: string) => void; onUnpin: (name: string) => void;
    menuOpen: boolean; menuFromMore: boolean; onToggleMenu: (fromMore?: boolean) => void;
    plusRef: { current: any; }; moreRef: { current: HTMLButtonElement | null; };
    justPinned: string | null; onPopEnd: () => void;
  }) {
  const pinned = projects.filter(p => isPinned(hiddenProjects, p.name));
  // The open project, if it does NOT have a tab of its own: the plus tab shows it.
  const cur = projects.find(p => p.name === current) || null;
  const temp = cur && !isPinned(hiddenProjects, cur.name) ? cur : null;
  // Keeps the last unpinned project while the plus tab shrinks, otherwise the name would
  // disappear when the animation starts. In an effect and not while rendering, because
  // StrictMode renders twice.
  const [lastTemp, setLastTemp] = useState(temp);
  const tempName = temp ? temp.name : null;
  const tempColor = temp ? temp.color : null;
  useEffect(() => {
    if (tempName) setLastTemp({ name: tempName, color: tempColor });
  }, [tempName, tempColor]);
  const shown = temp || lastTemp;

  // offsetLeft is not affected by a tab that is dragged or animated.
  const scrollRef = useRef<HTMLDivElement>(null);
  const [hiddenTabs, setHiddenTabs] = useState(0);
  // The tab of the open project is kept in view when the row gets a new width, until the
  // user scrolls it away.
  const following = useRef(true);
  const placedAt = useRef(0);
  function measure() {
    const row = scrollRef.current;
    if (!row) return;
    const place = (el: HTMLElement) => ({ left: el.offsetLeft - row.offsetLeft, width: el.offsetWidth });
    const active = row.querySelector<HTMLElement>('[aria-current]');
    if (active && following.current) {
      const left = revealTab(place(active), { left: row.scrollLeft, width: row.clientWidth });
      if (left !== row.scrollLeft) row.scrollLeft = left;
      placedAt.current = row.scrollLeft;
    }
    const more = moreRef.current;
    setHiddenTabs(countHiddenTabs([...row.querySelectorAll<HTMLElement>('button')].map(place), {
      left: row.scrollLeft,
      width: row.clientWidth,
      spare: more ? more.offsetLeft + more.offsetWidth - row.offsetLeft - row.offsetWidth : 0,
    }));
  }
  const currentPinned = !!cur && !temp;
  const tabNames = JSON.stringify(pinned.map(p => p.name));
  useLayoutEffect(() => {
    following.current = true;
    measure();
  }, [current, currentPinned]);
  useLayoutEffect(() => {
    const row = scrollRef.current;
    if (!row) return;
    measure();
    // The tabs are measured too: they change width when the font has loaded, and the row
    // does not.
    const ro = new ResizeObserver(measure);
    ro.observe(row.parentElement!);
    ro.observe(row);
    for (const tab of row.querySelectorAll('button')) ro.observe(tab);
    const onScroll = () => {
      if (Math.abs(row.scrollLeft - placedAt.current) > 1) following.current = false;
      measure();
    };
    row.addEventListener('scroll', onScroll, { passive: true });
    return () => { ro.disconnect(); row.removeEventListener('scroll', onScroll); };
  }, [tabNames]);

  // The browser sends a click after a drag, since the tab follows the pointer. Without this
  // the project would change after every sorting.
  const justDraggedRef = useRef(false);

  // A click or double click must not start a drag, and on a touch screen the row is
  // scrolled in the same place.
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 8 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 350, tolerance: 6 } })
  );

  function handleDragEnd({ active, over }: DragEndEvent) {
    justDraggedRef.current = true;
    setTimeout(() => { justDraggedRef.current = false; }, 0);
    if (!over || active.id === over.id || !onReorder) return;
    // Counted in the WHOLE list: unpinned projects stay next to their neighbours, so the
    // tab ends up where it was dropped.
    const names = projects.map(p => p.name);
    const oldIdx = names.indexOf(active.id as string);
    const newIdx = names.indexOf(over.id as string);
    if (oldIdx < 0 || newIdx < 0) return;
    onReorder(arrayMove(names, oldIdx, newIdx));
  }

  function handleTabClick(name: string) {
    if (justDraggedRef.current) {
      justDraggedRef.current = false;
      return;
    }
    onSelect(name);
  }

  return (
    <nav className="tabs" aria-label={t('projects.navLabel')}>
      <div
        ref={plusRef}
        data-fidelity="tab-plus"
        className={`tab-plus${temp ? ' expanded' : ''}${menuOpen && !menuFromMore ? ' open' : ''}`}
      >
        <button
          type="button"
          data-fidelity="tab-plus-main"
          className="tab-plus-main"
          onClick={() => onToggleMenu()}
          aria-haspopup="dialog"
          aria-expanded={menuOpen && !menuFromMore}
          aria-label={temp ? t('projects.allNow', { name: temp.name }) : t('projects.all')}
          title={t('projects.all')}
        >
          <Icon name="plus" size={16} />
          <span className="tab-plus-label" aria-hidden={!temp}>
            {shown && <span data-fidelity="tab-plus-dot" className="tab-plus-dot" style={{ background: shown.color || '#888' }} />}
            {shown && <span data-fidelity="tab-plus-name" className="tab-plus-name">{shown.name}</span>}
          </span>
        </button>
        {temp && (
          <button
            type="button"
            data-fidelity="tab-plus-pin"
            className="tab-plus-pin"
            onClick={() => onPin(temp.name)}
            title={t('projects.pin', { name: temp.name })}
            aria-label={t('projects.pin', { name: temp.name })}
          >
            <Icon name="pin" size={12} />
          </button>
        )}
      </div>
      <div ref={scrollRef} className="tabs-scroll" style={{ touchAction: 'pan-x' }}>
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          modifiers={[restrictToHorizontalAxis]}
          // The row scrolls during a drag, and without measuring again the tab lands in the
          // wrong place in Safari.
          measuring={{ droppable: { strategy: MeasuringStrategy.Always } }}
          onDragEnd={handleDragEnd}
          onDragCancel={() => { justDraggedRef.current = false; }}
        >
          <SortableContext
            items={pinned.map(p => p.name)}
            strategy={horizontalListSortingStrategy}
          >
            {pinned.map(p => (
              <SortableTab
                key={p.name}
                p={p}
                isActive={current === p.name}
                popping={justPinned === p.name}
                onPopEnd={onPopEnd}
                onTabClick={handleTabClick}
                // The two clicks before it have already opened the project.
                onTabDoubleClick={onUnpin}
              />
            ))}
          </SortableContext>
        </DndContext>
      </div>
      {hiddenTabs > 0 && (
        <button
          ref={moreRef}
          type="button"
          data-fidelity="tabs-more"
          className="tabs-more"
          onClick={() => onToggleMenu(true)}
          aria-haspopup="dialog"
          aria-expanded={menuOpen && menuFromMore}
          aria-label={tn('projects.moreLabel', hiddenTabs)}
        >
          {t('projects.more', { count: hiddenTabs })}
          <Icon name="chevron-down" size={12} />
        </button>
      )}
    </nav>
  );
}
