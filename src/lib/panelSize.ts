// The size of the card panel on a computer: at the side, or large in the middle of the
// screen. The next card opens in the size that was chosen last. The choice belongs to this
// browser, since it depends on the screen, so it is not in the server's ui-state.
//
// A narrow window always shows the panel at the side. That is decided in index.css and not
// here, so the choice is still there when the window grows again.
export const PANEL_SIZE_KEY = 'wahssboard.panelSize';

// The last choice when it could not be stored. It then lasts until the page is reloaded.
let unstored: boolean | null = null;

export function readPanelLarge(): boolean {
  if (unstored !== null) return unstored;
  try { return localStorage.getItem(PANEL_SIZE_KEY) === 'large'; } catch { return false; }
}

export function savePanelLarge(large: boolean): void {
  try {
    localStorage.setItem(PANEL_SIZE_KEY, large ? 'large' : 'side');
    unstored = null;
  } catch { unstored = large; }
}
