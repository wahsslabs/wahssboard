import { useEffect, useLayoutEffect, useRef, useState } from 'react';

// A popover in a portal in <body>, placed with `position: fixed` at its anchor. Without the
// portal the menu can be cut off (the overflow of the tab row) or end up under a later
// sibling.
//
// The hook handles the position, a resized window, scrolling, Esc and a click outside. That
// click is tested against BOTH the anchor and the menu: the menu is not a child of the
// anchor, and a click on the anchor must reach its own onClick, which toggles, instead of
// closing and opening again.

//   rect   the anchor's getBoundingClientRect()
//   align  'left': left edge to left edge, 'right': right edge to right edge
// The menu is always kept inside the window. If the window is narrower than the menu, the
// left margin wins.
//
// With `viewportHeight` the menu can also turn: under the anchor when at least FLIP_MIN px
// are free there, or more than above, otherwise over it, with `bottom` instead of `top`.
// `maxHeight` keeps it inside the window.
export const FLIP_MIN = 240;
export function anchoredPosition(rect: { left: number; right: number; bottom: number; top?: number; }, { align = 'left', width, viewportWidth, viewportHeight, margin = 8, gap = 4 }: { align?: string; width: number; viewportWidth: number; viewportHeight?: number; margin?: number; gap?: number; }): { left: number; top?: number; bottom?: number; maxHeight?: number; } {
  let left = align === 'right' ? rect.right - width : rect.left;
  left = Math.min(left, viewportWidth - width - margin);
  left = Math.max(left, margin);
  if (viewportHeight === undefined) return { left, top: rect.bottom + gap };
  const below = viewportHeight - rect.bottom - gap - margin;
  const above = rect.top! - gap - margin;
  const cap = Math.floor(viewportHeight * 0.6);
  if (below >= FLIP_MIN || below >= above) {
    return { left, top: rect.bottom + gap, maxHeight: Math.max(0, Math.min(cap, below)) };
  }
  return { left, bottom: viewportHeight - rect.top! + gap, maxHeight: Math.max(0, Math.min(cap, above)) };
}

// `enabled: false` turns off the placing and the click outside, for a menu shown as a sheet
// with its own backdrop. Esc always works. `flip: true` lets the menu turn upwards (see
// anchoredPosition). `escCapture: true` catches Esc on window in the capture phase and
// stops it there. The menu is the top layer, and the panel below must not be closed by the
// same press. `ignoreScroll` is a selector for a scrolling area that does not move the
// anchor, so that scrolling it does not close the menu. Returns { menuRef, pos }. `pos` is
// null until the anchor has been measured: do not render the menu before that.
export function useAnchoredPopover({ open, onClose, anchorRef, align = 'left', width, enabled = true, flip = false, escCapture = false, ignoreScroll }: {
  open: boolean; onClose: () => void; anchorRef: { current: HTMLElement | null }; align?: string; width: number;
  enabled?: boolean; flip?: boolean; escCapture?: boolean; ignoreScroll?: string;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top?: number; bottom?: number; maxHeight?: number } | null>(null);
  // In a ref, so that the listeners are not bound again at every render.
  const onCloseRef = useRef(onClose);
  useLayoutEffect(() => { onCloseRef.current = onClose; });

  useLayoutEffect(() => {
    if (!open || !enabled) { setPos(null); return; }
    let placed: DOMRect | null = null;
    function update() {
      const anchor = anchorRef.current;
      if (!anchor) return;
      placed = anchor.getBoundingClientRect();
      setPos(anchoredPosition(placed, {
        align, width, viewportWidth: window.innerWidth,
        viewportHeight: flip ? window.innerHeight : undefined,
      }));
    }
    update();
    // Scrolling moves the anchor away from the menu, so the menu closes, except when the
    // scrolling is INSIDE the menu. If the anchor's own area scrolls and the anchor is
    // still visible, the menu follows instead: pressing a button that is partly hidden
    // scrolls it into view AFTER the press, which would close the menu as it opens.
    function onScroll(e: Event) {
      // The page itself never scrolls. A phone moves it when the keyboard opens and closes. The
      // menu then stays with the field that is being typed in, and else follows its anchor.
      if (e.target === document) {
        const typing = document.activeElement;
        if (!(typing instanceof HTMLInputElement && menuRef.current?.contains(typing))) update();
        return;
      }
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) return;
      if (ignoreScroll && e.target instanceof Element && e.target.matches(ignoreScroll)) return;
      const anchor = anchorRef.current;
      if (anchor && e.target instanceof Element && e.target.contains(anchor)) {
        const a = anchor.getBoundingClientRect(), area = e.target.getBoundingClientRect();
        // The button of the large card panel is in the scrolling part but does not move.
        if (placed && a.top === placed.top && a.left === placed.left) return;
        if (a.top >= area.top - 1 && a.bottom <= area.bottom + 1 && a.left >= area.left - 1 && a.right <= area.right + 1) { update(); return; }
      }
      onCloseRef.current();
    }
    window.addEventListener('resize', update);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open, enabled, align, width, anchorRef, flip, ignoreScroll]);

  useEffect(() => {
    if (!open) return;
    if (escCapture) {
      function onCapture(e: KeyboardEvent) {
        if (e.key !== 'Escape') return;
        e.stopPropagation();
        e.preventDefault();
        onCloseRef.current();
      }
      window.addEventListener('keydown', onCapture, true);
      return () => window.removeEventListener('keydown', onCapture, true);
    }
    function onKey(e: KeyboardEvent) { if (e.key === 'Escape') onCloseRef.current(); }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, escCapture]);

  useEffect(() => {
    if (!open || !enabled) return;
    function onDown(e: Event) {
      const inAnchor = anchorRef.current?.contains(e.target as Node);
      const inMenu = menuRef.current?.contains(e.target as Node);
      if (!inAnchor && !inMenu) onCloseRef.current();
    }
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown, { passive: true });
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('touchstart', onDown);
    };
  }, [open, enabled, anchorRef]);

  return { menuRef, pos };
}

// Moves between the enabled buttons of the menu. True when the key was used, so that the
// caller can stop the page from scrolling.
export function stepMenuFocus(key: string, menu: HTMLElement | null): boolean {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) return false;
  const els = [...(menu?.querySelectorAll<HTMLElement>('button:not(:disabled)') || [])];
  if (els.length === 0) return false;
  const at = els.findIndex(el => el === document.activeElement);
  let next;
  if (key === 'Home') next = 0;
  else if (key === 'End') next = els.length - 1;
  else if (key === 'ArrowDown') next = at < 0 ? 0 : Math.min(els.length - 1, at + 1);
  else next = at < 0 ? 0 : Math.max(0, at - 1);
  els[next].focus();
  return true;
}
