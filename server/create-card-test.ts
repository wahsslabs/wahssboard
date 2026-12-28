// The core that creates cards (server/create-card.ts), and where it shares rules with the core
// that edits them (patch-core.ts). Run directly against a temporary PLAN.md, through the same
// serialiser as POST /api/cards. Plain node, run by `npm test`.

import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { parsePlan } from './parser.ts';
import { readTeam } from './team.ts';
import { createCardCore as createIn, createHeaderCore } from './create-card.ts';
import { readProjectVersion } from './project-file.ts';
import type { CreateDeps } from './create-card.ts';
import { patchCardCore } from './patch-core.ts';
import { ALLOWED_HTML_TAGS } from './html-sanitize.ts';
import { parseArchiveHeadings, localDateString } from './board-rules.ts';
import { message } from './messages.ts';

// The plan is on the disk here, and is read right before the card is created.
const createCardCore = (opts: any): any => createIn({ was: readProjectVersion(opts.path), ...opts });

let failed = 0, passed = 0;
function eq(got, expected, label) {
  const ok = JSON.stringify(got) === JSON.stringify(expected);
  if (ok) passed++;
  else { failed++; console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`); }
}
function truthy(v, label) {
  if (v) passed++;
  else { failed++; console.log(`FAIL  ${label}  (expected truthy, got ${JSON.stringify(v)})`); }
}

(() => {
  // ── createCardCore on a temporary PLAN.md ──
  const dir = resolve(tmpdir(), `wahss-create-card-test-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  const planPath = resolve(dir, 'PLAN.md');
  const PLAN = [
    '# Test – Plan', '', 'Last updated: 2026-07-03', '', '---', '',
    '## 📋 Backlog', '', '### Existing card', '- **Type:** story', '- **Added:** 2026-07-01', '',
    '## 🚀 Doing', '', '## 👀 Review', '', '## ✅ Done', '',
  ].join('\n') + '\n';
  writeFileSync(planPath, PLAN, 'utf8');

  // Minimal deps: archiving and history do nothing, finishWrite and the column mapping are
  // real. autoArchiveOverflow returns { plan, archived } in the real code, and the fake must
  // have the same shape.
  const deps: CreateDeps = {
    autoArchiveOverflow: () => ({ plan: '', archived: [] }),
    appendEvent: () => {},
    writerFromReq: () => 'me',
    finishWrite: (p) => ({ newStat: { mtimeMs: Date.now() } as any, reparsed: parsePlan(readFileSync(p, 'utf8')) }),
    columnNotFoundMsg: (proj, col) => ({ error: `column '${col}' does not exist` }),
    columnsToJson: (cols) => cols.map(c => ({ id: c.id, cards: c.cards.map(x => ({ id: x.id, title: x.title, isHeader: x.isHeader })) })),
  };

  const parsed = parsePlan(readFileSync(planPath, 'utf8'));
  const result: any = createCardCore({
    team: readTeam(), path: planPath, projectName: 'Test', parsed,
    body: { title: 'New via core', description: 'body-text', type: 'bug' },
    req: {} as any, deps,
  });
  truthy(result.ok, 'core: creating is ok');
  truthy(result.created && result.created.column === 'backlog', 'core: bug → backlog');

  // The existing card is still there, its whole block unchanged.
  const after = readFileSync(planPath, 'utf8');
  truthy(after.includes('### Existing card\n- **Type:** story\n- **Added:** 2026-07-01'),
    'core: the existing card is kept byte for byte');
  truthy(after.includes('### New via core'), 'core: the new card is written');
  truthy(after.includes('- **Type:** bug'), 'core: the new card\'s type is written');

  // ── --section: placed under a heading ──
  // Raw positions shift with every earlier move. With --section the caller gives the intention
  // and the server works out the place.
  {
    // A heading is a `### Title` without fields and description. A `####` line would be parsed
    // as a card and measure the wrong thing.
    const SECT = [
      '# Test – Plan', '', 'Last updated: 2026-08-02', '', '---', '',
      '## 📋 Backlog', '',
      '### Free card', '- **Added:** 2026-08-01', '',
      '### Decided', '',
      '### In decided', '- **Added:** 2026-08-01', '',
      '### 💡 Ideas', '',
      '### In ideas', '- **Added:** 2026-08-01', '',
      '## 🚀 Doing', '', '## 👀 Review', '', '## ✅ Done', '',
    ].join('\n') + '\n';

    // (a) Last in the named section: after "In decided" but before the next heading, "💡
    // Ideas".
    writeFileSync(planPath, SECT, 'utf8');
    const sres = createCardCore({
      team: readTeam(), path: planPath, projectName: 'Test', parsed: parsePlan(readFileSync(planPath, 'utf8')),
      body: { title: 'Section card', section: 'Decided' }, req: {} as any, deps,
    });
    truthy(sres.ok, 'section: creating with --section is ok');
    const sAfter = readFileSync(planPath, 'utf8');
    const iDecided = sAfter.indexOf('### Decided');
    const iExisting = sAfter.indexOf('### In decided');
    const iNew = sAfter.indexOf('### Section card');
    const iIdeas = sAfter.indexOf('### 💡 Ideas');
    truthy(iDecided < iNew && iNew < iIdeas, 'section: the card ends up in the right section');
    // Last, not first: the check above alone would also pass for "first in the section".
    truthy(iExisting < iNew, 'section: the card ends up last in the section, after the existing one');
    truthy(sAfter.includes('### In decided'), 'section: the existing card in the section is kept');

    // (b) The last section: last in the column.
    writeFileSync(planPath, SECT, 'utf8');
    createCardCore({
      team: readTeam(), path: planPath, projectName: 'Test', parsed: parsePlan(readFileSync(planPath, 'utf8')),
      body: { title: 'Last in ideas', section: '💡 Ideas' }, req: {} as any, deps,
    });
    const bAfter = readFileSync(planPath, 'utf8');
    truthy(bAfter.indexOf('### In ideas') < bAfter.indexOf('### Last in ideas'),
      'section: the last section → the card ends up last in the column');

    // (c) A misspelled section gives 400 and never falls back to the column's default, where
    // the caller does not expect the card.
    writeFileSync(planPath, SECT, 'utf8');
    const bad: any = createCardCore({
      team: readTeam(), path: planPath, projectName: 'Test', parsed: parsePlan(readFileSync(planPath, 'utf8')),
      body: { title: 'Wrong section', section: 'No such' }, req: {} as any, deps,
    });
    eq(bad.ok, false, 'section: an unknown heading is rejected');
    eq(bad.status, 400, 'section: an unknown heading gives 400');
    truthy(/Decided/.test(bad.error) && /Ideas/.test(bad.error),
      'section: the error lists the column\'s actual headings');
    truthy(!readFileSync(planPath, 'utf8').includes('### Wrong section'),
      'section: no card was written for an unknown heading');

    // (d) --section with --position: one question, two answers.
    const both: any = createCardCore({
      team: readTeam(), path: planPath, projectName: 'Test', parsed: parsePlan(readFileSync(planPath, 'utf8')),
      body: { title: 'Both', section: 'Decided', position: 1 }, req: {} as any, deps,
    });
    eq(both.ok, false, 'section: --section with --position is rejected');
    eq(both.status, 400, 'section: --section with --position gives 400');

    // (e) A section of only spaces fails too. Only reachable through the API, the CLI stops it
    // earlier.
    const blank: any = createCardCore({
      team: readTeam(), path: planPath, projectName: 'Test', parsed: parsePlan(readFileSync(planPath, 'utf8')),
      body: { title: 'Blank section', section: '   ' }, req: {} as any, deps,
    });
    eq(blank.ok, false, 'section: a section of only spaces is rejected (no silent fallback)');
    eq(blank.status, 400, 'section: a section of only spaces gives 400');
    // `notFound` has to be asserted: without the guard the call still gives 400, as an unknown
    // section.
    truthy(!('notFound' in blank),
      'section: spaces give the specific error, not "unknown section"');
  }

  // ── Disallowed HTML is rejected ──
  // Stripping it would run text together without a warning.
  {
    const HTML_PLAN = [
      '# Test – Plan', '', 'Last updated: 2026-08-05', '', '---', '',
      '## 📋 Backlog', '', '## 🚀 Doing', '', '## 👀 Review', '', '## ✅ Done', '',
    ].join('\n') + '\n';

    // (a) <table> in the description: 400, nothing written.
    writeFileSync(planPath, HTML_PLAN, 'utf8');
    const rej: any = createCardCore({
      team: readTeam(), path: planPath, projectName: 'Test', parsed: parsePlan(readFileSync(planPath, 'utf8')),
      body: { title: 'Table card', description: '<table><tr><td>Espresso</td><td>1 234</td></tr></table>' },
      req: {} as any, deps,
    });
    eq(rej.ok, false, 'html-reject: <table> in the description is rejected');
    eq(rej.status, 400, 'html-reject: status 400');
    truthy(/<table>/.test(rej.error), 'html-reject: the error names the tag');
    truthy(!readFileSync(planPath, 'utf8').includes('Table card'),
      'html-reject: no card was written when rejected');

    // (b) In backticks it passes and is kept escaped on disk.
    writeFileSync(planPath, HTML_PLAN, 'utf8');
    const span = createCardCore({
      team: readTeam(), path: planPath, projectName: 'Test', parsed: parsePlan(readFileSync(planPath, 'utf8')),
      body: { title: 'Span card', description: 'doc-syntax `<table>` in backticks' },
      req: {} as any, deps,
    });
    truthy(span.ok, 'html-span: a tag in backticks is not rejected');
    truthy(readFileSync(planPath, 'utf8').includes('`&lt;table>`'),
      'html-span: the tag is kept escaped on disk');

    // (c) A tag in the title gives 400.
    writeFileSync(planPath, HTML_PLAN, 'utf8');
    const trej: any = createCardCore({
      team: readTeam(), path: planPath, projectName: 'Test', parsed: parsePlan(readFileSync(planPath, 'utf8')),
      body: { title: 'Fix <table> the bug' }, req: {} as any, deps,
    });
    eq(trej.ok, false, 'title-reject: a tag in the title is rejected');
    eq(trej.status, 400, 'title-reject: status 400');
    truthy(/<table>/.test(trej.error), 'title-reject: the error names the tag');
    truthy(!readFileSync(planPath, 'utf8').includes('Fix'),
      'title-reject: no card was written');

    // In backticks it is documentation and passes.
    writeFileSync(planPath, HTML_PLAN, 'utf8');
    const tdoc = createCardCore({
      team: readTeam(), path: planPath, projectName: 'Test', parsed: parsePlan(readFileSync(planPath, 'utf8')),
      body: { title: 'strips `<table>` silently' }, req: {} as any, deps,
    });
    truthy(tdoc.ok, 'title-doc: a tag in backticks in the title passes');
  }


  // Auto-archiving must not be silent: the core passes the list on, so the CLI can report it.
  {
    writeFileSync(planPath, PLAN, 'utf8');
    const trimmed = [{ id: 'old-card', title: 'Old card' }];
    const archDeps = { ...deps, autoArchiveOverflow: () => ({ plan: '', archived: trimmed }) };
    const ares: any = createCardCore({
      team: readTeam(), path: planPath, projectName: 'Test', parsed: parsePlan(readFileSync(planPath, 'utf8')),
      body: { title: 'Triggers trim' }, req: {} as any, deps: archDeps,
    });
    eq(ares.archived, trimmed, 'archived: the core passes the list of archived cards on to the response');
  }

  // ── A field that is set but invalid is rejected by both cores ──
  // An optional field that is not a string gives 400 and is never silently dropped. The cores
  // are written differently, since only editing can clear a field, so the same table runs
  // against both and keeps them together.
  //
  // The list of fields follows `WRITE_FIELDS['cards.create']`: `title` has its own check,
  // `mtime` belongs to the HTTP layer (e2e-write-test.ts), `priority` is the older name of
  // `value`, and `position` has its own table below.
  {
    const TYPE_PLAN = [
      '# Test – Plan', '', '---', '',
      '## 📋 Backlog', '', '### Type test base', '- **Type:** story', '- **Added:** 2026-09-23', '- **Id:** 2026-09-23:type-test-base', '',
      '## 🚀 Doing', '', '## 👀 Review', '', '## ✅ Done', '',
    ].join('\n') + '\n';
    const typeFile = resolve(dir, 'TYPE TEST.md');
    // Creating. A new fixture per call, so that a wrong 200 does not affect the next row.
    const post = (body): any => {
      writeFileSync(typeFile, TYPE_PLAN, 'utf8');
      return createCardCore({
        team: readTeam(), path: typeFile, projectName: 'Test', parsed: parsePlan(readFileSync(typeFile, 'utf8')),
        body: { ...body }, req: {} as any, deps,
      });
    };
    // Editing the base card, also with a new fixture per call.
    const patch = (body): any => {
      const parsed = parsePlan(TYPE_PLAN);
      const foundCard = parsed.columns.flatMap(col => col.cards).find(k => k.title === 'Type test base');
      return patchCardCore({
        team: readTeam(), parsed, cardId: foundCard.id, foundCard, body: { ...body }, projectName: 'Test',
        deps: { columnNotFoundMsg: () => ({ error: 'x' }), sectionNotFoundMsg: () => 'x' },
      });
    };

    const invalid = [
      ['number', 20260830],
      ['boolean', true],
      ['object', { a: 1 }],
      ['array', ['x']],
    ];
    // `description` matters most when editing: a number that fell through would delete the
    // body with a 200.
    const field = ['planned', 'type', 'size', 'value', 'assigned', 'description', 'column', 'section'];

    for (const f of field) {
      for (const [name, value] of invalid) {
        const p = post({ column: 'backlog', title: `Type test ${f} ${name}`, [f]: value });
        eq(p.status, 400, `type: POST ${f}=${name} gives 400 (not silently dropped)`);
        const q = patch({ [f]: value });
        eq(q.status, 400, `type: PATCH ${f}=${name} gives 400 (the same invariant)`);

        // The two give the same text, not only the same status. Compared with each other, so
        // any change on one side shows. Only for the fields where both use the shared message:
        // for the others PATCH checks the value itself and gives a more informative error.
        if (['column', 'section', 'description'].includes(f)) {
          eq(p.error, q.error, `type: ${f}=${name} gives the identical error on POST and PATCH`);
        }
        truthy(/or null/.test(p.error),
          `type: ${f}=${name} mentions that null is accepted`);
        // The prefix must not depend on the field.
        truthy(!/^invalid /.test(p.error),
          `type: ${f}=${name} has the same prefix for every field`);
      }
    }

    // CONTROL: null really is accepted, as the message says.
    for (const f of ['description', 'type', 'size', 'value', 'assigned', 'planned']) {
      eq(patch({ [f]: null }).ok, true, `type: CONTROL PATCH ${f}=null is accepted (the message tells the truth)`);
    }

    // `position` must be a whole number, 0 or above. `position: "3"`, a common JSON mistake,
    // would otherwise give 200 and put the card in the default place.
    for (const [name, value] of [['string', '3'], ['negative', -1], ['decimal', 1.5], ['boolean', true]]) {
      eq(post({ column: 'backlog', title: `Position test ${name}`, position: value }).status, 400,
        `type: POST position=${name} gives 400`);
      eq(patch({ column: 'backlog', position: value }).status, 400,
        `type: PATCH position=${name} gives 400 (the same check as in apply.ts)`);
    }
    // CONTROL: a valid position still works.
    eq(post({ column: 'backlog', title: 'Position test valid', position: 0 }).ok, true,
      'type: CONTROL position=0 (a valid whole number) goes through');

    // CONTROLS, or the block could pass because everything gives 400. null matters most:
    // `typeof null` is 'object', so without its own clause a documented call would start to
    // fail. It means "no value".
    eq(post({
      column: 'backlog', title: 'Type test null-values',
      planned: null, type: null, size: null, value: null, assigned: null, description: null,
    }).ok, true, 'type: CONTROL null for every optional field gives 200 (it means "no value")');

    // When editing, null clears and must keep doing so.
    eq(patch({ description: null }).ok, true, 'type: CONTROL PATCH description=null still clears (200)');

    eq(post({ title: 'Type test without optional fields' }).ok, true,
      'type: CONTROL fields left out create a card as before');
    eq(post({ column: 'backlog', title: 'Type test empty strings', planned: '', type: '', size: '' }).ok, true,
      'type: CONTROL an empty string is OK when creating (nothing to clear)');
    eq(post({ column: 'backlog', title: 'Type test valid values', planned: '2030-01-01', type: 'bug', size: 'M' }).ok, true,
      'type: CONTROL valid strings still go through');
  }

  // ── Which tags survive a write? ──
  // `GET /api/projects` announces ALLOWED_HTML_TAGS so that clients need not guess. This shows
  // that exactly those survive the write path; e2e-write-test.ts shows that the response is
  // that list.
  //
  // Tested by behaviour, since comparing the list with itself would prove nothing: a generous
  // set of candidates is tried, and the ones that survive must equal the list. "Every listed
  // tag works" is not enough, a list that has lost some would pass. Text surrounds the tag
  // because a leading or trailing `<br>` is trimmed on purpose.
  {
    const PROBE_PLAN = [
      '# Test – Plan', '', '---', '',
      '## 📋 Backlog', '', '### Tagprobe', '- **Type:** story', '- **Added:** 2026-09-23', '- **Id:** 2026-09-23:tagprobe', '',
      '## 🚀 Doing', '', '## 👀 Review', '', '## ✅ Done', '',
    ].join('\n') + '\n';
    const CANDIDATES = [
      'br', 'strong', 'em', 'ul', 'ol', 'li', 's', 'u', 'code', 'hr',
      'b', 'i', 'div', 'span', 'p', 'a', 'h1', 'table', 'small', 'mark',
      'del', 'ins', 'sub', 'sup', 'kbd', 'pre', 'blockquote',
    ];
    const VOID = new Set(['br', 'hr']);

    const survives = [];
    for (const t of CANDIDATES) {
      const body = 'start' + (VOID.has(t) ? `<${t}>` : `<${t}>x</${t}>`) + 'end';
      const parsed = parsePlan(PROBE_PLAN);
      const foundCard = parsed.columns.flatMap(col => col.cards).find(k => k.title === 'Tagprobe');
      const r = patchCardCore({
        team: readTeam(), parsed, cardId: foundCard.id, foundCard, body: { description: body }, projectName: 'Test',
        deps: { columnNotFoundMsg: () => ({ error: 'x' }), sectionNotFoundMsg: () => 'x' },
      });
      // A rejected call counts as "not allowed".
      if (!r.ok) continue;
      const after = r.out.slice(r.out.indexOf('### Tagprobe'));
      const block = after.slice(0, after.indexOf('\n## ') === -1 ? undefined : after.indexOf('\n## '));
      if (block.includes(`<${t}`)) survives.push(t);
    }

    const sorted = a => [...a].sort().join(',');
    eq(sorted(survives), sorted(ALLOWED_HTML_TAGS),
      'tag probe: ALLOWED_HTML_TAGS is exactly the tags that survive a write');

    // The probe must tell accepted from rejected, or the equality above would hold with
    // nothing surviving and an empty list.
    truthy(survives.length > 0 && survives.length < CANDIDATES.length,
      'tag probe: CONTROL the probe tells accepted tags from rejected ones');

    // If this fails after you have allowed a new tag, add it to CANDIDATES: a tag that is
    // never tried cannot survive.
  }

  rmSync(dir, { recursive: true, force: true });

  // ── Headings: createHeaderCore ──
  // Shared by POST /api/headers and the batch's header operation. A new fixture per call.
  {
    const HEADING_PLAN = ['# R – Plan', '', '## Backlog', '',
      '### One', '- **Id:** k1', '- **Type:** task', '',
      '### Two', '- **Id:** k2', '- **Type:** task', '',
      '## Doing', '', '## Done', ''].join('\n') + '\n';
    const colMsg = (project, column) => message('column-unknown', { column, project, columns: 'backlog' });
    const hdr = body => createHeaderCore({ parsed: parsePlan(HEADING_PLAN), projectName: 'R', body, columnNotFoundMsg: colMsg });
    const titles = (out, col = 'backlog') => parsePlan(out).columns.find(c => c.id === col).cards.map(k => (k.isHeader ? `#${k.title}` : k.title));

    const last: any = hdr({ column: 'backlog', title: 'New' });
    eq([last.ok, titles(last.out)], [true, ['One', 'Two', '#New']], 'header core: without a position, last in the column');
    truthy(last.ok && last.out.includes(`### New\n- **Id:** ${last.headerId}\n`), 'header core: the Id line is written, and the id returned');
    eq(titles((hdr({ column: 'backlog', title: 'New', position: 1 }) as any).out), ['One', '#New', 'Two'], 'header core: position is a 0-based index');
    eq(titles((hdr({ column: 'backlog', title: 'New', position: 99 }) as any).out), ['One', 'Two', '#New'], 'header core: an index that is too large becomes last');
    const emoji: any = hdr({ column: 'backlog', title: '✅ Finished section' });
    eq(emoji.ok && emoji.title, 'Finished section', 'header core: a status emoji is stripped from the title');

    const error: [Record<string, unknown>, RegExp, string][] = [
      [{ title: 'New' }, /column/, 'no column'],
      [{ column: 'backlog', title: '' }, /^the title/, 'an empty title'],
      [{ column: 'backlog', title: 42 }, /^the title/, 'a title that is not a string'],
      [{ column: 'backlog', title: 'With <b>tag</b>' }, /<b>/, 'a tag in the title'],
      [{ column: 'backlog', title: '--- Section' }, /---/, 'the prefix ---'],
      [{ column: 'backlog', title: 'New', position: '3' }, /position/, 'a string as position'],
    ];
    for (const [body, re, label] of error) {
      const r: any = hdr(body);
      truthy(!r.ok && r.status === 400 && re.test(r.error), `header core: 400 for ${label} (${r.error})`);
    }
    const missing: any = hdr({ column: 'waiting', title: 'New' });
    eq([missing.ok, missing.status, missing.notFound, missing.code], [false, 400, true, 'column-unknown'],
      'header core: an unknown column gives notFound (the file may be an older version during a pause)');
  }

  // ── A description is never read back as structure ──
  // The body is written on one line right below the title. If it starts with something the
  // parser reads as structure (`### `, `## `, `- **Key:**`, `---`), it would split the card,
  // become a column, set a field or disappear, and in PLAN-ARCHIVE.md become a month. So the first
  // character is written as an entity and read back as it was. Tested through the cores that
  // every way of writing shares, and read by the parser.
  {
    const J = JSON.stringify;
    // A folder of its own: the file's shared one is gone by now.
    const sdir = resolve(tmpdir(), `wahss-create-card-structure-${Date.now()}`);
    mkdirSync(sdir, { recursive: true });
    const splan = resolve(sdir, 'PLAN.md');
    const STRUCTURE = [
      '# P', '', '## Backlog', '',
      '### Before', 'Text before', '- **Type:** bug', '- **Added:** 2026-01-01', '- **Id:** before-1', '',
      '### Empty', '- **Added:** 2026-01-01', '- **Id:** empty-1', '',
      '### After', 'Text after', '- an item', '- **Added:** 2026-01-01', '- **Id:** after-1', '',
      '## Doing', '', '## Done', '',
    ].join('\n');
    const pdeps = { columnNotFoundMsg: () => ({ error: 'x' }), sectionNotFoundMsg: () => 'x' };
    const snapshotOf = (text: string) => parsePlan(text).columns.map(c => ({
      column: c.id,
      cards: c.cards.map(k => ({ id: k.id, title: k.title, body: k.description, markdown: k.markdown, fields: k.metadata, heading: k.isHeader })),
    }));
    // A throw becomes a value, so an unreadable file fails one assertion instead of stopping
    // the test file.
    const read = (text: string): any => { try { return snapshotOf(text); } catch (e) { return `THROWN: ${e.message}`; } };
    const lineBelow = (text: string, title: string) => { const r = text.split('\n'); return r[r.indexOf(`### ${title}`) + 1]; };
    const rawCard = (text: string, title: string) => {
      try { return parsePlan(text).columns.flatMap(c => c.cards).find(k => k.title === title)?.raw ?? ''; } catch (e) { return `THROWN: ${e.message}`; }
    };
    const before = snapshotOf(STRUCTURE);
    // Everything but one card's body, for "nothing else changed".
    const withoutBody = (b: any, title: string) => (Array.isArray(b)
      ? b.map((c: any) => ({ ...c, cards: c.cards.map((k: any) => (k.title === title ? { ...k, body: null, markdown: null } : k)) }))
      : b);
    const withBody = (title: string, body: string) => {
      const b = structuredClone(before);
      b[0].cards.find(k => k.title === title)!.body = body;
      return b;
    };

    // The new card goes between two existing ones, so that a split card or a new column shows
    // on the cards after it.
    const create = (body: string, deferWrite = true): any => {
      try {
        return createCardCore({
          team: readTeam(), path: splan, projectName: 'Test', parsed: parsePlan(STRUCTURE),
          body: { title: 'New', description: body, column: 'backlog', position: 1 }, req: {} as any, deps, deferWrite: deferWrite as any,
        });
      } catch (e) { return { ok: false, error: `THROWN: ${e.message}` }; }
    };
    const edit = (title: string, body: Record<string, unknown>, text = STRUCTURE): any => {
      try {
        const parsed = parsePlan(text);
        const foundCard = parsed.columns.flatMap(c => c.cards).find(k => k.title === title)!;
        return patchCardCore({ team: readTeam(), parsed, cardId: foundCard.id, foundCard, body, projectName: 'Test', deps: pdeps });
      } catch (e) { return { ok: false, error: `THROWN: ${e.message}` }; }
    };
    // Exactly one card is added, nothing else changes, and the new card is read with the
    // expected body, on one line and so without `markdown`.
    const tryCreate = (body: string, expectedBody: string, expectedMarkdown: string | null, lineOnDisk: string, label: string) => {
      const r = create(body);
      const after = r.ok ? read(r.out) : r.error;
      const newCard = Array.isArray(after) ? after[0].cards[1] : null;
      const withoutNew = Array.isArray(after)
        ? after.map((c: any, i: number) => (i === 0 ? { ...c, cards: c.cards.filter((_: any, j: number) => j !== 1) } : c))
        : after;
      eq(withoutNew, before, `${label} create ${J(body)}: exactly one card was added, other cards and columns are untouched`);
      eq(newCard && [newCard.title, newCard.body, newCard.markdown, Object.keys(newCard.fields), newCard.heading, newCard.id === r.created?.id],
        ['New', expectedBody, expectedMarkdown, ['Added', 'Id'], false, true],
        `${label} create ${J(body)}: the card is read as it was written, and the response points to that card`);
      eq(r.ok && lineBelow(r.out, 'New'), lineOnDisk, `${label} create ${J(body)}: the line on disk`);
      // The archive's reader takes every `## x` as a month and every `###` as a card.
      eq(r.ok && parseArchiveHeadings(rawCard(r.out, 'New')), [{ type: 'card', text: 'New' }],
        `${label} create ${J(body)}: in PLAN-ARCHIVE.md the card is a single heading`);
    };

    // [what is sent, what the board and show display, the line on disk]
    const structureLines: [string, string, string][] = [
      ['### Something', '### Something', '&#35;## Something'],
      ['#### Something', '#### Something', '&#35;### Something'],
      ['## Doing', '## Doing', '&#35;# Doing'],          // an existing column: the file would be unreadable
      ['## Review', '## Review', '&#35;# Review'],        // a column that does not exist: a new one would appear
      ['## Background', '## Background', '&#35;# Background'],  // no column, but a month in the archive
      // Field names in both languages: the parser would translate the Swedish line into a Type
      // field.
      ['- **Type:** tray', '- **Type:** tray', '&#45; **Type:** tray'],
      ['- **Typ:** tray', '- **Typ:** tray', '&#45; **Typ:** tray'],
      ['- **Klar:** everything but the tests', '- **Klar:** everything but the tests', '&#45; **Klar:** everything but the tests'],
      ['- **Delivered:** finished', '- **Delivered:** finished', '&#45; **Delivered:** finished'],
      ['- **Id:** stolen', '- **Id:** stolen', '&#45; **Id:** stolen'],
      ['---', '---', '&#45;--'],
      // The sanitiser trims indentation, a leading <br> and block tags. The line really
      // written starts at the character after them.
      ['   ### indented', '### indented', '&#35;## indented'],
      ['<br>## Doing', '## Doing', '&#35;# Doing'],
      ['<div>### in div</div>', '### in div', '&#35;## in div'],
      ['### Something\nthe second line', '### Something<br>the second line', '&#35;## Something<br>the second line'],
    ];
    for (const [body, expected, line] of structureLines) {
      tryCreate(body, expected, null, line, 'structure:');

      // Editing: the whole body, first in an existing body, and last in an empty one.
      const d = edit('Before', { description: body });
      eq(d.ok ? read(d.out) : d.error, withBody('Before', expected), `structure: body ${J(body)}, only the card's body changed (Type stays)`);
      eq(d.ok && lineBelow(d.out, 'Before'), line, `structure: body ${J(body)}, the line on disk`);
      // "After" has text and a bullet list, so its body is Markdown and the addition becomes a
      // paragraph of its own before it. Its lines stay character for character.
      const p = edit('After', { prependBody: body });
      eq(p.ok ? rawCard(p.out, 'After') : p.error, `### After\n${line}\n\nText after\n- an item\n- **Added:** 2026-01-01\n- **Id:** after-1\n`,
        `structure: prependBody ${J(body)}, the text is a paragraph of its own before the body, and text, bullets and fields are untouched`);
      eq(p.ok ? withoutBody(read(p.out), 'After') : p.error, withoutBody(before, 'After'),
        `structure: prependBody ${J(body)}, other cards and columns are untouched`);
      const a = edit('Empty', { appendBody: body });
      eq(a.ok ? read(a.out) : a.error, withBody('Empty', expected), `structure: appendBody ${J(body)} on a card without a body`);

      // Never encoded twice: save what is displayed again, change the title, and send the form
      // on disk as input. The line stays the same.
      const bodyBefore = (text: string) => { const l = read(text); return Array.isArray(l) ? l[0].cards[0].body : l; };
      const shown = d.ok ? bodyBefore(d.out) : '';
      const again = edit('Before', { description: shown }, d.ok ? d.out : STRUCTURE);
      eq(again.ok && again.out, d.out, `structure: ${J(body)}, saving what is displayed once more does not change the file`);
      const title = edit('Before', { title: 'Before 2' }, d.ok ? d.out : STRUCTURE);
      eq(title.ok && [lineBelow(title.out, 'Before 2'), bodyBefore(title.out)], [line, expected],
        `structure: ${J(body)}, a change of title afterwards does not touch the body's line`);
      const raw = edit('Before', { description: line });
      eq(raw.ok && [lineBelow(raw.out, 'Before'), bodyBefore(raw.out)], [line, expected],
        `structure: ${J(body)}, the form on disk ${J(line)} as input is not encoded again`);
    }

    // CONTROL: what is not structure is written as before, character for character.
    const untouched = [
      'Ordinary text', '# H1', '##Doing', '###Without blank', '##### Fem', '* **Type:** bug', '* **Typ:** bug', '`### code`',
      '<strong>### fet</strong>', 'x --> y', '> quote', '-dashes', '-- two dashes', '#hashtag',
      'Text<br>### not first', '&amp;#35;## written as text',
    ];
    for (const body of untouched) tryCreate(body, body, null, body, 'CONTROL untouched:');
    // A line that starts with a bullet is not encoded and is the card's body.
    tryCreate('- item one', '- item one', null, '- item one', 'CONTROL bullet list:');
    {
      const t = edit('After', { title: 'After 2' });
      eq(t.ok && rawCard(t.out, 'After 2'), '### After 2\nText after\n- an item\n- **Added:** 2026-01-01\n- **Id:** after-1\n',
        'CONTROL bullet list: a change of title writes the card\'s bullets and fields character for character as before');
    }

    // Written to disk, not only returned: `## Doing` as a body must not make the file
    // unreadable.
    {
      writeFileSync(splan, STRUCTURE, 'utf8');
      const r = create('## Doing', false);
      const onDisk = read(readFileSync(splan, 'utf8'));
      eq([r.ok, Array.isArray(onDisk) && onDisk.map((c: any) => c.column), Array.isArray(onDisk) && onDisk[0].cards[1]?.body],
        [true, ['backlog', 'doing', 'done'], '## Doing'],
        `structure: creating on disk with the body "## Doing", the file is readable, the columns the same and the body still there (${J(onDisk).slice(0, 120)})`);
    }

    // Handwritten cards. An entity that hides no structure is left as it is, also at the next
    // rewrite; a number outside Unicode must not stop the whole file from being read; and an
    // indented structure line, which the parser reads as text, must not become structure when
    // the card is rewritten without the indentation.
    {
      const HAND = [
        '# P', '', '## Backlog', '',
        '### Hand', '&#35; not heading', '- **Added:** 2026-01-01', '- **Id:** hand-1', '',
        '### Big', '&#9999999;## too large a number', '- **Added:** 2026-01-01', '- **Id:** big-1', '',
        '### Indented', '   ### inside the card', '- **Added:** 2026-01-01', '- **Id:** ind-1', '',
        '### Last', 'Text last', '- **Added:** 2026-01-01', '- **Id:** last-1', '',
        '## Doing', '', '## Done', '',
      ].join('\n');
      const h = read(HAND);
      eq(Array.isArray(h) && h[0].cards.map((k: any) => [k.title, k.body]),
        [['Hand', '&#35; not heading'], ['Big', '&#9999999;## too large a number'], ['Indented', '### inside the card'], ['Last', 'Text last']],
        `handwritten: the bodies are read, an entity that hides no structure is not decoded (${J(h).slice(0, 100)})`);
      const t1 = edit('Hand', { title: 'Hand 2' }, HAND);
      eq(t1.ok && lineBelow(t1.out, 'Hand 2'), '&#35; not heading', 'handwritten: a change of title does not rewrite an entity that hides no structure');
      const t2 = edit('Indented', { title: 'Indented 2' }, HAND);
      const afterT2 = t2.ok ? read(t2.out) : t2.error;
      eq(Array.isArray(afterT2) && afterT2[0].cards.map((k: any) => [k.id, k.title, k.body]),
        [['hand-1', 'Hand', '&#35; not heading'], ['big-1', 'Big', '&#9999999;## too large a number'], ['ind-1', 'Indented 2', '### inside the card'], ['last-1', 'Last', 'Text last']],
        `handwritten: a change of title on a card whose body is an indented "###" line does not split the card (${J(afterT2).slice(0, 160)})`);
    }

    // ── The text is read again before it is written ──
    // If the result cannot be read, or another card is in the new card's place, nothing may
    // reach the disk. A body can no longer cause that, so the model is poisoned here: then
    // this check is the only protection.
    {
      const poisoned = (raw: string) => {
        const parsed = parsePlan(STRUCTURE);
        parsed.columns[0].cards[0] = { ...parsed.columns[0].cards[0], raw: raw };
        return parsed;
      };
      const run = (parsed: ReturnType<typeof parsePlan>, deferWrite: boolean): any => {
        writeFileSync(splan, STRUCTURE, 'utf8');
        try {
          return createCardCore({
            team: readTeam(), path: splan, projectName: 'Test', parsed,
            body: { title: 'New', column: 'backlog', position: 1 }, req: {} as any, deps, deferWrite: deferWrite as any,
          });
        } catch (e) { return { ok: false, error: `THROWN: ${e.message}` }; }
      };
      const poisons: [string, string][] = [
        ['a second heading for the column Doing (the text cannot be read)', '### Before\n## Doing\n'],
        ['an extra card before the new one (another card is in its place)', '### Sneak\n\n### Before\nText before\n- **Id:** before-1\n'],
      ];
      for (const [name, raw] of poisons) {
        for (const deferWrite of [false, true]) {
          const r = run(poisoned(raw), deferWrite);
          eq([r.ok, r.status, readFileSync(splan, 'utf8') === STRUCTURE], [false, 500, true],
            `read before writing (${deferWrite ? 'apply' : 'to disk'}): ${name}, 500 and the file untouched (${String(r.error).slice(0, 90)})`);
        }
      }
      // CONTROL: the same call with a healthy model writes, and the response carries the
      // card's stored id.
      const healthy = run(parsePlan(STRUCTURE), false);
      const written = readFileSync(splan, 'utf8');
      eq([healthy.ok, written !== STRUCTURE, healthy.ok && lineBelow(written, 'New').startsWith('- **Added:**'), healthy.ok && written.includes(`- **Id:** ${healthy.created?.id}\n`)],
        [true, true, true, true], 'read before writing: CONTROL a healthy model is written, and the response\'s id is the card\'s Id line');
    }
    rmSync(sdir, { recursive: true, force: true });
  }

  // ── The fields in both languages ──
  // Every way of writing takes Swedish and English values and stores English, and a file with
  // Swedish field lines is written in English by every write, also one that only touches
  // another card. The expected values are literal lines.
  {
    const J = JSON.stringify;
    const today = localDateString();
    const pdeps = { columnNotFoundMsg: () => ({ error: 'x' }), sectionNotFoundMsg: () => 'x' };
    const SWEDISH_FILE = [
      '# P', '', '## Backlog', '',
      '### Old', 'Text.', '- **Värde:** hög', '- **Typ:** bug', '- **Tilldelad:** människa', '- **Tillagd:** 2026-01-01', '- **Id:** g-1', '',
      '### Legacy', 'Text.', '- **Prioritet:** medel', '- **Tillagd:** 2026-01-01', '- **Id:** a-1', '',
      '## Doing', '',
      '### Ongoing', 'Text.', '- **Tillagd:** 2026-01-01', '- **Startad:** 2026-01-02', '- **Id:** p-1', '',
      '## Done', '',
      '### Finished', 'Text.', '- **Tillagd:** 2026-01-01', '- **Klar:** 2026-01-03', '- **Id:** k-1', '',
    ].join('\n');
    const ENGLISH_FILE = [
      '# P', '', '## Backlog', '',
      '### Old', 'Text.', '- **Value:** high', '- **Type:** bug', '- **Assigned:** human', '- **Added:** 2026-01-01', '- **Id:** g-1', '',
      '### Legacy', 'Text.', '- **Prioritet:** medel', '- **Added:** 2026-01-01', '- **Id:** a-1', '',
      '## Doing', '',
      '### Ongoing', 'Text.', '- **Added:** 2026-01-01', '- **Started:** 2026-01-02', '- **Id:** p-1', '',
      '## Done', '',
      '### Finished', 'Text.', '- **Added:** 2026-01-01', '- **Completed:** 2026-01-03', '- **Id:** k-1', '',
    ].join('\n');
    const EMPTY = ['# P', '', '## Backlog', '', '## Doing', '', '## Done', ''].join('\n');

    const create = (text: string, body: Record<string, unknown>): any => createCardCore({
      team: readTeam(), path: '/no/such', projectName: 'Test', parsed: parsePlan(text),
      body: { title: 'New', description: 'Body.', ...body }, req: {} as any, deps, deferWrite: true,
    });
    const edit = (text: string, title: string, body: Record<string, unknown>): any => {
      const parsed = parsePlan(text);
      const foundCard = parsed.columns.flatMap(c => c.cards).find(k => k.title === title)!;
      return patchCardCore({ team: readTeam([{ id: 'kim', kind: 'person', name: 'Kim' }]), parsed, cardId: foundCard.id, foundCard, body, projectName: 'Test', deps: pdeps });
    };
    const block = (text: string, title: string) => {
      const lines = text.split('\n');
      const start = lines.indexOf(`### ${title}`);
      let end = start + 1;
      while (end < lines.length && lines[end] !== '') end++;
      return lines.slice(start, end);
    };
    const withoutId = (lines: string[]) => lines.filter(r => !r.startsWith('- **Id:**'));
    // The file without the new card's block: the English file, whichever one the card was
    // created in.
    const withoutBlock = (text: string, title: string) => {
      const lines = text.split('\n');
      const start = lines.indexOf(`### ${title}`);
      let end = start + 1;
      while (end < lines.length && lines[end] !== '') end++;
      return [...lines.slice(0, start), ...lines.slice(end + 1)].join('\n');
    };

    // Creating: Swedish values in, English lines out, in a Swedish, an English and an empty
    // file.
    const allFields = { value: 'hög', size: 'm', type: 'bug', assigned: 'människa', planned: '2027-01-01', column: 'doing', position: 0 };
    const expectedCard = ['### New', 'Body.', '- **Value:** high', '- **Size:** M', '- **Type:** bug', '- **Assigned:** human',
      `- **Added:** ${today}`, '- **Planned:** 2027-01-01', `- **Started:** ${today}`];
    for (const [name, file, expectedRest] of [['swedish', SWEDISH_FILE, ENGLISH_FILE], ['english', ENGLISH_FILE, ENGLISH_FILE], ['empty', EMPTY, EMPTY]]) {
      const r = create(file, allFields);
      eq(r.ok && withoutId(block(r.out, 'New')), expectedCard, `fields: a new card in a ${name} file is written with English names and values`);
      eq(r.ok && withoutBlock(r.out, 'New'), expectedRest, `fields: a new card in a ${name} file, the rest of the file is the English form and nothing else changed`);
    }
    const iDone = create(SWEDISH_FILE, { column: 'done' });
    eq(iDone.ok && withoutId(block(iDone.out, 'New')), ['### New', 'Body.', `- **Added:** ${today}`, `- **Completed:** ${today}`],
      'fields: a new card in Done gets Completed');

    // Input in both languages, in any case. What is stored is always the English word.
    for (const [in_, out] of [['hög', 'high'], ['medel', 'medium'], ['låg', 'low'], ['Hög', 'high'], ['LÅG', 'low'], ['high', 'high'], ['Medium', 'medium'], ['low', 'low']]) {
      const s = create(EMPTY, { value: in_ });
      eq(s.ok && block(s.out, 'New')[2], `- **Value:** ${out}`, `fields: creating with value ${J(in_)} stores ${out}`);
      const p = edit(SWEDISH_FILE, 'Ongoing', { value: in_ });
      eq(p.ok && block(p.out, 'Ongoing').filter(r => /Value|Värde/.test(r)), [`- **Value:** ${out}`], `fields: editing with value ${J(in_)} stores ${out}`);
      const pp = edit(SWEDISH_FILE, 'Ongoing', { priority: in_ });
      eq(pp.ok && block(pp.out, 'Ongoing').filter(r => /Value|Värde/.test(r)), [`- **Value:** ${out}`], `fields: editing with priority ${J(in_)} stores ${out}`);
    }
    for (const [in_, out] of [['människa', 'human'], ['Människa', 'human'], ['human', 'human'], ['HUMAN', 'human'], ['Code', 'code']]) {
      const s = create(EMPTY, { assigned: in_ });
      eq(s.ok && block(s.out, 'New')[2], `- **Assigned:** ${out}`, `fields: creating with assigned ${J(in_)} stores ${out}`);
      const p = edit(SWEDISH_FILE, 'Ongoing', { assigned: in_ });
      eq(p.ok && block(p.out, 'Ongoing').filter(r => /Assigned|Tilldelad/.test(r)), [`- **Assigned:** ${out}`], `fields: editing with assigned ${J(in_)} stores ${out}`);
    }
    for (const [in_, out] of [['story', 'story'], ['Task', 'task'], ['BUG', 'bug'], ['discuss', 'discuss'], ['Discuss', 'discuss'], ['design', 'design'], ['DESIGN', 'design']]) {
      const s = create(EMPTY, { type: in_ });
      eq(s.ok && block(s.out, 'New')[2], `- **Type:** ${out}`, `fields: creating with type ${J(in_)} stores ${out}`);
      const p = edit(SWEDISH_FILE, 'Old', { type: in_ });
      eq(p.ok && block(p.out, 'Old').filter(r => /Type|Typ/.test(r)), [`- **Type:** ${out}`], `fields: editing with type ${J(in_)} stores ${out}`);
    }
    // Unknown values are rejected, and the message lists every valid one. The input contains
    // none of those words.
    for (const [field, in_, word] of [['value', 'important', ['high', 'medium', 'low']], ['assigned', 'robot', ['human', 'code']], ['type', 'robot', ['story', 'task', 'bug', 'discuss', 'design']]] as [string, string, string[]][]) {
      const s = create(EMPTY, { [field]: in_ });
      eq([s.ok, s.status, word.filter(o => !String(s.error).includes(o))], [false, 400, []], `fields: creating with an unknown ${field} gives 400 that lists every valid value`);
      const p = edit(SWEDISH_FILE, 'Ongoing', { [field]: in_ });
      eq([p.ok, p.status, word.filter(o => !String(p.error).includes(o))], [false, 400, []], `fields: editing with an unknown ${field} gives 400 that lists every valid value`);
    }

    // Editing a card that had Swedish lines: the line is replaced, no duplicate.
    const newType = edit(SWEDISH_FILE, 'Old', { type: 'task', value: 'låg', assigned: 'code' });
    eq(newType.ok && block(newType.out, 'Old'),
      ['### Old', 'Text.', '- **Value:** low', '- **Type:** task', '- **Assigned:** code', '- **Added:** 2026-01-01', '- **Id:** g-1'],
      'fields: an edit of a card from a Swedish file replaces the lines, no duplicates in two languages');
    eq(newType.ok && withoutBlock(newType.out, 'Old'), withoutBlock(ENGLISH_FILE, 'Old'), 'fields: other cards are written in English form, nothing else changed');
    const cleared = edit(SWEDISH_FILE, 'Old', { type: '', value: '', assigned: '' });
    eq(cleared.ok && block(cleared.out, 'Old'), ['### Old', 'Text.', '- **Added:** 2026-01-01', '- **Id:** g-1'],
      'fields: an empty value clears the line also when the file had Swedish names');
    const newSize = edit(SWEDISH_FILE, 'Old', { size: 'xl', planned: '2027-02-02' });
    eq(newSize.ok && block(newSize.out, 'Old'),
      ['### Old', 'Text.', '- **Value:** high', '- **Size:** XL', '- **Type:** bug', '- **Assigned:** human', '- **Added:** 2026-01-01', '- **Planned:** 2027-02-02', '- **Id:** g-1'],
      'fields: new fields go to their canonical place among the translated lines');
    const newTitle = edit(SWEDISH_FILE, 'Old', { title: 'Renamed' });
    eq(newTitle.ok && block(newTitle.out, 'Renamed'),
      ['### Renamed', 'Text.', '- **Value:** high', '- **Type:** bug', '- **Assigned:** human', '- **Added:** 2026-01-01', '- **Id:** g-1'],
      'fields: a text edit of a card from a Swedish file writes English lines');
    // The legacy name: a new value removes Prioritet, a text edit leaves its line alone.
    const legacyValue = edit(SWEDISH_FILE, 'Legacy', { value: 'låg' });
    eq(legacyValue.ok && block(legacyValue.out, 'Legacy'), ['### Legacy', 'Text.', '- **Value:** low', '- **Added:** 2026-01-01', '- **Id:** a-1'],
      'fields: a new value on a card with Prioritet writes Value and removes Prioritet');
    const legacyTitle = edit(SWEDISH_FILE, 'Legacy', { title: 'Legacy 2' });
    eq(legacyTitle.ok && block(legacyTitle.out, 'Legacy 2'), ['### Legacy 2', 'Text.', '- **Prioritet:** medel', '- **Added:** 2026-01-01', '- **Id:** a-1'],
      'fields: a text edit of a card with Prioritet does not touch the line');
    const legacyCleared = edit(SWEDISH_FILE, 'Legacy', { value: '' });
    eq(legacyCleared.ok && block(legacyCleared.out, 'Legacy'), ['### Legacy', 'Text.', '- **Added:** 2026-01-01', '- **Id:** a-1'],
      'fields: an empty value clears Prioritet too');

    // Moving: a card with `Startad` gets no second line, and `Klar` is removed when it leaves
    // Done.
    const toDoing = edit(edit(SWEDISH_FILE, 'Ongoing', { column: 'backlog' }).out, 'Ongoing', { column: 'doing' });
    eq(toDoing.ok && block(toDoing.out, 'Ongoing'), ['### Ongoing', 'Text.', '- **Added:** 2026-01-01', '- **Started:** 2026-01-02', '- **Id:** p-1'],
      'fields: a move to Doing of a card that had Startad keeps the date, no second line');
    const fromDone = edit(SWEDISH_FILE, 'Finished', { column: 'backlog' });
    eq(fromDone.ok && block(fromDone.out, 'Finished'), ['### Finished', 'Text.', '- **Added:** 2026-01-01', '- **Id:** k-1'],
      'fields: a move out of Done removes the date, also when the file had Klar');
    const toDone = edit(SWEDISH_FILE, 'Ongoing', { column: 'done' });
    eq(toDone.ok && block(toDone.out, 'Ongoing'),
      ['### Ongoing', 'Text.', '- **Added:** 2026-01-01', '- **Started:** 2026-01-02', `- **Completed:** ${today}`, '- **Id:** p-1'],
      'fields: a move to Done adds Completed in its canonical place');

    // Names on Object.prototype are not values, and the table lookup must not answer for them.
    for (const word of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
      for (const field of ['value', 'assigned']) {
        const s = create(EMPTY, { [field]: word });
        eq([s.ok, s.status], [false, 400], `fields: creating with ${field} ${J(word)} gives 400`);
      }
      for (const field of ['value', 'priority', 'assigned']) {
        const p = edit(SWEDISH_FILE, 'Ongoing', { [field]: word });
        eq([p.ok, p.status], [false, 400], `fields: editing with ${field} ${J(word)} gives 400`);
      }
    }

    // A title and a field in one call, one field at a time, set and cleared, on a card that
    // has them all.
    const FULL = [
      '# P', '', '## Backlog', '',
      '### Fullt', 'Text.', '- **Value:** high', '- **Size:** M', '- **Type:** bug', '- **Assigned:** code',
      '- **Added:** 2026-01-01', '- **Planned:** 2027-01-01', '- **Id:** f-1', '',
      '## Doing', '', '## Done', '',
    ].join('\n');
    const fullBlock = (change: Record<string, string | null>) => ['### Fullt 2', 'Text.',
      ...[['Value', 'high'], ['Size', 'M'], ['Type', 'bug'], ['Assigned', 'code'], ['Added', '2026-01-01'], ['Planned', '2027-01-01'], ['Id', 'f-1']]
        .map(([k, v]) => [k, k in change ? change[k] : v] as [string, string | null])
        .filter(([, v]) => v !== null).map(([k, v]) => `- **${k}:** ${v}`)];
    for (const [field, line, newValue, written] of [
      ['value', 'Value', 'låg', 'low'], ['size', 'Size', 'xl', 'XL'], ['type', 'Type', 'task', 'task'],
      ['assigned', 'Assigned', 'människa', 'human'], ['planned', 'Planned', '2027-02-02', '2027-02-02'],
    ]) {
      const set = edit(FULL, 'Fullt', { title: 'Fullt 2', [field]: newValue });
      eq(set.ok && block(set.out, 'Fullt 2'), fullBlock({ [line]: written }), `fields: title and ${field} in one call, the new value is written`);
      const cleared = edit(FULL, 'Fullt', { title: 'Fullt 2', [field]: '' });
      eq(cleared.ok && block(cleared.out, 'Fullt 2'), fullBlock({ [line]: null }), `fields: title and a cleared ${field} in one call, the line is gone`);
      // The field alone: the line changes in place.
      const aloneSet = edit(FULL, 'Fullt', { [field]: newValue });
      eq(aloneSet.ok && block(aloneSet.out, 'Fullt'), ['### Fullt', ...fullBlock({ [line]: written }).slice(1)], `fields: ${field} set alone, the line changes in place`);
      const aloneCleared = edit(FULL, 'Fullt', { [field]: '' });
      eq(aloneCleared.ok && block(aloneCleared.out, 'Fullt'), ['### Fullt', ...fullBlock({ [line]: null }).slice(1)], `fields: ${field} cleared alone, the line is gone`);
    }

    // The same key on two lines, from a hand edit. Reading takes the last one and a field edit
    // writes the first, so an edit of that field is rejected. An edit of the title or text
    // leaves the field lines alone and goes through with both.
    const DUPLICATED = [
      '# P', '', '## Backlog', '',
      '### Twice date', 'Text.', '- **Added:** 2026-01-01', '- **Klar:** 2026-01-03', '- **Completed:** 3 of 4 parts', '- **Id:** d-1', '',
      '### Type twice', 'Text.', '- **Typ:** bug', '- **Type:** story', '- **Id:** d-2', '',
      '### Free key twice', 'Text.', '- **Note:** first', '- **Note:** other', '- **Added:** 2026-01-01', '- **Id:** d-3', '',
      '### Duplicate in comment', 'Text.', '<!--', '- **Type:** story', '-->', '- **Type:** bug', '- **Id:** d-4', '',
      '### Without duplicate', 'Text.', '- **Type:** bug', '- **Id:** d-5', '',
      '### Double with <!-- in the title', 'Text.', '- **Note:** first', '- **Note:** other', '- **Id:** d-6', '',
      '### Double field with <!-- in the title', 'Text.', '- **Type:** bug', '- **Type:** story', '- **Id:** d-7', '',
      '## Doing', '', '## Done', '',
    ].join('\n');
    // The lines as they should be afterwards, written by hand: English field names, otherwise
    // as in the file.
    for (const [title, field] of [
      ['Twice date', ['- **Added:** 2026-01-01', '- **Completed:** 2026-01-03', '- **Completed:** 3 of 4 parts', '- **Id:** d-1']],
      ['Type twice', ['- **Type:** bug', '- **Type:** story', '- **Id:** d-2']],
      ['Free key twice', ['- **Note:** first', '- **Note:** other', '- **Added:** 2026-01-01', '- **Id:** d-3']],
    ] as [string, string[]][]) {
      const lines = [`### ${title}`, 'Text.', ...field];
      for (const [what, body, expected] of [
        ['title', { title: 'New title' }, ['### New title', ...lines.slice(1)]],
        ['description', { description: 'New text' }, [lines[0], 'New text', ...lines.slice(2)]],
        ['appendBody', { appendBody: 'mer' }, [lines[0], 'Text.<br><br>mer', ...lines.slice(2)]],
        ['prependBody', { prependBody: 'first' }, [lines[0], 'first<br><br>Text.', ...lines.slice(2)]],
      ] as [string, Record<string, unknown>, string[]][]) {
        const r = edit(DUPLICATED, title, body);
        eq(r.ok ? block(r.out, expected[0].slice(4)) : r.error, expected,
          `duplicate key: ${what} on "${title}" goes through, and both lines are still there`);
      }
    }
    // The warning on the card is about the format's own fields. A key of one's own is silent.
    const duplicateCard = (t: string) => parsePlan(DUPLICATED).columns.flatMap(c => c.cards).find(k => k.title === t)!;
    eq(duplicateCard('Twice date').warningCodes, [{ code: 'warn-field-lines', params: { field: 'Completed', count: 2 } }],
      'duplicate key: the card warns and names the field');
    eq(duplicateCard('Twice date').done, '3 of 4 parts', 'duplicate key: the last line is read (as the warning says)');
    eq(duplicateCard('Free key twice').warnings, [], 'duplicate key: a key of one\'s own on two lines gives no warning');
    // An edit of the duplicate field is rejected: it would write the first line while the last
    // is read, and so answer 200 with the card unchanged.
    const FIVE_DUPLICATED = ['# P', '', '## Backlog', '', '### Fem', 'Text.',
      '- **Value:** high', '- **Value:** low', '- **Size:** S', '- **Size:** M', '- **Type:** bug', '- **Type:** story',
      '- **Assigned:** code', '- **Assigned:** human', '- **Planned:** 2027-01-01', '- **Planned:** 2027-02-02', '- **Id:** f-1', '',
      '## Doing', '', '## Done', ''].join('\n');
    const fiveLines = block(FIVE_DUPLICATED, 'Fem');
    for (const [field, key, newValue, first, read] of [
      ['value', 'Value', 'medium', 'high', 'låg'], ['size', 'Size', 'XL', 'S', 'm'], ['type', 'Type', 'task', 'bug', 'story'],
      ['assigned', 'Assigned', 'kim', 'code', 'människa'], ['planned', 'Planned', '2027-03-03', '2027-01-01', '2027-02-02'],
    ]) {
      for (const v of [newValue, first]) {
        const r = edit(FIVE_DUPLICATED, 'Fem', { [field]: v });
        eq([r.ok, r.status, r.code, r.params], [false, 400, 'field-twice', { field: key, count: 2 }], `duplicate field: ${field} ${J(v)} is rejected with 400 that names ${key}`);
      }
      const same = edit(FIVE_DUPLICATED, 'Fem', { [field]: read });
      eq(same.ok && block(same.out, 'Fem'), fiveLines, `duplicate field: ${field} with the value already read goes through and touches no line`);
      const cleared = edit(FIVE_DUPLICATED, 'Fem', { [field]: '' });
      eq(cleared.ok && block(cleared.out, 'Fem'), fiveLines.filter(r => !r.includes(`**${key}:**`)), `duplicate field: clearing ${field} removes every line`);
    }
    // Other fields and moves leave the duplicate lines alone.
    const other = edit(DUPLICATED, 'Type twice', { size: 's', type: 'story' });
    eq(other.ok && block(other.out, 'Type twice'), ['### Type twice', 'Text.', '- **Size:** S', '- **Type:** bug', '- **Type:** story', '- **Id:** d-2'],
      'duplicate field: another field changes also when the duplicate one is sent along unchanged');
    const moved = edit(FIVE_DUPLICATED, 'Fem', { column: 'doing' });
    eq(moved.ok && [block(moved.out, 'Fem').filter(r => !r.startsWith('- **Started:**')), parsePlan(moved.out).columns.find(c => c.id === 'doing')?.cards.map(k => k.title)],
      [fiveLines, ['Fem']], 'duplicate field: a move goes through and does not touch the duplicate lines');
    const sizeOnDuplicate = edit(DUPLICATED, 'Twice date', { size: 's' });
    eq(sizeOnDuplicate.ok && block(sizeOnDuplicate.out, 'Twice date'),
      ['### Twice date', 'Text.', '- **Size:** S', '- **Added:** 2026-01-01', '- **Completed:** 2026-01-03', '- **Completed:** 3 of 4 parts', '- **Id:** d-1'],
      'duplicate key: another field can be set, and both lines stay');
    // A title with a new value for the duplicate field: the other line would stay, so it is
    // rejected.
    eq([edit(DUPLICATED, 'Type twice', { title: 'New', type: 'task' }).status], [400], 'duplicate key: a title with a new value for the field is rejected');
    // A title with the field cleared: both lines go on purpose, nothing to lose.
    const clearedDuplicate = edit(DUPLICATED, 'Type twice', { title: 'New', type: '' });
    eq(clearedDuplicate.ok && block(clearedDuplicate.out, 'New'), ['### New', 'Text.', '- **Id:** d-2'], 'duplicate key: a title with the field cleared goes through');
    // CONTROLS: a line in an HTML comment is no duplicate, and an ordinary card can be
    // renamed.
    const inComment = edit(DUPLICATED, 'Duplicate in comment', { title: 'New' });
    eq([inComment.ok, inComment.status], [true, undefined], 'duplicate key: CONTROL a line in an HTML comment does not count');
    // A rename does not reach the guard, so test it with the field itself.
    eq(edit(DUPLICATED, 'Duplicate in comment', { type: 'task' }).ok, true, 'duplicate key: a field that is also in an HTML comment can be edited');
    eq(edit(DUPLICATED, 'Without duplicate', { title: 'New' }).ok, true, 'duplicate key: CONTROL a card without a duplicate can be renamed');
    // `<!--` in the title opens no comment and must not hide the duplicate.
    eq(edit(DUPLICATED, 'Double field with <!-- in the title', { type: 'task' }).status, 400, 'duplicate key: a comment start in the title does not hide the duplicate');
    {
      const r = edit(DUPLICATED, 'Double with <!-- in the title', { title: 'New' });
      eq(r.ok ? block(r.out, 'New') : r.error, ['### New', 'Text.', '- **Note:** first', '- **Note:** other', '- **Id:** d-6'],
        'duplicate key: a rename of a card with a comment start in the title only touches the heading line');
    }
    eq(edit(DUPLICATED, 'Free key twice', { column: 'doing' }).ok, true, 'duplicate key: CONTROL a move goes through');

    // Two Id lines and two Prioritet lines: a rename goes through and no line disappears.
    const DUPLICATED2 = [
      '# P', '', '## Backlog', '',
      '### Two ids', 'Text.', '- **Id:** e-0', '- **Id:** e-1', '',
      '### Two priorities', 'Text.', '- **Prioritet:** hög', '- **Prioritet:** låg', '- **Id:** e-2', '',
      '### Wrong word', 'Text.', '- **Värde:** människa', '- **Tilldelad:** hög', '- **Id:** e-3', '',
      '## Doing', '', '## Done', '',
    ].join('\n');
    for (const title of ['Two ids', 'Two priorities']) {
      const r = edit(DUPLICATED2, title, { title: 'New title' });
      eq(r.ok ? block(r.out, 'New title') : r.error, ['### New title', ...block(DUPLICATED2, title).slice(1)], `duplicate key: a rename of "${title}" goes through, and both lines are still there`);
    }
    const card2 = (t: string) => parsePlan(DUPLICATED2).columns.flatMap(c => c.cards).find(k => k.title === t)!;
    eq(card2('Two priorities').warningCodes, [{ code: 'warn-old-field-lines', params: { field: 'Prioritet', count: 2 } }], 'duplicate key: two Prioritet lines give a warning');

    // The words belong to their field: `människa` is no value and `hög` nobody to assign to.
    for (const [field, word] of [['value', 'människa'], ['priority', 'människa'], ['assigned', 'hög']]) {
      eq([edit(SWEDISH_FILE, 'Ongoing', { [field]: word }).status, create(EMPTY, { [field]: word }).status], [400, 400], `fields: ${field} ${J(word)} gives 400, the word belongs to another field`);
    }
    // In a file such a word stays; only the field name is replaced.
    const wrongWord = edit(DUPLICATED2, 'Wrong word', { size: 's' });
    eq(wrongWord.ok && block(wrongWord.out, 'Wrong word'), ['### Wrong word', 'Text.', '- **Value:** människa', '- **Size:** S', '- **Assigned:** hög', '- **Id:** e-3'],
      'fields: a word that belongs to another field stays on the line');
    eq([card2('Wrong word').priority, card2('Wrong word').assigned], ['människa', 'hög'], 'fields: ...and is read as it stands');

    // `- **Typ :** bug`, with a space before the colon, is read as Type. Writing must find
    // that line too, or it adds a second one beside it.
    const BLANK = [
      '# P', '', '## Backlog', '',
      '### Blank', 'Text.', '- **Typ :** bug', '- ** Storlek:** M', '- **Id:** b-1', '',
      '## Doing', '', '## Done', '',
      '### Finished', 'Text.', '- **Klar :** 2026-01-03', '- **Id:** b-2', '',
    ].join('\n');
    const blankTitle = edit(BLANK, 'Blank', { title: 'Blank 2', type: 'bug' });
    eq(blankTitle.ok ? block(blankTitle.out, 'Blank 2') : blankTitle.error, ['### Blank 2', 'Text.', '- **Type :** bug', '- ** Size:** M', '- **Id:** b-1'],
      'space before the colon: a rename with the type unchanged goes through, and no field is lost');
    const blankType = edit(BLANK, 'Blank', { type: 'task' });
    eq(blankType.ok && block(blankType.out, 'Blank'), ['### Blank', 'Text.', '- **Type :** task', '- ** Size:** M', '- **Id:** b-1'],
      'space before the colon: a field edit writes the line that is read, no second line');
    const blankCleared = edit(BLANK, 'Blank', { type: '', size: '' });
    eq(blankCleared.ok && block(blankCleared.out, 'Blank'), ['### Blank', 'Text.', '- **Id:** b-1'], 'space before the colon: clearing removes the line');
    const blankFromDone = edit(BLANK, 'Finished', { column: 'backlog' });
    eq(blankFromDone.ok && block(blankFromDone.out, 'Finished'), ['### Finished', 'Text.', '- **Id:** b-2'], 'space before the colon: a move out of Done removes the date');
  }

  console.log(`\ncreate-card-test: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
})();
