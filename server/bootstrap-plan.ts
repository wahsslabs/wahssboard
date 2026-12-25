// Creates PLAN.md for a project that has none, when the project is added
// (`wahss init`, POST /api/projects) or later (POST /api/plan/:project).
//
// An existing file with content is never overwritten or changed. O_EXCL
// (createProjectFile in project-file.ts) guarantees that, and nothing else does. A
// check with existsSync first would protect against the same thing, so no test
// could tell whether either works, and it misses a symlink without a target, which
// 'wx' refuses to follow.

import { basename, dirname } from 'node:path';
import { columnHeadingLine } from './parser.ts';
import { ProjectFileError, createProjectFile, fillEmptyProjectFile } from './project-file.ts';

// A title and the basic columns, empty. unit-test.ts checks that the text is read
// as empty columns and written back byte for byte.
export function bootstrapPlanText(projectName: string) {
  return [
    `# ${projectName} – Plan`,
    '',
    columnHeadingLine('backlog'),
    '',
    columnHeadingLine('doing'),
    '',
    columnHeadingLine('review'),
    '',
    columnHeadingLine('done'),
    '',
  ].join('\n');
}

// A PLAN.md of 0 bytes is what an interrupted creation leaves behind: the file is
// opened before the text is written. It is filled, or `wahss init` could never be
// run again. A file that cannot be opened is not filled. A link or a folder gives
// its error back.
function fillEmptyFile(path: string, text: string): boolean | ProjectFileError {
  try { return fillEmptyProjectFile(path, text); } catch (e) {
    return e instanceof ProjectFileError ? e : false;
  }
}

// Creates the file or says why not. Folders are never created: a misspelled path
// must give an error, not a new folder. A missing project folder (ENOENT) or a file
// where the folder should be (ENOTDIR) becomes 404. The folder is not checked first,
// for the same reason as the file: the error code is the check.
export function createPlanFile(path: string, projectName: string) {
  // Only LF: the parser splits lines on LF, and a lone CR in the name still gives a
  // plan that can be read and is written back byte for byte.
  if (projectName.includes('\n')) {
    return { ok: false, status: 400, error: 'the project name must be one line' };
  }
  if (basename(path) !== 'PLAN.md') {
    return { ok: false, status: 409, error: `the path in the project list is not a PLAN.md: ${path}. Nothing was saved` };
  }
  try {
    createProjectFile(path, bootstrapPlanText(projectName));
  } catch (e) {
    if (e.code === 'EEXIST') {
      const filled = fillEmptyFile(path, bootstrapPlanText(projectName));
      if (filled === true) return { ok: true, status: 201 };
      if (filled) return { ok: false, status: 409, error: `there is already a PLAN.md: ${path}. ${filled.message}. Nothing was saved` };
      return { ok: false, status: 409, error: `there is already a PLAN.md: ${path}. Nothing was saved` };
    }
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') {
      return { ok: false, status: 404, error: `there is no such folder: ${dirname(path)}. Nothing was saved` };
    }
    if (e.code === 'EACCES' || e.code === 'EPERM' || e.code === 'EROFS') {
      return { ok: false, status: 403, error: `PLAN.md can't be created in ${dirname(path)}: the folder is read-only for the Wahssboard server (${e.code}) – nothing was saved` };
    }
    throw e;
  }
  return { ok: true, status: 201 };
}
