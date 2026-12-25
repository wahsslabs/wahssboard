// Text in new cards is kept until it is saved or thrown away.
//
//   D1  a draft is offered and ignored, and another card is saved: the draft is still there
//   D2  Discard removes it, and only it
//   D3  two tabs write a new card each: the one that saves leaves the other's draft
//   D4  Restore takes the draft of a card that is still open in another tab: that tab keeps its
//       text and its draft
//   D5  while a new card waits for a commit its fields are closed, and what is on the screen is
//       what is saved; if the write fails they open again
//   D6  the write fails with the panel closed: the board tells it, also after a change of project
//   D7  random steps in two tabs: no text is lost

/* global localStorage, window */
import { readFileSync } from 'node:fs';
import type { Page, Route } from 'playwright';
import { startRig, loadChromium, eq, truthy, finish, sleep, until } from './rig.ts';
import sv from '../../src/i18n/sv.json' with { type: 'json' };

const plan = (name: string) => [`# ${name} – Plan`, '', '## Backlog', '', `### ${name} one`, 'Text.', '- **Type:** task', `- **Id:** ${name}-1`, '', '## Doing', '', '## Review', '', '## Done', ''].join('\n');
const rig = await startRig({ prefix: 'new-card-drafts', projectName: 'Photobook', planText: plan('Photobook'), extraProjects: [{ name: 'Stories', planText: plan('Stories') }] });
const chromium = await loadChromium();
const browser = await chromium.launch();
const pageErrors: string[] = [];
const onDisk = (title: string) => readFileSync(rig.planPath, 'utf8').includes(`### ${title}\n`);

const panel = (p: Page) => p.locator('[data-fidelity="panel"]'), title = (p: Page) => panel(p).locator('input').first();
const banner = (p: Page) => panel(p).locator('[data-fidelity="panel-banner-draft"]');
const context = () => browser.newContext({ viewport: { width: 1400, height: 900 } });
const tab = async (ctx: Awaited<ReturnType<typeof context>>) => {
  const p = await ctx.newPage();
  p.on('dialog', d => d.accept());
  p.on('pageerror', e => pageErrors.push(String(e)));
  await p.goto(`${rig.url}/#project=Photobook`);
  await p.locator('[data-fidelity="card"]').first().waitFor({ timeout: 15000 });
  return p;
};
const add = async (p: Page) => { await p.bringToFront(); await p.locator('[data-fidelity="col-action"]').first().click(); await panel(p).waitFor(); await sleep(150); };
const close = async (p: Page) => { await p.keyboard.press('Escape'); await until(async () => (await panel(p).count()) === 0, 3000); };
// The draft is written 400 ms after the last key.
const write = async (p: Page, text: string) => { await title(p).fill(text); await sleep(550); };
const send = async (p: Page) => { await title(p).press('ControlOrMeta+Enter'); await sleep(300); };
const project = async (p: Page, name: string) => { await p.evaluate(v => { window.location.hash = `#project=${v}`; }, name); await p.getByText(`${name} one`).first().waitFor({ timeout: 8000 }); await sleep(200); };
const press = (p: Page, name: string) => banner(p).getByRole('button', { name }).click();
const offered = async (p: Page) => { if (!(await banner(p).count())) return null; await press(p, sv.panel.restore); await sleep(150); return title(p).inputValue(); };
const stored = (p: Page) => p.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('wahss-draft:')).map(k => JSON.parse(localStorage[k]).title as string).sort());

try {
  {
    const ctx = await context(), p = await tab(ctx);
    await add(p); await write(p, 'Draft A');
    await project(p, 'Stories'); await project(p, 'Photobook');
    await add(p);
    eq(await banner(p).count(), 1, 'D1: the draft is offered');
    await write(p, 'Card B');
    eq(await stored(p), ['Card B', 'Draft A'], 'D1: writing another card leaves it');
    await send(p);
    truthy(await until(() => onDisk('Card B'), 8000), 'D1: the other card is saved');
    await until(async () => (await panel(p).count()) === 0, 5000);
    eq(await stored(p), ['Draft A'], 'D1: … with only its own draft gone');
    await add(p);
    eq(await offered(p), 'Draft A', 'D1: the ignored draft is offered again');
    await close(p);
    eq(await stored(p), [], 'D1: restored and then thrown away it is gone');

    await add(p); await write(p, 'One'); await project(p, 'Stories'); await project(p, 'Photobook');
    await add(p); await write(p, 'Two'); await project(p, 'Stories'); await project(p, 'Photobook');
    await add(p); await press(p, sv.panel.discard); await sleep(100);
    eq(await stored(p), ['One'], 'D2: Discard removes the latest draft, which was the one offered');
    await ctx.close();
  }

  {
    const ctx = await context(), p = await tab(ctx), q = await tab(ctx);
    await add(p); await write(p, 'Tab one');
    await add(q); await write(q, 'Tab two');
    eq(await stored(q), ['Tab one', 'Tab two'], 'D3: each tab has a draft of its own');
    await p.bringToFront(); await send(p);
    truthy(await until(() => onDisk('Tab one'), 8000), 'D3: the first tab saves');
    await sleep(500);
    eq(await stored(q), ['Tab two'], 'D3: the draft of the other tab is still there');
    await q.reload(); await q.locator('[data-fidelity="card"]').first().waitFor();
    await add(q);
    eq(await offered(q), 'Tab two', 'D3: … also after a reload');
    await close(q);

    await add(p); await write(p, 'Still open');
    await add(q);
    eq(await offered(q), 'Still open', 'D4: another tab is offered the text');
    await close(q);
    truthy(await until(async () => (await stored(p)).join() === 'Still open', 3000), 'D4: thrown away there, it is still a draft here');
    eq(await title(p).inputValue(), 'Still open', 'D4: … and still in the field');
    await ctx.close();
  }

  {
    const ctx = await context(), p = await tab(ctx);
    const editor = panel(p).locator('[data-fidelity="panel-body-editor"]');
    await rig.pause();
    await add(p); await write(p, 'Sent'); await send(p);
    truthy(await until(() => title(p).isDisabled(), 3000), 'D5: the title is closed while the card waits');
    eq([await editor.getAttribute('contenteditable'), await panel(p).locator('select').first().isDisabled()], ['false', true], 'D5: … and so are the text and the choices');
    eq(await panel(p).locator('[data-fidelity="panel-banner-pause"]').count(), 1, 'D5: … and the panel says what it waits for');
    await rig.resume();
    truthy(await until(() => onDisk('Sent'), 15000), 'D5: the card is saved');
    truthy(await until(async () => (await panel(p).count()) === 0 && (await stored(p)).length === 0, 5000), 'D5: the panel closes and leaves no draft');

    await p.route('**/api/cards/*', async r => { await sleep(700); await r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"disk full"}' }); });
    await add(p); await write(p, 'Fails'); await send(p);
    truthy(await title(p).isDisabled(), 'D5: closed while it is written');
    truthy(await until(async () => !(await title(p).isDisabled()), 5000), 'D5: the write fails and the fields open');
    eq(await title(p).inputValue(), 'Fails', 'D5: … with the text');
    truthy((await panel(p).innerText()).includes('disk full'), 'D5: … and the error');
    const main = () => p.locator('main').innerText();
    await send(p); await close(p);
    truthy(await until(async () => (await main()).includes(`${sv.error.create}: disk full`), 5000), 'D6: the panel is closed, and the board tells the error');
    await add(p);
    eq(await offered(p), 'Fails', 'D6: … and the text is offered');
    await send(p); await project(p, 'Stories');
    await sleep(1200);
    eq((await main()).includes('disk full'), false, 'D6: another project does not tell it');
    await project(p, 'Photobook');
    truthy(await until(async () => (await main()).includes(`${sv.error.create}: disk full`), 5000), 'D6: … but the card\'s own does when it is opened');
    await project(p, 'Stories'); await project(p, 'Photobook');
    await sleep(500);
    eq((await main()).includes('disk full'), false, 'D6: … once, not every time');
    await ctx.close();
  }

  let seed = 11, saved = 0;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647, pick = <T>(a: T[]): T => a[Math.floor(random() * a.length)];
  const lost: string[] = [], steps = Number(process.env.WAHSS_E2E_STEPS || 40);
  for (let run = 0; run < 3; run++) {
    const ctx = await context();
    type Form = { text: string | null; offer: string | null; sent: boolean };
    const tabs: { page: Page; name: string; form: Form | null; held: { route: Route; form: Form }[] }[] = [];
    for (let i = 0; i < 2; i++) {
      const t: (typeof tabs)[number] = { page: await tab(ctx), name: 'Photobook', form: null, held: [] };
      // Every new card waits until the test lets it land or fail.
      await t.page.route('**/api/cards/*', r => { if (r.request().method() === 'POST' && t.form) t.held.push({ route: r, form: t.form }); else void r.continue(); });
      tabs.push(t);
    }
    const kept = new Set<string>(), sequence: string[] = [];
    let n = 0;
    for (let k = 0; k < steps; k++) {
      const i = Math.floor(random() * 2), t = tabs[i], p = t.page, f = t.form;
      const possible = [
        ...(f ? [] : ['open', 'open', 'open']), ...(f && !f.sent ? ['write', 'write', 'write', 'close'] : []), ...(f?.text && !f.sent ? ['save', 'save'] : []),
        ...(f?.offer && !f.sent ? ['restore', 'restore', 'discard'] : []), ...(f?.sent ? ['leave'] : []), ...(t.held.length ? ['land', 'land', 'fail'] : []), 'project', 'reload',
      ];
      const op = pick(possible);
      sequence.push(`${i}:${op}`);
      await p.bringToFront();
      if (op === 'open') { await add(p); t.form = { text: null, offer: await banner(p).count() ? '?' : null, sent: false }; }
      else if (op === 'write') { const text = `r${run}n${++n}`; await write(p, text); if (f!.text) kept.delete(f!.text); f!.text = text; kept.add(text); }
      else if (op === 'save') { f!.sent = true; const before = t.held.length; await send(p); truthy(await until(() => t.held.length > before, 3000), `D7: setup, the card is sent (${sequence.join(' > ')})`); }
      else if (op === 'restore') { await press(p, sv.panel.restore); await sleep(550); f!.offer = null; f!.text = await title(p).inputValue(); }
      else if (op === 'discard') { const before = await stored(p); await press(p, sv.panel.discard); await sleep(150); const now = await stored(p); for (const text of before) if (!now.includes(text)) kept.delete(text); f!.offer = null; }
      else if (op === 'close') { if (f!.text) kept.delete(f!.text); await close(p); t.form = null; }
      else if (op === 'leave') { await close(p); t.form = null; }
      else if (op === 'land') {
        const h = t.held.shift()!, answer = await h.route.fetch();
        await h.route.fulfill({ response: answer });
        await sleep(500);
        // The other tab may have written since this one read the file: 409, and nothing is saved.
        if (!answer.ok()) h.form.sent = false;
        else { saved++; kept.delete(h.form.text!); if (t.form === h.form) t.form = null; }
      }
      else if (op === 'fail') { const h = t.held.shift()!; await h.route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"disk full"}' }); h.form.sent = false; await sleep(400); }
      else if (op === 'project') { t.name = t.name === 'Photobook' ? 'Stories' : 'Photobook'; await project(p, t.name); t.form = null; }
      else { t.form = null; for (const h of t.held.splice(0)) await h.route.abort().catch(() => {}); await p.reload(); await p.locator('[data-fidelity="card"]').first().waitFor({ timeout: 15000 }); }
      await sleep(100);
      const now = await stored(p);
      for (const text of kept) if (!now.includes(text)) { lost.push(`${text}, ${run}: ${sequence.join(' > ')}`); kept.delete(text); }
    }
    await ctx.close();
  }
  eq(lost, [], `D7: no text is lost in ${steps} random steps three times`);
  truthy(saved > 0, `D7: cards were saved on the way (${saved})`);
  eq(pageErrors, [], 'no page errors');
} catch (e) {
  truthy(false, `unexpected error: ${(e as Error).stack || e}`);
} finally {
  await browser.close();
  await rig.stop();
}
process.exit(finish());
