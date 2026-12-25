// An id per browser tab, the end of `locker` in POST /api/lock (`ui-<uuid>`), so that the
// server can tell tabs from each other and from the command line. It is kept in
// sessionStorage: after a reload the tab must get its own lock back and not compete with
// itself.

const STORAGE_KEY = 'wahss-ui-session-id';
let cached: string | null = null;

function generateUuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  // Older versions of Safari have no randomUUID.
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
  }
  // Not cryptographically safe, but enough for an id.
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export function getUiSessionId() {
  if (cached) return cached;
  try {
    const stored = sessionStorage.getItem(STORAGE_KEY);
    if (stored) {
      cached = stored;
      return cached;
    }
  } catch { /* sessionStorage turned off */ }
  const id = generateUuid();
  cached = id;
  try { sessionStorage.setItem(STORAGE_KEY, id); } catch { /* ignored */ }
  return id;
}
