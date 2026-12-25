/**
 * How long will a run take, and how is a long list divided? No side effects, so it can be
 * tested without starting the runner (budget-test.ts).
 *
 * The limit is there because of an easy mistake: a list whose `command` is `npm test`, with
 * targets that have no command of their own, runs the whole suite once per mutation.
 *
 * The estimate is measured and not guessed: every command is run once without mutations (the
 * baseline), and a mutation runs the same command. It is still rough, since a crash ends a run
 * early and the load on the computer varies.
 */

import { createHash } from 'node:crypto';

// Long enough for a careful list, short enough that a mistake does not hold up the computer.
export const DEFAULT_BUDGET_S = 25 * 60;

export function fmtDuration(ms) {
  if (ms < 10000) return `${(ms / 1000).toFixed(1)} s`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const min = Math.floor(s / 60);
  const rest = s % 60;
  if (min < 120) return rest === 0 ? `${min} min` : `${min} min ${rest} s`;
  const h = Math.floor(min / 60);
  return `${h} h ${min % 60} min`;
}

/**
 * `baselineMs` has the time of each command that has been measured. One that is missing counts
 * as 0, so the total is then a LOWER limit (`complete: false`). The most expensive comes first.
 */
export function estimateRun(mutations, topCommand, baselineMs): { totalMs; complete; perCommand; } {
  const byCmd = new Map();
  for (const m of mutations) {
    const cmd = m.command || topCommand;
    if (!byCmd.has(cmd)) byCmd.set(cmd, []);
    byCmd.get(cmd).push(m);
  }
  const perCommand = [];
  let totalMs = 0;
  let complete = true;
  for (const [cmd, list] of byCmd) {
    const base = baselineMs.get(cmd);
    if (base === undefined) {
      complete = false;
      perCommand.push({ cmd, count: list.length, baselineMs: null, costMs: 0, names: list.map((m) => m.name) });
      continue;
    }
    // The baseline once, and one run per mutation.
    const costMs = base * (1 + list.length);
    totalMs += costMs;
    perCommand.push({ cmd, count: list.length, baselineMs: base, costMs, names: list.map((m) => m.name) });
  }
  perCommand.sort((a, b) => b.costMs - a.costMs);
  return { totalMs, complete, perCommand };
}

/** The message when the estimate is over the budget. */
export function formatRefusal(est, budgetS) {
  const dearest = est.perCommand[0];
  const nameList = dearest.names.slice(0, 5).map((n) => `     • ${n}`);
  if (dearest.names.length > 5) nameList.push(`     • … and ${dearest.names.length - 5} more`);
  const lines = [
    `the run would take ${est.complete ? '' : 'at least '}${fmtDuration(est.totalMs)}, and the budget is ${fmtDuration(budgetS * 1000)}.`,
    'No mutation has been run.',
    '',
    `The most expensive command: "${dearest.cmd}"`,
    `  baseline ${fmtDuration(dearest.baselineMs)}, run ${dearest.count + 1} times (the baseline + ${dearest.count} ` +
      `mutation${dearest.count === 1 ? '' : 's'}) ≈ ${fmtDuration(dearest.costMs)}.`,
    '  The targets that run it:',
    ...nameList,
    '',
    'Per command, the most expensive first:',
    ...est.perCommand.map((p) =>
      `  ${p.baselineMs === null ? '(not measured)' : fmtDuration(p.costMs).padStart(9)}  ${p.count} targets  ${p.cmd}`),
    '',
    'Do one of these:',
    '  1. Give each target the NARROWEST command that catches it ("command" on the target),',
    '     for example "node server/unit-test.ts" and not "npm test". The "command" at the top',
    '     is only for targets that have none.',
    '  2. Divide the list into runs that fit: give it weights, and run one part at a time',
    '     with --part K/N (see Parts in the README).',
    '  3. Only when the run has to be long and cannot be divided:',
    '     run it with --long.',
  ];
  return lines.join('\n');
}

// --- Dividing a long list -----------------------------------------------------
//
// A long list has weights: `"weights": { command: seconds per run }`. They are written in the
// list, and not measured, so that the parts are known before anything runs.

// A part is planned to be shorter than the budget. The weights were measured on another day with
// another load, and the runner still refuses a part whose baseline shows that it is too slow.
export const PACK_TARGET_S = 20 * 60;

/** null when the list has no weights. Throws when they are not valid. */
export function readWeights(spec) {
  if (spec.weights === undefined) return null;
  const w = spec.weights;
  if (w === null || typeof w !== 'object' || Array.isArray(w)) {
    throw new Error('"weights" must be an object { command: seconds }');
  }
  const map = new Map();
  for (const [cmd, s] of Object.entries(w)) {
    if (typeof s !== 'number' || !Number.isFinite(s) || s <= 0) {
      throw new Error(`the weight of "${cmd}" must be a positive number (seconds per run)`);
    }
    map.set(cmd, s);
  }
  return map;
}

/**
 * Divides the targets into parts that each fit in `packS`. They are grouped by the exact
 * command, as the baselines are. A part costs, for each command, weight × (1 + targets).
 *
 *   - A command whose targets do not fit in one part is cut into pieces, in the order of the
 *     list, with as many targets as fit. Each piece is a part of its own.
 *   - The other commands are kept whole and gathered in the parts that remain, in the order
 *     they come in the list.
 *
 * So a new target last in a command never moves the targets of another command that is cut into
 * pieces, and changes only the last piece of its own. The number of parts can still change.
 *
 * `parts` is null if a command has no weight (`missing`), or if its baseline and one mutation do
 * not fit in a part (`tooHeavy`).
 */
export function partitionTargets(mutations, topCommand, weightsS, packS = PACK_TARGET_S): { parts; missing; tooHeavy; } {
  const groups = new Map();
  mutations.forEach((m, i) => {
    const cmd = m.command || topCommand;
    if (!groups.has(cmd)) groups.set(cmd, []);
    groups.get(cmd).push(i);
  });

  const missing = [];
  const tooHeavy = [];
  for (const cmd of groups.keys()) {
    const w = weightsS.get(cmd);
    if (w === undefined) missing.push(cmd);
    else if (2 * w > packS) tooHeavy.push({ cmd, weightS: w });
  }
  if (missing.length > 0 || tooHeavy.length > 0) return { parts: null, missing, tooHeavy };

  const big = [];
  const rest = [];
  for (const [cmd, indices] of groups) {
    const w = weightsS.get(cmd);
    // tooHeavy above makes this at least 1. The max is a guard: with 0 the loop never ends.
    const perPart = Math.max(1, Math.floor(packS / w) - 1);
    if (indices.length <= perPart) {
      rest.push({ cmd, indices, costS: w * (1 + indices.length) });
      continue;
    }
    for (let i = 0; i < indices.length; i += perPart) {
      const chunk = indices.slice(i, i + perPart);
      big.push({ indices: chunk, estS: w * (1 + chunk.length), commands: [{ cmd, count: chunk.length }] });
    }
  }

  const restParts = [];
  let current = null;
  for (const g of rest) {
    if (current === null || current.estS + g.costS > packS) {
      current = { indices: [], estS: 0, commands: [] };
      restParts.push(current);
    }
    current.indices.push(...g.indices);
    current.estS += g.costS;
    current.commands.push({ cmd: g.cmd, count: g.indices.length });
  }
  for (const p of restParts) p.indices.sort((a, b) => a - b);

  return { parts: [...big, ...restParts], missing, tooHeavy };
}

/** The message when the list cannot be divided. */
export function formatPartitionProblems({ missing, tooHeavy }, packS = PACK_TARGET_S) {
  const lines = [];
  if (missing.length > 0) {
    lines.push('commands without a weight in "weights" (seconds per run):');
    missing.forEach((c) => lines.push(`  • ${c}`));
  }
  if (tooHeavy.length > 0) {
    lines.push(`commands whose two runs (the baseline and one mutation) do not fit in ${fmtDuration(packS * 1000)}:`);
    tooHeavy.forEach((t) => lines.push(`  • ${t.cmd}  (weight ${fmtDuration(t.weightS * 1000)})`));
    lines.push('  Give the targets a narrower command: a part cannot be smaller than that.');
  }
  return lines.join('\n');
}

export function formatParts(parts) {
  const n = parts.length;
  return parts.map((p, i) => {
    const cmds = p.commands.map((c) => (p.commands.length === 1 ? c.cmd : `${c.cmd} (${c.count})`)).join(', ');
    return `  part ${String(i + 1).padStart(String(n).length)}/${n}  ${String(p.indices.length).padStart(3)} targets  ` +
      `≈ ${fmtDuration(p.estS * 1000).padEnd(12)}  ${cmds}`;
  });
}

/** `--part K/N`. N is required: without it, K could be a part of another division. */
export function parsePart(value) {
  const m = typeof value === 'string' ? value.match(/^(\d+)\/(\d+)$/) : null;
  if (!m) {
    throw new Error(`--part must be K/N (for example --part 2/14), got "${value ?? ''}". N is required.`);
  }
  const k = Number(m[1]);
  const n = Number(m[2]);
  if (n < 1 || k < 1 || k > n) throw new Error(`--part ${value}: K must be between 1 and N.`);
  return { k, n };
}

/**
 * A short hash of everything that decides which target is in which part. Printed by every run of
 * a part, to show if parts were run with different versions of the list.
 */
export function listFingerprint(spec) {
  const payload = JSON.stringify({ command: spec.command ?? null, weights: spec.weights ?? null, mutations: spec.mutations });
  return createHash('sha256').update(payload).digest('hex').slice(0, 8);
}
