/**
 * Where the copy gets its `node_modules`. The copy is in a temporary folder, so the folder has
 * to be linked in. A git worktree inside the repository has none in its root, and Node finds
 * the one of the main checkout further up. This looks in the same places.
 */
import fs from 'node:fs';
import path from 'node:path';

/**
 * The first `node_modules` in `start` or above it, or null. `stopAt` is the last folder that is
 * tried, for tests that must not depend on what is above their temporary folder.
 */
export function findNodeModulesUp(start, stopAt = null) {
  let dir = path.resolve(start);
  const stop = stopAt === null ? null : path.resolve(stopAt);
  for (;;) {
    const candidate = path.join(dir, 'node_modules');
    try {
      if (fs.statSync(candidate).isDirectory()) return candidate;
    } catch { /* not here: try the folder above */ }
    if (stop !== null && dir === stop) return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
