// The card panel can be made large, in the middle of the screen, and small again.
//
//   P1  the first time the card opens at the side; the button makes the panel 960 px wide in
//       the middle, with 24 px above and below, and the text to the left of the fields
//   P2  the next card, and the same one after a reload, opens in the size that was chosen last
//   P3  the change touches nothing that is being written, in both directions: the same elements,
//       focus, caret, selection, undo history, draft, row fields and the card's lock
//   P4  with the keyboard only: focus stays on the button, whose name says what it does; the
//       order of Tab is the same in both sizes
//   P5  Move, Archive and Delete are in the footer when the panel is large, do not scroll with
//       the text, and are the same elements: focus stays on them
//   P6  a click on the backdrop, Escape, the question about unsaved text and the Move menu
//       work as at the side; a double click on the button does not close the panel
//   P7  the clash banner is on top, over both columns, and can be answered
//   P8  a window narrower than 1024 px and a phone always have the panel as before, without the
//       button; the large panel comes back when the window grows
//   P9  a new card: the same size, the fields to the right, and nothing in the footer to move
//   P10 the size works for the open page when the browser stores nothing
//   P11 a Markdown card: the text being edited survives
//   P12 a long text ends 14 px above the footer; the size of the card is chosen in the panel and
//       is in the file, also for a new card; on a phone the five fields are in two rows

/* global document, window, localStorage, Storage -- page.evaluate callbacks run in the browser */
import { readFileSync, writeFileSync } from 'node:fs';
import type { BrowserContextOptions, Page } from 'playwright';
import { startRig, loadChromium, eq, truthy, finish, sleep, until, boxOf, codeCopy } from './rig.ts';
import sv from '../../src/i18n/sv.json' with { type: 'json' };

const long = Array.from({ length: 60 }, (_, i) => `Line ${i}, long enough to need two rows at the side`).join('<br>');
const card = (name: string, text: string) => [`### Card ${name}`, text, '- **Type:** task', `- **Id:** size-${name}`, '- **Checklist:**', '  - [ ] first item', '> - **2026-12-24 09:00 code:** A comment', ''];
const PLAN = ['# Photobook – Plan', '', '## Backlog', '', ...card('one', 'Some text.'), ...card('two', 'Other text.'), ...card('long', long),
  '### Card markdown', 'line one', '', '- [ ] an item', 'line four', '- **Type:** task', '- **Id:** size-markdown', '', '## Doing', '', '## Review', '', '## Done', ''].join('\n');

const code = codeCopy('panel-size');
const rig = await startRig({ prefix: 'panel-size', projectName: 'Photobook', planText: PLAN, serverPath: code.serverPath });
const chromium = await loadChromium();
const browser = await chromium.launch();
const pageErrors: string[] = [];

const SIDE = { width: 1440, height: 900 };
const panel = (p: Page) => p.locator('[data-fidelity="panel"]');
const toggle = (p: Page) => panel(p).locator('[data-fidelity="panel-size"]');
const title = (p: Page) => panel(p).locator('[data-fidelity="panel-field-input"]');
const editor = (p: Page) => panel(p).locator('[data-fidelity="panel-body-editor"]');
const move = (p: Page) => panel(p).locator('[data-fidelity="panel-move"]');
const open = async (p: Page, name: string) => { await p.locator('[data-fidelity="card"]', { hasText: `Card ${name}` }).first().click(); await panel(p).waitFor(); };
const gone = (p: Page) => until(async () => (await panel(p).count()) === 0, 10000);
const close = async (p: Page) => { await p.keyboard.press('Escape'); await gone(p); };
const isLarge = async (p: Page) => (await boxOf(panel(p))).width === 960;
const stored = (p: Page) => p.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith('wahss-draft:')).map(([, v]) => JSON.parse(v as string).title ?? null));
// The dialogs of the page, answered with `answer`.
const asked: string[] = [];
let answer = true;
const newPage = async (options: BrowserContextOptions = {}, blocked = false) => {
  const ctx = await browser.newContext({ viewport: SIDE, ...options });
  if (blocked) await ctx.addInitScript(() => { Storage.prototype.setItem = Storage.prototype.getItem = () => { throw new Error('blocked'); }; });
  const p = await ctx.newPage();
  p.on('dialog', d => { asked.push(d.message()); void (answer ? d.accept() : d.dismiss()); });
  p.on('pageerror', e => pageErrors.push(String(e)));
  await p.goto(`${rig.url}/#project=Photobook`);
  await p.locator('[data-fidelity="card"]').first().waitFor({ timeout: 30000 });
  return p;
};

try {
  const p = await newPage();
  await open(p, 'one');
  {
    const side = await boxOf(panel(p));
    eq([side.x, side.y, side.width, side.height], [1040, 0, 400, 900], 'P1: the first time the panel is at the side');
    eq([await toggle(p).getAttribute('aria-label'), await toggle(p).getAttribute('title')], [sv.panel.enlarge, sv.panel.enlarge], 'P1: the button says that it enlarges');
    await toggle(p).click();
    const big = await boxOf(panel(p));
    eq([big.x, big.y, big.width, big.height], [240, 24, 960, 852], 'P1: large, in the middle, 24 px above and below');
    eq(await toggle(p).getAttribute('aria-label'), sv.panel.shrink, 'P1: the button says that it shrinks');
    const [t, e, value, comments] = [await boxOf(title(p)), await boxOf(editor(p)), await boxOf(panel(p).locator('select').first()), await boxOf(panel(p).locator('[data-testid="panel-comments"]'))];
    eq([t.x, e.x, t.width, e.width], [257, 257, 534, 534], 'P1: the title and the text are to the left');
    eq([value.x, comments.x, comments.width], [815, 815, 368], 'P1: the fields and the comments are to the right, 368 px');
    eq(await panel(p).locator('.body').evaluate(b => b.scrollHeight - b.clientHeight), 0, 'P1: a short card fills the panel without a scroll bar');
    const foot = await boxOf(panel(p).locator('footer'));
    eq(Math.round(foot.y - (e.y + e.height)), 14, 'P1: the text goes all the way down');

    await close(p);
    await open(p, 'two');
    eq(await isLarge(p), true, 'P2: the next card is large');
    await close(p);
    await p.reload();
    await open(p, 'one');
    eq(await isLarge(p), true, 'P2: … also after a reload');
    await toggle(p).click(); await close(p); await p.reload(); await open(p, 'one');
    eq(await isLarge(p), false, 'P2: … and at the side when that was chosen last');
  }

  for (const to of ['large', 'side']) {
    // P3 starts at the side and the second round starts large.
    eq(await isLarge(p), to === 'side', `P3: setup, not ${to} yet`);
    const lock = JSON.stringify((await rig.locks()).locks.map((l: { lockId: string }) => l.lockId));
    truthy(lock.length > 4, 'P3: setup, the card is locked');
    const comment = panel(p).locator('[data-testid="panel-comment-new"]'), item = panel(p).locator('[data-testid="panel-checklist-new"]');
    await comment.fill(`comment ${to}`); await item.fill(`item ${to}`);
    // Every element is marked, so that one that is made anew shows.
    await panel(p).evaluate((el, mark) => el.querySelectorAll('*').forEach(x => { if (!x.closest('[data-fidelity="panel-size"]')) (x as any).mark = mark; }), to);

    await title(p).click(); await title(p).press('ControlOrMeta+a'); await p.keyboard.type(`Title ${to}`);
    await title(p).evaluate((el: HTMLInputElement) => el.setSelectionRange(2, 5, 'backward'));
    await toggle(p).click();
    eq(await isLarge(p), to === 'large', `P3: the panel is ${to}`);
    eq(await title(p).evaluate((el: HTMLInputElement) => [document.activeElement === el, el.value, el.selectionStart, el.selectionEnd, el.selectionDirection]),
      [true, `Title ${to}`, 2, 5, 'backward'], `P3 ${to}: focus, text and selection in the title`);
    eq(await panel(p).evaluate((el, mark) => [...el.querySelectorAll('*')].filter(x => !x.closest('[data-fidelity="panel-size"]') && (x as any).mark !== mark).map(x => x.outerHTML.slice(0, 80)), to), [], `P3 ${to}: every element is the same one`);
    eq([await comment.inputValue(), await item.inputValue()], [`comment ${to}`, `item ${to}`], `P3 ${to}: the started comment and item`);
    truthy(await until(async () => (await stored(p)).includes(`Title ${to}`), 10000), `P3 ${to}: the draft has the title`);

    // The editor: written, the caret in the middle, changed size, written on, undone.
    await toggle(p).click();
    await editor(p).click(); await editor(p).press('ControlOrMeta+a'); await p.keyboard.type('alpha omega');
    for (let i = 0; i < 5; i++) await p.keyboard.press('ArrowLeft');
    await toggle(p).click();
    eq(await editor(p).evaluate(el => [document.activeElement === el, window.getSelection()!.anchorOffset]), [true, 6], `P3 ${to}: focus and the caret in the text`);
    await p.keyboard.type('X');
    eq(await editor(p).innerText(), 'alpha Xomega', `P3 ${to}: the next key lands at the caret`);
    await p.keyboard.press('ControlOrMeta+z');
    const once = await editor(p).innerText();
    for (let i = 0; i < 12 && (await editor(p).innerText()).includes('alpha'); i++) await p.keyboard.press('ControlOrMeta+z');
    truthy(once !== 'alpha Xomega' && !(await editor(p).innerText()).includes('alpha'), `P3 ${to}: undo goes back to before the change of size (${once})`);
    await p.keyboard.press('ControlOrMeta+Shift+z');
    truthy((await editor(p).innerText()).includes('a'), `P3 ${to}: … and redo works`);
    eq(JSON.stringify((await rig.locks()).locks.map((l: { lockId: string }) => l.lockId)), lock, `P3 ${to}: the lock is the same`);
  }
  await close(p);
  truthy(!readFileSync(rig.planPath, 'utf8').includes('Title '), 'P3: nothing is written to the file');

  {
    const inFile = (name: string) => readFileSync(rig.planPath, 'utf8').split('### ').find(c => c.startsWith(name)) ?? '';
    const size = (q: Page) => panel(q).getByLabel('Storlek', { exact: true });
    await open(p, 'long');
    if (!await isLarge(p)) await toggle(p).click();
    await panel(p).locator('.body').evaluate(b => { b.scrollTop = b.scrollHeight; });
    const [text, foot] = [await boxOf(editor(p)), await boxOf(panel(p).locator('footer'))];
    eq(Math.round(foot.y - (text.y + text.height)), 14, 'P12: a long text has room below it');
    eq(await size(p).locator('option').allTextContents(), ['– ingen –', 'XS', 'S', 'M', 'L', 'XL'], 'P12: the sizes');
    await size(p).selectOption('L');
    await panel(p).getByRole('button', { name: 'Spara', exact: true }).click();
    truthy(await until(() => inFile('Card long').includes('- **Size:** L'), 10000), 'P12: the size is in the file');
    await gone(p);
    await open(p, 'long');
    eq(await size(p).inputValue(), 'L', 'P12: and in the panel');
    if (await isLarge(p)) await toggle(p).click();
    await size(p).selectOption('');
    await panel(p).getByRole('button', { name: 'Spara', exact: true }).click();
    truthy(await until(() => !inFile('Card long').includes('Size'), 10000), 'P12: none removes the line');
    await gone(p);
    truthy(await until(async () => (await rig.locks()).locks.length === 0, 10000), 'P12: no card is locked');
    const phone = await newPage({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });
    await open(phone, 'one');
    const boxes = await panel(phone).locator('.panel-fields select, .panel-fields input').evaluateAll(l => l.map(e => { const b = e.getBoundingClientRect(); return [Math.round(b.top), b.right <= 375 && b.width >= 100]; }));
    eq([new Set(boxes.map(b => b[0])).size, boxes.length, boxes.every(b => b[1])], [2, 5, true], 'P12: five fields in two rows on a phone, all inside it');
    await close(phone);
    truthy(await until(async () => (await rig.locks()).locks.length === 0, 10000), 'P12: and its lock is gone');
    await phone.context().close();
  }

  {
    // A long text, whose lines move when its width changes: the caret in the middle is still seen.
    await open(p, 'long');
    await editor(p).focus();
    await editor(p).evaluate(el => { const line = [...el.childNodes].find(n => n.textContent!.startsWith('Line 40'))!; window.getSelection()!.setBaseAndExtent(line, 6, line, 6); });
    await p.keyboard.type('X');
    for (const to of ['large', 'side']) {
      await toggle(p).click();
      const seen = () => panel(p).locator('.body').evaluate(b => { const c = window.getSelection()!.getRangeAt(0).getBoundingClientRect(), v = b.getBoundingClientRect(); return c.height > 0 && c.top >= v.top && c.bottom <= v.bottom; });
      eq(await seen(), true, `P3 ${to}: the caret in a long text is seen`);
    }
    // On an empty line the browser gives the caret no place of its own.
    for (const at of [30, 50]) {
      await editor(p).evaluate((el, n) => {
        const line = [...el.childNodes].find(x => x.textContent!.startsWith(`Line ${n}`))!;
        line.before(document.createElement('br'));
        const empty = line.previousSibling!;
        (el as any).empty = empty;
        window.getSelection()!.collapse(el, [...el.childNodes].indexOf(empty as ChildNode));
        (empty as HTMLElement).scrollIntoView({ block: 'center' });
      }, at);
      for (const to of ['large', 'side']) {
        await toggle(p).click();
        eq(await editor(p).evaluate(el => { const c = (el as any).empty.getBoundingClientRect(), v = el.closest('.body')!.getBoundingClientRect(); return c.top >= v.top && c.bottom <= v.bottom; }), true, `P3 ${to}: the caret on an empty line is seen (${at})`);
      }
    }

    // P4. The order of Tab, from the title until it goes round to the header.
    const order = async () => {
      await title(p).focus();
      const out: string[] = [];
      for (let i = 0; i < 60; i++) {
        await p.keyboard.press('Tab');
        const at = await p.evaluate(() => { const e = document.activeElement as HTMLElement; return e.closest('[data-fidelity="panel"]') && !e.closest('header') ? `${e.tagName} ${e.getAttribute('aria-label') || e.textContent!.slice(0, 20)}` : null; });
        if (at === null) break;
        out.push(at);
      }
      return out;
    };
    const small = await order();
    await toggle(p).focus();
    await p.keyboard.press('Enter');
    eq([await isLarge(p), await toggle(p).evaluate(el => document.activeElement === el), await toggle(p).getAttribute('aria-label')], [true, true, sv.panel.shrink], 'P4: Enter on the button enlarges, and focus stays');
    const big = await order();
    truthy(small.length > 12, `P4: setup, Tab passes the panel (${small.length})`);
    eq(big, small, 'P4: Tab goes the same way in both sizes');
    eq(big.slice(-5).map(x => x.split(' ').pop()), [sv.move.button, sv.panel.archive, sv.panel.delete, sv.common.cancel, sv.panel.save], 'P4: … and ends with the footer from left to right');
    eq(await panel(p).evaluate(el => [el.tagName, el.getAttribute('role'), el.getAttribute('aria-label')]), ['ASIDE', 'dialog', `${sv.common.edit}: Card long`], 'P4: the large panel is the same dialog');

    // P5.
    const foot = await boxOf(panel(p).locator('footer')), before = await boxOf(move(p));
    truthy(before.y > foot.y && before.y + before.height < foot.y + foot.height && before.x === 257, `P5: Move is in the footer to the left (${JSON.stringify(before)})`);
    await panel(p).locator('.body').evaluate(b => { b.scrollTop = b.scrollTop > 0 ? 0 : 200; });
    eq(await boxOf(move(p)), before, 'P5: … and does not scroll');
    await move(p).focus();
    await move(p).evaluate(el => { (el as any).same = true; });
    await toggle(p).click();
    eq(await move(p).evaluate(el => [(el as any).same, document.activeElement === el]), [true, true], 'P5: at the side it is the same button, with focus');
    const inBody = await move(p).evaluate(el => { const b = el.closest('.body')!; b.scrollTop = b.scrollHeight; const r = el.getBoundingClientRect(), v = b.getBoundingClientRect(); return r.bottom <= v.bottom; });
    eq(inBody, true, 'P5: … last in the scrolling part, as before');
    await toggle(p).click();
    eq(await move(p).evaluate(el => document.activeElement === el), true, 'P5: … and large again it still has focus');

    // P6. The Move menu, over the footer.
    await move(p).press('Enter');
    const menu = p.locator('.section-move-menu');
    await menu.waitFor();
    const m = await boxOf(menu);
    truthy(m.y + m.height <= before.y && m.y >= 0, `P6: the menu opens upwards (${JSON.stringify(m)})`);
    await panel(p).locator('.body').evaluate(b => new Promise(r => { b.addEventListener('scroll', () => setTimeout(r, 0), { once: true }); b.scrollTop = b.scrollTop > 0 ? 0 : 200; }));
    eq(await menu.count(), 1, 'P6: … and stays when the text scrolls, since its button does');
    await p.keyboard.press('Escape');
    eq([await menu.count(), await panel(p).count()], [0, 1], 'P6: Escape closes the menu and not the panel');
    await move(p).press('Enter'); await menu.waitFor();
    await toggle(p).focus(); await p.keyboard.press('Enter');
    eq([await menu.count(), await isLarge(p)], [0, false], 'P6: a change of size with the keyboard closes the menu');
    await p.keyboard.press('Enter');
    asked.length = 0; answer = false;
    await p.keyboard.press('Escape');
    eq([asked.length, await panel(p).count()], [1, 1], 'P6: Escape asks about unsaved text, and No keeps the panel');
    await p.mouse.click(100, 450);
    eq([asked.length, await panel(p).count(), await isLarge(p)], [2, 1, true], 'P6: … and so does a click on the backdrop');
    await panel(p).click({ position: { x: 2, y: 400 } });
    eq([asked.length, await panel(p).count()], [2, 1], 'P6: a click inside the edge does nothing');
    answer = true;
    await p.mouse.click(100, 450);
    truthy(await gone(p), 'P6: Yes closes it');

    await open(p, 'two');
    for (const now of [false, true]) {
      if ((await isLarge(p)) !== now) await toggle(p).click();
      await toggle(p).dblclick();
      await sleep(200);
      eq(await panel(p).count(), 1, `P6: a double click on the button does not close the panel (${now ? 'large' : 'side'})`);
    }
    if (!(await isLarge(p))) await toggle(p).click();
    await p.mouse.click(100, 450);
    truthy(await gone(p), 'P6: a single click on the backdrop closes it at once');
  }

  {
    await open(p, 'two');
    await title(p).fill('Mine');
    writeFileSync(rig.planPath, readFileSync(rig.planPath, 'utf8').replace('### Card two', '### Theirs'));
    const banner = panel(p).locator('[data-fidelity="panel-banner-conflict"]');
    await banner.waitFor({ timeout: 30000 });
    const b = await boxOf(banner), t = await boxOf(title(p));
    eq([b.x, b.width, b.y < t.y], [257, 926, true], 'P7: the clash banner is over both columns, on top');
    await toggle(p).click(); await toggle(p).click();
    eq([await banner.count(), await title(p).inputValue()], [1, 'Mine'], 'P7: it stays when the size changes');
    await banner.getByRole('button', { name: sv.panel.keepMine }).click();
    truthy(await until(() => readFileSync(rig.planPath, 'utf8').includes('### Mine\n'), 15000), 'P7: "Keep mine" saves');
    await gone(p);
  }

  {
    await open(p, 'one');
    await title(p).fill('Unsaved');
    await p.setViewportSize({ width: 1023, height: 800 });
    const box = await boxOf(panel(p));
    eq([box.x, box.y, box.width, box.height], [623, 0, 400, 800], 'P8: at 1023 px the panel is at the side');
    eq([await toggle(p).isVisible(), await title(p).inputValue()], [false, 'Unsaved'], 'P8: … without the button, with the text');
    await p.setViewportSize({ width: 1024, height: 768 });
    const big = await boxOf(panel(p));
    eq([big.x, big.y, big.width, big.height, await toggle(p).isVisible()], [32, 24, 960, 720, true], 'P8: at 1024 px it is large again');
    await p.setViewportSize(SIDE);
    await close(p);
    const phone = await newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    await phone.evaluate(() => localStorage.setItem('wahssboard.panelSize', 'large'));
    await phone.reload();
    await open(phone, 'one');
    const whole = await boxOf(panel(phone));
    eq([whole.x, whole.y, whole.width, whole.height, await toggle(phone).isVisible()], [0, 0, 390, 844, false], 'P8: on a phone the panel fills the screen, also when large is stored');
    truthy((await boxOf(move(phone))).x === 16, 'P8: … with Move in its place');
    await close(phone);
    await phone.context().close();
  }

  {
    await p.locator('[data-fidelity="col-action"]').first().click();
    await panel(p).waitFor();
    eq([await isLarge(p), await title(p).evaluate(el => document.activeElement === el)], [true, true], 'P9: a new card is large, with focus in the title');
    const e = await boxOf(editor(p)), date = await boxOf(panel(p).locator('#planned-date')), foot = await boxOf(panel(p).locator('footer'));
    eq([e.x, date.x > 815, Math.round(foot.y - e.y - e.height)], [257, true, 14], 'P9: the text to the left, the fields to the right');
    eq([await move(p).count(), await panel(p).locator('.panel-side').isVisible()], [0, false], 'P9: nothing else');
    await title(p).fill('New in the large panel'); await editor(p).click(); await p.keyboard.type('With text');
    await toggle(p).click();
    eq([await title(p).inputValue(), await editor(p).innerText()], ['New in the large panel', 'With text'], 'P9: the text survives the change');
    await p.keyboard.press('ControlOrMeta+Enter');
    truthy(await until(() => readFileSync(rig.planPath, 'utf8').includes('### New in the large panel\n'), 15000), 'P9: the card is created');
    await gone(p);
    await p.context().close();
  }

  {
    const q = await newPage({}, true);
    await open(q, 'one');
    eq(await isLarge(q), false, 'P10: without storage the panel is at the side');
    await toggle(q).click();
    eq(await isLarge(q), true, 'P10: … and can be enlarged');
    await close(q); await open(q, 'long');
    eq(await isLarge(q), true, 'P10: … also for the next card');
    await close(q);
    await q.context().close();
  }

  {
    const q = await newPage();
    await open(q, 'markdown');
    await panel(q).locator('[data-testid="panel-markdown-edit"]').click();
    const field = panel(q).locator('[data-testid="panel-markdown-field"]');
    await field.fill(`${await field.inputValue()}\nmore`);
    await field.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(3, 3));
    for (const to of ['large', 'side']) {
      await toggle(q).click();
      eq(await field.evaluate((el: HTMLTextAreaElement) => [document.activeElement === el, el.value.endsWith('\nmore'), el.selectionStart]), [true, true, 3], `P11 ${to}: the Markdown text, focus and caret`);
      if (to === 'large') {
        eq(await panel(q).locator('.body').evaluate(b => b.scrollHeight - b.clientHeight), 0, 'P11: no scroll bar');
        const f = await boxOf(field), foot = await boxOf(panel(q).locator('footer'));
        truthy(foot.y - f.y - f.height < 60, `P11: the field fills the panel (${foot.y - f.y - f.height})`);
      }
    }
    // A text higher than the panel, with the caret in the middle, on a line and on an empty one.
    const rows = Array.from({ length: 80 }, (_, i) => (i === 50 ? '' : `Row ${i}, long enough to need two rows when the panel is at the side`));
    await field.fill(rows.join('\n'));
    for (const at of [30, 50]) {
      const place = rows.slice(0, at).join('\n').length + 1;
      // Typing scrolls the caret into view.
      await field.evaluate((el: HTMLTextAreaElement, n) => el.setSelectionRange(n, n), place);
      await q.keyboard.type('x'); await q.keyboard.press('Backspace');
      for (const to of ['large', 'side']) {
        await toggle(q).click();
        const before = await panel(q).locator('.body').evaluate(b => b.scrollTop);
        // The browser itself scrolls to the caret on a key, if it is not already seen.
        await q.keyboard.type('x'); await q.keyboard.press('Backspace');
        const moved = Math.abs(await panel(q).locator('.body').evaluate(b => b.scrollTop) - before);
        truthy(moved < 5, `P11 ${to}: the caret in a high Markdown field is seen (row ${at}, moved ${moved})`);
      }
    }
    await close(q);
    await q.context().close();
  }
  eq(pageErrors, [], 'no page errors');
} catch (e) {
  truthy(false, `unexpected error: ${(e as Error).stack || e}`);
} finally {
  await browser.close();
  await rig.stop();
  code.remove();
}
process.exit(finish());
