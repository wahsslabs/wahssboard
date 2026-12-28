// A card or a section is dropped while somebody else moves cards in the same file. Their moves
// are never put back, and the drop lands beside its neighbour or gives the banner.
//
//   node tools/browser-e2e/drop-conflict.ts        (after `npm run build`)
//
//   A   the writes are paused, the user saves a text, an agent moves a card and the user drops
//       another one: to a column, within the column, a section by dragging and with the menu,
//       last, with a search, on the blank part of Review and Done, several drops in a row, into
//       a full Done, and on the strip of Done
//   B   the same, but the place or the card is in doubt: nothing is written, and the banner
//       shows. The neighbour is gone, the agent moved or archived the same card, or put a card
//       in the section
//   C   the file changes again before the second try: two tries, then the banner
//   D   offline: the error shows. Back online the next drop leaves the agent's move alone
//   E   the board is read again under an open card and a new card: the unsaved text stays
//   F   an earlier drop lands while the next card or section is held, and the agent has moved
//       it: the agent's move stays, and the banner shows
//   H   a reading that answers late puts back an older board during the drag. The agent's move,
//       which the page has shown, stays
//   G   random: two browsers drop cards and save texts, an agent moves cards and the writes are
//       paused now and then. After every round the cards are where the last one put them
//
// WAHSS_E2E_STEPS=40 runs more random rounds, and WAHSS_E2E_SEED=7 other ones.

/* global document */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { Page } from 'playwright';
import { codeCopy, startRig, loadChromium, sleep, boxOf, eq, truthy, until, finish } from './rig.ts';

const ID = (title: string) => `00000000-0000-4000-8000-${Buffer.from(title.slice(0, 6).padEnd(6, '_')).toString('hex')}`;
const card = (title: string) => `### ${title}\nText of ${title}.\n- **Type:** task\n- **Added:** 2026-12-01\n- **Id:** ${ID(title)}\n`;
const heading = (title: string) => `### ${title}\n- **Id:** ${ID(title)}\n`;
type Columns = Record<string, string[]>;
const HEADINGS = ['Section', 'Other'];
const planOf = (columns: Columns) => `# Alpha\n\n${Object.entries(columns).map(([name, cards]) => `## ${name}\n\n${cards.map(t => (HEADINGS.includes(t) ? heading(t) : card(t))).join('\n')}`).join('\n')}`;
const START: Columns = {
  Backlog: ['Alfa', 'Bravo', 'Cesar', 'David', 'Section', 'Sigge', 'Stina', 'Other', 'Olga'],
  Doing: ['Xerxes', 'Ylva'], Review: ['Rosa'], Done: ['Kalle', 'Klara', 'Knut', 'Karin', 'Kjell'],
};

const cc = codeCopy('dropconflict');
const rig = await startRig({ prefix: 'dropconflict', projectName: 'Alpha', planText: planOf(START), serverPath: cc.serverPath, uiState: { doneKeep: 5 } });
const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '');
const titles = (text: string) => [...text.matchAll(/^### (.+)$/gm)].map(m => m[1]);
const onDisk = (): Columns => Object.fromEntries(read(rig.planPath).split(/^## /m).slice(1).map(s => [s.split('\n')[0], titles(s)]));
const agent = async (...ops: object[]) => {
  const r = await fetch(`${rig.url}/api/apply/Alpha`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Wahss-Client': 'chat', 'X-Wahss-Defer': '1' }, body: JSON.stringify({ ops }) });
  if (!r.ok) throw new Error(`the agent's write: ${r.status} ${await r.text()}`);
};
// `at` counts from 0, the API from 1.
const move = (title: string, column: string, at?: number) => ({ op: 'move', id: ID(title), column, ...(at !== undefined && { index: at + 1 }) });

const browser = await (await loadChromium()).launch();
const errors: string[] = [];

async function client() {
  const ctx = await browser.newContext({ viewport: { width: 1700, height: 1000 } });
  const page: Page = await ctx.newPage();
  page.on('pageerror', e => errors.push(String(e)));
  page.on('dialog', d => { d.accept().catch(() => {}); });
  const puts: number[] = [];
  page.on('response', r => { if (r.request().method() === 'PUT' && r.url().includes('/api/board/') && r.status() !== 423) puts.push(r.status()); });
  await page.goto(rig.url);
  await page.locator('[data-col-scroll="doing"]').waitFor({ timeout: 15000 });
  const cardAt = (title: string) => page.locator('[data-fidelity="card"]').filter({ hasText: title }).first();
  const panel = page.locator('[data-fidelity="panel"]');
  let lifted = false;
  const lift = async (title: string) => {
    const b = await boxOf(HEADINGS.includes(title) ? page.getByText(title, { exact: true }).first() : cardAt(title));
    await page.mouse.move(b.x + 40, b.y + b.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + 50, b.y + b.height / 2 + 5, { steps: 3 });
    lifted = !!await until(() => page.locator('.card-drag-overlay, .section-pile').first().isVisible(), 1000);
  };
  const dropAt = async (x: number, y: number) => { await page.mouse.move(x, y, { steps: 12 }); await sleep(150); await page.mouse.move(x, y + 2); await sleep(100); await page.mouse.up(); await sleep(150); };
  return {
    page, ctx, puts, panel, lift, cardAt, lifted: () => lifted,
    banner: page.locator('.sync-banner-conflict'),
    onCard: async (title: string, target: string) => { await lift(title); const b = await boxOf(cardAt(target)); await dropAt(b.x + b.width / 2, b.y + b.height / 2); },
    // Whether the held card or section is drawn there.
    isDrawnIn: async (column: string) => (await page.locator(`[data-col-scroll="${column}"]`).locator('.dragging, .section-pile-placeholder').count()) > 0,
    // The empty part of the column.
    onBlank: async (title: string, column: string) => { await lift(title); const b = await boxOf(page.locator(`[data-col-scroll="${column}"]`)); await dropAt(b.x + b.width / 2, b.y + b.height - 30); },
    onStrip: async (title: string, name: string) => { await lift(title); const b = await boxOf(page.getByRole('button', { name: `Visa ${name}-kolumnen` })); await dropAt(b.x + b.width / 2, b.y + b.height / 2); },
    openText: async (title: string, text: string) => {
      await cardAt(title).click();
      await panel.locator('.html-editor').click();
      await page.keyboard.press('ControlOrMeta+a');
      await page.keyboard.type(text);
    },
    // During a pause the panel closes and the save waits.
    save: async () => { await page.keyboard.press('ControlOrMeta+Enter'); await panel.waitFor({ state: 'detached', timeout: 10000 }); },
    shown: (): Promise<Columns> => page.evaluate(() => Object.fromEntries([...document.querySelectorAll('[data-col-scroll]')].map(c => [c.getAttribute('data-col-scroll'),
      [...c.querySelectorAll('[data-fidelity="card-title"], [data-fidelity="header-card-title"]')].map(e => e.textContent!.trim())]))),
    idle: () => until(async () => (await page.locator('[data-fidelity="toolbar-pause-wait"]').count()) === 0 && !(await page.getByText('sparar…').count()), 15000),
  };
}
type Client = Awaited<ReturnType<typeof client>>;
const showsTheFile = async (c: Client) => {
  const now = await c.shown(), file = onDisk();
  return Object.entries(file).every(([name, cards]) => !now[name.toLowerCase()] || JSON.stringify(now[name.toLowerCase()]) === JSON.stringify(cards));
};

// In a pause: the user's own save and the drop, then the agent. `lands` is how many drops go
// through. With 0 the banner shows and nothing is sent again.
async function scenario(label: string, { drop, ops, expected, lands = 1, prepare = async () => {}, archived = [] }: {
  drop: (c: Client) => Promise<void>; ops: object[]; expected: Partial<Columns>; lands?: number; prepare?: (c: Client) => Promise<void>; archived?: string[];
}) {
  writeFileSync(rig.planPath, planOf(START));
  writeFileSync(rig.archivePath, '');
  const c = await client();
  await c.openText('Cesar', 'My own text');
  await rig.pause(60);
  await c.save();
  await prepare(c);
  await drop(c);
  await agent(...ops);
  await rig.resume();
  const done = await until(async () => (lands ? c.puts.filter(s => s === 200).length === lands : await c.banner.count() === 1), 15000);
  truthy(done, `${label}: ${lands ? 'the drop lands' : 'the banner shows'} (${c.puts.join(' ')})`);
  if (!lands) eq(c.puts, [409], `${label}: nothing was sent again`);
  await c.idle();
  eq(onDisk(), { ...START, ...expected }, `${label}: the file`);
  eq(titles(read(rig.archivePath)), archived, `${label}: the archive`);
  truthy(read(rig.planPath).includes('My own text'), `${label}: the user's own text`);
  await c.page.locator('input[type="search"]').fill('');
  truthy(await until(() => showsTheFile(c), 8000), `${label}: the screen shows the file`);
  await c.ctx.close();
}

const without = (cards: string[], ...gone: string[]) => cards.filter(t => !gone.includes(t));
const { Backlog, Doing, Done } = START;
try {
  await scenario('A1 another column', { drop: c => c.onCard('Alfa', 'Ylva'), ops: [move('Bravo', 'review')],
    expected: { Backlog: without(Backlog, 'Alfa', 'Bravo'), Doing: ['Xerxes', 'Alfa', 'Ylva'], Review: ['Bravo', 'Rosa'] } });
  await scenario('A2 within the column', { drop: c => c.onCard('Alfa', 'David'), ops: [move('Olga', 'backlog', 0)],
    expected: { Backlog: ['Olga', 'Bravo', 'Cesar', 'David', 'Alfa', 'Section', 'Sigge', 'Stina', 'Other'] } });
  await scenario('A3 a section', { drop: c => c.onBlank('Section', 'doing'), ops: [move('Bravo', 'doing', 2)],
    expected: { Backlog: without(Backlog, 'Bravo', 'Section', 'Sigge', 'Stina'), Doing: [...Doing, 'Bravo', 'Section', 'Sigge', 'Stina'] } });
  await scenario('A4 a section, with the menu', {
    drop: async c => {
      await c.page.getByText('Section', { exact: true }).first().hover();
      await c.page.getByRole('button', { name: 'Flytta sektion', exact: true }).first().click({ force: true });
      await c.page.locator('.section-move-menu [data-move-column="review"]').click();
    },
    ops: [move('Bravo', 'doing', 2)],
    expected: { Backlog: without(Backlog, 'Bravo', 'Section', 'Sigge', 'Stina'), Doing: [...Doing, 'Bravo'], Review: ['Rosa', 'Section', 'Sigge', 'Stina'] } });
  await scenario('A5 last in the column', { drop: c => c.onBlank('Alfa', 'doing'), ops: [move('Xerxes', 'review')],
    expected: { Backlog: without(Backlog, 'Alfa'), Doing: ['Ylva', 'Alfa'], Review: ['Xerxes', 'Rosa'] } });
  // The neighbour above, Xerxes, is hidden by the search.
  await scenario('A6 with a search', { prepare: c => c.page.locator('input[type="search"]').fill('l'), drop: c => c.onCard('Alfa', 'Ylva'), ops: [move('Bravo', 'review')],
    expected: { Backlog: without(Backlog, 'Alfa', 'Bravo'), Doing: ['Xerxes', 'Alfa', 'Ylva'], Review: ['Bravo', 'Rosa'] } });
  await scenario('A7 several drops, two of the same card', { drop: async c => { await c.onCard('Alfa', 'Ylva'); await c.onCard('David', 'Ylva'); await c.onCard('Alfa', 'Rosa'); }, ops: [move('Bravo', 'doing', 0)], lands: 3,
    expected: { Backlog: without(Backlog, 'Alfa', 'Bravo', 'David'), Doing: ['Bravo', 'Xerxes', 'David', 'Ylva'], Review: ['Alfa', 'Rosa'] } });
  await scenario('A8 the blank part of Review', { drop: c => c.onBlank('Alfa', 'review'), ops: [move('Bravo', 'review')],
    expected: { Backlog: without(Backlog, 'Alfa', 'Bravo'), Review: ['Alfa', 'Bravo', 'Rosa'] } });
  await scenario('A9 the blank part of a full Done, where the agent took one out', { drop: c => c.onBlank('Alfa', 'done'), ops: [move('Kjell', 'doing', 2)],
    expected: { Backlog: without(Backlog, 'Alfa'), Doing: [...Doing, 'Kjell'], Done: ['Alfa', ...without(Done, 'Kjell')] } });
  await scenario('A10 two drops into a full Done', { drop: async c => { await c.onBlank('Alfa', 'done'); await c.onBlank('David', 'done'); }, ops: [move('Bravo', 'review')], lands: 2,
    expected: { Backlog: without(Backlog, 'Alfa', 'Bravo', 'David'), Review: ['Bravo', 'Rosa'], Done: ['David', 'Alfa', ...without(Done, 'Kjell')] }, archived: ['Kjell'] });
  await scenario('A11 the strip of Done', { prepare: c => c.page.getByRole('button', { name: 'Fäll ihop Done' }).click(), drop: c => c.onStrip('Alfa', 'Done'), ops: [move('Karin', 'doing', 0)],
    expected: { Backlog: without(Backlog, 'Alfa'), Doing: ['Karin', ...Doing], Done: ['Alfa', ...without(Done, 'Karin')] } });

  await scenario('B1 the only neighbour is gone', { drop: c => c.onBlank('Alfa', 'review'), ops: [move('Rosa', 'doing', 2)], lands: 0,
    expected: { Doing: [...Doing, 'Rosa'], Review: [] } });
  await scenario('B2 the same card, to another column', { drop: c => c.onCard('Alfa', 'Ylva'), ops: [move('Alfa', 'review')], lands: 0,
    expected: { Backlog: without(Backlog, 'Alfa'), Review: ['Alfa', 'Rosa'] } });
  await scenario('B3 the same card, within the column', { drop: c => c.onCard('Alfa', 'Ylva'), ops: [move('Alfa', 'backlog', 3)], lands: 0,
    expected: { Backlog: ['Bravo', 'Cesar', 'David', 'Alfa', ...Backlog.slice(4)] } });
  await scenario('B4 the dragged card is archived', { drop: c => c.onCard('Alfa', 'Ylva'), ops: [{ op: 'archive', id: ID('Alfa') }], lands: 0,
    expected: { Backlog: without(Backlog, 'Alfa') }, archived: ['Alfa (archived from Backlog, not done)'] });
  await scenario('B5 a card is put in the section', { drop: c => c.onBlank('Section', 'review'), ops: [move('Bravo', 'backlog', 6)], lands: 0,
    expected: { Backlog: ['Alfa', 'Cesar', 'David', 'Section', 'Sigge', 'Stina', 'Bravo', 'Other', 'Olga'] } });

  // C. The agent moves another card after the page has read the board again, before the answer
  // reaches it.
  {
    writeFileSync(rig.planPath, planOf(START));
    const c = await client();
    let again = false;
    await c.page.route('**/api/board/Alpha', async route => {
      if (route.request().method() !== 'GET') return route.continue();
      const answer = await route.fetch();
      if (c.puts.length === 1 && !again) { again = true; await agent(move('David', 'review')); }
      return route.fulfill({ response: answer });
    });
    await agent(move('Bravo', 'review'));
    await c.onCard('Alfa', 'Ylva');
    truthy(await until(async () => await c.banner.count() === 1, 10000), 'C: the banner shows');
    await sleep(1500);
    eq(c.puts, [409, 409], 'C: two tries and no more');
    eq(onDisk(), { ...START, Backlog: without(Backlog, 'Bravo', 'David'), Review: ['David', 'Bravo', 'Rosa'] }, 'C: both of the agent\'s moves are left');
    await c.ctx.close();
  }

  // D
  {
    writeFileSync(rig.planPath, planOf(START));
    const c = await client();
    await c.ctx.setOffline(true);
    await c.onCard('Alfa', 'Ylva');
    truthy(await until(async () => (await c.page.getByText('Failed to fetch').count()) > 0, 5000), 'D: offline the error shows');
    eq(onDisk(), START, 'D: nothing was written');
    await agent(move('Bravo', 'review'));
    // At once, before the board is read again.
    await c.ctx.setOffline(false);
    await c.onCard('David', 'Xerxes');
    truthy(await until(() => c.puts.at(-1) === 200, 10000), `D: the next drop lands (${c.puts.join(' ')})`);
    eq([onDisk().Review, onDisk().Doing.includes('David')], [['Bravo', 'Rosa'], true], 'D: and leaves the agent\'s move alone');
    truthy(await until(() => showsTheFile(c), 8000), 'D: the screen shows the file');
    await c.ctx.close();
  }

  // E
  for (const [what, open] of [
    ['an open card', (c: Client) => c.openText('Cesar', 'Not saved yet')],
    ['a new card', async (c: Client) => {
      await c.page.locator('[data-fidelity="column"]').first().locator('[data-fidelity="col-action"]').first().click();
      await c.panel.locator('.html-editor').click();
      await c.page.keyboard.type('Not saved yet');
    }],
  ] as [string, (c: Client) => Promise<void>][]) {
    writeFileSync(rig.planPath, planOf(START));
    const c = await client();
    await rig.pause(60);
    await c.onCard('Alfa', 'Ylva');
    await open(c);
    await agent(move('Bravo', 'review'));
    await rig.resume();
    truthy(await until(() => c.puts.at(-1) === 200, 10000), `E: the drop lands under ${what} (${c.puts.join(' ')})`);
    truthy(await until(() => showsTheFile(c), 8000), `E: the board is new under ${what}`);
    eq((await c.panel.locator('.html-editor').textContent())?.trim(), 'Not saved yet', `E: the unsaved text in ${what} stays`);
    eq(onDisk(), { ...START, Backlog: without(Backlog, 'Alfa', 'Bravo'), Doing: ['Xerxes', 'Alfa', 'Ylva'], Review: ['Bravo', 'Rosa'] }, `E: the file, with ${what}`);
    truthy(!read(rig.planPath).includes('Not saved yet'), `E: nothing of ${what} was written`);
    // An open panel holds the lock on its card, also when the page is gone.
    await c.page.keyboard.press('Escape');
    await c.panel.waitFor({ state: 'detached', timeout: 10000 });
    await c.ctx.close();
  }

  // F
  for (const held of ['Bravo', 'Section']) {
    writeFileSync(rig.planPath, planOf(START));
    const c = await client();
    await rig.pause(60);
    await c.onCard('Alfa', 'Ylva');
    await c.lift(held);
    await agent(held === 'Section' ? { ...move(held, 'review', 1), withCards: true } : move(held, 'review', 0));
    await rig.resume();
    truthy(await until(() => c.puts.at(-1) === 200, 10000), `F ${held}: the first drop lands during the drag`);
    const b = await boxOf(c.page.locator('[data-col-scroll="doing"]'));
    const at = { x: b.x + b.width / 2, y: b.y + b.height - 30 };
    await c.page.mouse.move(at.x, at.y, { steps: 12 });
    truthy(await until(() => c.isDrawnIn('doing'), 3000), `F ${held}: drawn in the new column`);
    await c.page.mouse.up();
    truthy(await until(async () => await c.banner.count() === 1, 10000), `F ${held}: the banner shows (${c.puts.join(' ')})`);
    eq(onDisk().Review, held === 'Bravo' ? ['Bravo', 'Rosa'] : ['Rosa', 'Section', 'Sigge', 'Stina'], `F ${held}: where the agent put it`);
    await c.ctx.close();
  }

  // H. A card that is put back is read again, and that answer is held until the last drag. The
  // agent's move comes to the page with a repeated reading, or with a drop of the user's own.
  for (const [held, by] of [['Olga', 'a repeated reading'], ['Olga', 'a drop'], ['Section', 'a drop']]) {
    const label = `H ${held}, ${by}`;
    writeFileSync(rig.planPath, planOf(START));
    const c = await client();
    let answer: (() => void) | null = null, armed = true;
    await c.page.route('**/api/board/Alpha', async route => {
      if (route.request().method() !== 'GET' || !armed) return route.continue();
      armed = false;
      const response = await route.fetch();
      await new Promise<void>(r => { answer = r; });
      return route.fulfill({ response });
    });
    await c.lift('Alfa');
    const away = await boxOf(c.cardAt('Ylva')), home = await boxOf(c.cardAt('Bravo'));
    await c.page.mouse.move(away.x + 50, away.y + 20, { steps: 10 });
    await until(async () => (await c.shown()).doing?.includes('Alfa'), 3000);
    await c.page.mouse.move(home.x + 50, home.y - 30, { steps: 10 });
    await until(async () => (await c.shown()).backlog?.[0] === 'Alfa', 3000);
    await c.page.mouse.up();
    truthy(await until(() => answer !== null, 7000), `${label}: the reading is held`);
    await agent(move('Bravo', 'review'));
    if (by === 'a drop') await c.onCard('David', 'Xerxes');
    truthy(await until(async () => (await c.shown()).review?.includes('Bravo'), 15000), `${label}: the page shows the agent's move`);
    await c.idle();
    c.puts.length = 0;
    await c.lift(held);
    answer!();
    truthy(await until(async () => (await c.shown()).backlog?.includes('Bravo'), 5000), `${label}: the older board is back during the drag`);
    const b = await boxOf(c.page.locator('[data-col-scroll="doing"]'));
    await c.page.mouse.move(b.x + b.width / 2, b.y + b.height - 30, { steps: 12 });
    truthy(await until(() => c.isDrawnIn('doing'), 3000), `${label}: drawn in the new column`);
    await c.page.mouse.up();
    truthy(await until(async () => c.puts.includes(200) || await c.banner.count() > 0, 10000), `${label}: saved, or the banner (${c.puts.join(' ')})`);
    eq([c.puts[0], onDisk().Review], [409, ['Bravo', 'Rosa']], `${label}: the agent's move stays`);
    truthy(await until(() => showsTheFile(c), 8000), `${label}: the screen shows the file`);
    await c.ctx.close();
  }

  // G
  {
    let seed = Number(process.env.WAHSS_E2E_SEED) || 3;
    const rnd = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n; };
    const ROUNDS = Number(process.env.WAHSS_E2E_STEPS) || 15;
    const NAMES = ['Backlog', 'Doing', 'Review'];
    // Everybody moves only cards of their own, so it is known who put a card where it is.
    const agents = ['Agda', 'Anton', 'Axel', 'Aina'], users = [['Berit', 'Bosse', 'Birger'], ['Dag', 'Doris', 'Dilsa']], still = ['Ture', 'Tyra', 'Tage', 'Tore'];
    writeFileSync(rig.planPath, planOf({ Backlog: ['Agda', 'Berit', 'Ture', 'Dag', 'Anton'], Doing: ['Bosse', 'Tyra', 'Axel', 'Doris'], Review: ['Dilsa', 'Tage', 'Birger', 'Aina', 'Tore'], Done: [] }));
    const clients = [await client(), await client()];
    const where = (columns: Columns, title: string) => NAMES.findIndex(n => columns[n].includes(title));
    const lost: string[] = [];
    let landed = 0, refused = 0, retried = 0;
    for (let round = 1; round <= ROUNDS; round++) {
      const error = (what: string) => { lost.push(`round ${round}: ${what}`); };
      const before = onDisk();
      // Everything is chosen first, so that the numbers do not depend on who is fastest.
      const paused = rnd(3) > 0, saves = rnd(4) > 0, text = `Round ${round} is saved`, wait = rnd(900), index = rnd(2) ? 0 : undefined;
      const drops = users.map(own => {
        const title = own[rnd(3)], to = (where(before, title) + 1 + rnd(2)) % 3;
        const others = before[NAMES[to]].filter(t => !own.includes(t));
        return { title, to, on: rnd(3) && others.length ? others[rnd(others.length)] : null };
      });
      const moved = agents[rnd(4)], to = (where(before, moved) + 1 + rnd(2)) % 3;
      if (saves) await clients[0].openText('Ture', text);
      if (paused) await rig.pause(60);
      if (saves) await clients[0].save();
      for (const c of clients) c.puts.length = 0;
      await Promise.all([
        ...clients.map((c, i) => (drops[i].on ? c.onCard(drops[i].title, drops[i].on) : c.onBlank(drops[i].title, NAMES[drops[i].to].toLowerCase()))),
        sleep(wait).then(() => agent(move(moved, NAMES[to].toLowerCase(), index))),
      ]);
      if (paused) await rig.resume();
      const wanted = new Map([[moved, to]]);
      for (const [i, c] of clients.entries()) {
        // Nothing can be dragged while the other browser is seen to have a card open.
        if (!c.lifted()) continue;
        if (!await until(async () => c.puts.includes(200) || await c.banner.count() > 0, 15000)) error(`neither saved nor refused (${c.puts.join(' ')})`);
        await c.idle();
        if (c.puts.includes(200)) { landed++; wanted.set(drops[i].title, drops[i].to); } else refused++;
        if (c.puts.length > 1) retried++;
        if (c.puts.length > 2) error(`${c.puts.length} tries`);
        if (await c.banner.count()) await c.banner.locator('button').first().click({ timeout: 2000 }).catch(() => { /* it went away by itself */ });
      }
      const after = onDisk();
      for (const t of [...agents, ...users.flat(), ...still]) {
        const expected = wanted.get(t) ?? where(before, t);
        const times = Object.values(after).flat().filter(x => x === t).length;
        if (times !== 1) error(`${t} is there ${times} times`);
        else if (where(after, t) !== expected) error(`${t} is in ${NAMES[where(after, t)]}, not in ${NAMES[expected]}`);
      }
      const unmoved = (columns: Columns) => JSON.stringify(NAMES.map(n => columns[n].filter(t => !wanted.has(t))));
      if (unmoved(after) !== unmoved(before)) error('cards that nobody moved have a new order');
      if (saves && !read(rig.planPath).includes(text)) error('the saved text is gone');
      // The next round starts from a board that shows the file.
      for (const c of clients) if (!await until(() => showsTheFile(c), 12000)) error('the screen does not show the file');
    }
    eq(lost, [], `G: ${ROUNDS} rounds, no move or text is lost`);
    truthy(landed > refused && retried > 0, `G: most drops land, and some were tried again (${landed} landed, ${refused} refused, ${retried} tried again)`);
    console.log(`G: ${landed} landed, ${refused} refused, ${retried} tried again`);
    for (const c of clients) await c.ctx.close();
  }
  eq(errors, [], 'no errors on the page');
} finally {
  await browser.close();
  await rig.stop();
  cc.remove();
}
process.exit(finish());
