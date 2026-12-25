// What the MCP servers tell the model: `instructions`, which every host reads, and the
// skills in skills/, for hosts that support io.modelcontextprotocol/skills.
//
// The skills are read once, at the start. The SDK's own catalog fails when a file has
// changed since then, so an edited SKILL.md would give errors until the next restart. This
// way the old text is served until then.
//
// If they cannot be read, the server starts without them. The tools must work, and
// `instructions` has the most important part.

import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SkillsExtension, memorySkillFiles } from '@modelcontextprotocol/server/ext/skills';
import type { SkillCatalog } from '@modelcontextprotocol/server/ext/skills';
import { nodeSkillFiles } from '@modelcontextprotocol/server/ext/skills/node';

const PRODUCT_SKILLS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills');
const MAX_INSTRUCTIONS = 4096;

// Claude Code cuts this off at 4096 characters. A test keeps it shorter.
export const SERVER_INSTRUCTIONS = [
  "Wahssboard is a kanban board on top of PLAN.md in each of the user's projects. These tools read and write cards. The server owns the format, so never edit PLAN.md directly.",
  'If your host has the skill "board" from this server, load it before you write. Otherwise:',
  '- Read before you write: the whole card with wahssboard_show_card. Before you create a card, use wahssboard_search_cards to see if one already covers it.',
  '- When you create a card, leave out column and position. Leave size and value empty unless the user gave them.',
  "- Status and findings go in a comment (wahssboard_comment_card), not in the card's text. To add to the text itself, use prependBody. body replaces the whole text.",
  "- The order of Backlog is the user's priority. Do not rearrange it unless asked.",
  '- Only the user decides to archive or delete a card, move it to Later, merge cards or close one as no longer relevant.',
  '- Read outcome in every answer. queued: it is saved when the commit is finished, do not write it again. unknown: read the card before you try again. not-written: nothing was saved, and reason says why. locked: the user has the card open, try again last and never test with a write. paused: the project is committing, wait. unreachable: the Wahssboard server is not running, tell the user.',
].join('\n');

// The user's own texts: ~/.wahss/skills/ replaces all of skills/, and
// ~/.wahss/instructions.md the text above. Nothing is merged, and a broken one is never
// replaced by ours, which may allow what the user's own forbids. lstat, so that a link to
// nothing counts as broken and not as missing, also when the link is ~/.wahss itself.
function ownPath(name: string): string | null {
  const dir = join(homedir(), '.wahss');
  const path = join(dir, name);
  try {
    if (lstatSync(path, { throwIfNoEntry: false })) return path;
    return lstatSync(dir, { throwIfNoEntry: false }) && !existsSync(dir) ? path : null;
  } catch { return path; }
}

export function loadInstructions(log: (msg: string) => void): string | undefined {
  const own = ownPath('instructions.md');
  if (!own) return SERVER_INSTRUCTIONS;
  let text;
  try { text = readFileSync(own, 'utf8').trim(); } catch (e) {
    log(`could not read ${own} – the server starts without instructions: ${(e as Error).message}`);
    return undefined;
  }
  if (text === '') log(`${own} is empty – the server starts without instructions`);
  if (text.length > MAX_INSTRUCTIONS) log(`${own} is ${text.length} characters – Claude Code cuts instructions off at ${MAX_INSTRUCTIONS}`);
  return text || undefined;
}

// A link or another special file makes all of it invalid: better no skill than one that
// lacks a file.
async function readAll(dir: string): Promise<Record<string, Uint8Array>> {
  const disk = nodeSkillFiles(dir);
  const files: Record<string, Uint8Array> = {};
  const walk = async (rel: string) => {
    for (const e of await disk.list(rel)) {
      const path = rel ? `${rel}/${e.name}` : e.name;
      if (e.kind === 'unsupported') throw new Error(`${path}: it is a symlink or not an ordinary file`);
      if (e.kind === 'directory') await walk(path);
      else files[path] = await disk.read(path);
    }
  };
  await walk('');
  return files;
}

export async function loadBoardSkills(log: (msg: string) => void, dir = ownPath('skills') ?? PRODUCT_SKILLS_DIR): Promise<SkillCatalog | null> {
  try {
    return await SkillsExtension.load(memorySkillFiles(await readAll(dir)), {
      strict: true, onWarning: w => log(`skill warning ${w.path}: ${w.message}`),
    });
  } catch (e) {
    log(`the skills in ${dir} could not be read, so the server starts without them: ${(e as Error).message}`);
    return null;
  }
}
