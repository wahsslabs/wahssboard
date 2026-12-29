// Looks that can be measured: the contrast of the grey text, the icons, and the panel's box
// with unsaved text and locked rows.
//
//   U1  grey text and placeholders reach 4.5:1 against their background, light and dark
//   U2  every icon in index.html and the manifest exists and is an image of the stated size,
//       and the tab icon is an SVG with a PNG as fallback
//   U3  two unsaved texts are two boxes: a border, a surface of their own and space between
//       them
//   U4  a row locked while writing is paused: the message is in ink where the edit button
//       usually is, and the row does not respond to hover
//   U5  text in the accent colour, and text on it, reaches 4.5:1, light and dark: the pill that
//       says how many cards are shown, also on hover, and the save button. In the source, only the
//       logo has --accent as its colour, and no button has it behind its text
//
// WAHSS_E2E_WIDTH=390 runs the test at phone width with a touch screen.
// WAHSS_SCREENSHOTS=<folder> saves screenshots, light and dark.

/* global document, getComputedStyle, Image */
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { REPO, startRig, loadChromium, eq, truthy, finish, sleep, until, boxOf } from './rig.ts';
import sv from '../../src/i18n/sv.json' with { type: 'json' };

const WIDTH = Number(process.env.WAHSS_E2E_WIDTH || 1400);
const PHONE = WIDTH < 640;
const SCREENSHOTS = process.env.WAHSS_SCREENSHOTS || '';
if (SCREENSHOTS) mkdirSync(SCREENSHOTS, { recursive: true });
const PLAN = ['# Photobook – Plan', '', '## Backlog', '',
  '### Sharing', `- **Id:** ${randomUUID()}`, '',
  '### Share an album with a link', 'Anyone with the link sees the pictures without logging in.',
  '- [x] Create the link', '- [ ] Show how long it is valid', '- [ ] Turn it off early', '- [ ] Count the visits',
  '- **Type:** task', '- **Priority:** medium', '- **Planned:** 2026-08-18', `- **Id:** ${randomUUID()}`,
  '> - **2026-12-24 09:00 human:** The link must work in a text message.', '> - **2026-12-23 09:00 code:** The address is now 32 characters long.', '',
  '### Choose the cover picture by hand', '- **Type:** task', `- **Id:** ${randomUUID()}`, '',
  '## Doing', '', '### Print the album as a book', '- **Type:** story', '- **Size:** M', `- **Id:** ${randomUUID()}`, '',
  '## Review', '', '## Done', ''].join('\n');
const rig = await startRig({ prefix: 'appearance', projectName: 'Photobook', planText: PLAN });
const chromium = await loadChromium();
let browser = null;

try {
  browser = await chromium.launch();
  const ctx = await browser.newContext(PHONE ? { viewport: { width: WIDTH, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width: WIDTH, height: 900 } });
  const page = await ctx.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', e => pageErrors.push(String(e)));
  page.on('dialog', d => d.accept());
  const theme = async (t: 'light' | 'dark') => { await page.emulateMedia({ colorScheme: t }); await sleep(250); };
  const screenshot = async (name: string) => {
    if (!SCREENSHOTS) return;
    for (const t of ['light', 'dark'] as const) {
      await theme(t);
      await page.screenshot({ path: resolve(SCREENSHOTS, `${name}-${PHONE ? 'phone' : 'desktop'}-${t === 'dark' ? 'dark' : 'light'}.png`) });
    }
    await theme('light');
  };
  const panel = page.locator('[data-fidelity="panel"]');
  await page.goto(rig.url);
  await page.locator('[data-fidelity="card"]').first().waitFor({ timeout: 15000 });

  // U1. The lowest contrast among visible grey text and placeholders: the colour mixed with the
  // opacity of the element and its parents, against the background.
  const lowest = (rootSelector: string, kind: 'grey' | 'accent' = 'grey') => page.locator(rootSelector).evaluate((el, kind) => {
    const c = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    const rgba = (color: string) => { c.clearRect(0, 0, 1, 1); c.fillStyle = color; c.fillRect(0, 0, 1, 1); const [r, g, b, a] = c.getImageData(0, 0, 1, 1).data; return [r, g, b, a / 255]; };
    const over = (f: number[], b: number[], o = 1) => [0, 1, 2].map(i => f[i] * f[3] * o + b[i] * (1 - f[3] * o)).concat(1);
    const chain = (e: Element) => { const k = []; for (let n: Element | null = e; n; n = n.parentElement) k.push(n); return k.reverse(); };
    const bottom = (e: Element) => chain(e).reduce((b, n) => over(rgba(getComputedStyle(n).backgroundColor), b), [255, 255, 255, 1]);
    const lum = (f: number[]) => { const [r, g, b] = f.slice(0, 3).map(v => { const x = v / 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
    const ratio = (e: Element, color: string, extra = 1) => {
      const b = bottom(e), o = chain(e).reduce((s, n) => s * Number(getComputedStyle(n).opacity), extra);
      const [h, l] = [lum(over(rgba(color), b, o)), lum(b)].sort((x, y) => y - x);
      return (h + 0.05) / (l + 0.05);
    };
    const grey = getComputedStyle(document.documentElement).getPropertyValue('--ink-muted').trim();
    const greyRgb = rgba(grey).join();
    const accents = ['--accent', '--accent-strong'].map(n => rgba(getComputedStyle(document.documentElement).getPropertyValue(n).trim()).join());
    const isAccent = (color: string) => accents.includes(rgba(color).join());
    const isWanted = (e: Element, color: string) => kind === 'grey' ? rgba(color).join() === greyRgb : isAccent(color) || isAccent(getComputedStyle(e).backgroundColor);
    const out: [number, string][] = [];
    for (const e of el.querySelectorAll('*')) {
      if (!(e as HTMLElement).checkVisibility?.({ opacityProperty: true })) continue;
      const s = getComputedStyle(e);
      const own = [...e.childNodes].some(n => n.nodeType === 3 && n.textContent.trim());
      if (own && !e.closest(':disabled') && isWanted(e, s.color)) out.push([ratio(e, s.color), e.textContent.trim().slice(0, 30)]);
      if (kind === 'grey' && e.matches('input[placeholder], textarea[placeholder]')) {
        const p = getComputedStyle(e, '::placeholder');
        out.push([ratio(e, p.color, Number(p.opacity)), `placeholder: ${e.getAttribute('placeholder')}`]);
      }
    }
    return out.sort((a, b) => a[0] - b[0]).map(([k, t]) => [Math.round(k * 100) / 100, t]);
  }, kind);
  const contrast = async (where: string, rootSelector: string, minimum: number) => {
    for (const t of ['light', 'dark'] as const) {
      await theme(t);
      const l = await lowest(rootSelector);
      truthy(l.length >= minimum, `U1 ${where} ${t}: setup, ${l.length} grey texts were found`);
      eq(l.filter(([k]) => (k as number) < 4.5), [], `U1 ${where} ${t}: grey text reaches 4.5:1 (lowest ${l[0]})`);
    }
    await theme('light');
  };
  await contrast('the board', '#root', 4);
  const src = resolve(REPO, 'src');
  const weak = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter(f => /\.(tsx|css)$/.test(f)).flatMap(f =>
    readFileSync(join(src, f), 'utf8').split('\n').filter(l => /(?<![-\w])color: '?var\(--accent\)|(?<!hover:)text-\(--accent\)|bg-\(--accent\)[^/].*text-/.test(l)).map(l => `${f}: ${l.trim()}`)).sort();
  eq(weak, ["components/Logo.tsx: <svg viewBox=\"0 0 32 32\" width={size} height={size} aria-hidden=\"true\" className={`shrink-0 ${className}`} style={{ color: 'var(--accent)' }}>", 'index.css: .ph-header svg { flex-shrink: 0; margin-left: 10px; color: var(--accent); }'], 'U5: only the logo has --accent as its colour');
  const accent = async (where: string, rootSelector: string, text: string) => {
    for (const t of ['light', 'dark'] as const) {
      await theme(t);
      await sleep(250);
      const l = await lowest(rootSelector, 'accent');
      truthy(l.some(([, x]) => String(x).includes(text)), `U5 ${where} ${t}: setup, "${text}" was found (${JSON.stringify(l)})`);
      eq(l.filter(([k]) => (k as number) < 4.5), [], `U5 ${where} ${t}: accent text reaches 4.5:1 (lowest ${l[0]})`);
    }
    await theme('light');
  };
  if (!PHONE) {
    await page.getByPlaceholder(sv.toolbar.searchPlaceholder).fill('album');
    const pill = page.locator('[data-fidelity="filter-pill"]');
    await pill.waitFor();
    await accent('the pill', '#root', '2 av 3');
    await pill.hover();
    await accent('the pill on hover', '#root', '2 av 3');
    await screenshot('filtered');
    await page.getByPlaceholder(sv.toolbar.searchPlaceholder).fill('');
    await pill.waitFor({ state: 'detached' });
  }
  await screenshot('board');

  const links = await page.evaluate(() => [...document.querySelectorAll('link[rel="icon"], link[rel="apple-touch-icon"]')].map(l => ({ rel: l.getAttribute('rel'), type: l.getAttribute('type'), sizes: l.getAttribute('sizes'), href: l.getAttribute('href') })));
  eq(links.filter(l => l.rel === 'icon').map(l => l.type), ['image/svg+xml', 'image/png'], 'U2: the tab icon is an SVG, with a PNG as fallback');
  const manifestHref = await page.evaluate(() => document.querySelector('link[rel="manifest"]').getAttribute('href'));
  const manifest = await (await fetch(`${rig.url}/${manifestHref}`)).json();
  eq(manifest.icons.map((i: any) => [i.sizes, i.purpose]), [['192x192', 'any'], ['512x512', 'any'], ['192x192', 'maskable'], ['512x512', 'maskable']], 'U2: the manifest has maskable icons of its own');
  const allIcons = [...links.map(l => [l.href, l.rel === 'apple-touch-icon' ? '180x180' : l.sizes]), ...manifest.icons.map((i: any) => [i.src, i.sizes])];
  eq([...allIcons.map(([h]) => h), manifestHref].filter(h => !h.endsWith('?v=5')), [], 'U2: the same version on every address');
  for (const [href, expectedSize] of allIcons) {
    const size = await page.evaluate(src => new Promise(r => { const i = new Image(); i.onload = () => r(`${i.naturalWidth}x${i.naturalHeight}`); i.onerror = () => r('no image'); i.src = src; }), href);
    truthy(expectedSize === 'any' ? size !== 'no image' : size === expectedSize, `U2: ${href} is an image of ${expectedSize} (${size})`);
  }
  if (SCREENSHOTS && !PHONE) {
    const p = await ctx.newPage();
    await p.goto(rig.url);
    for (const t of ['light', 'dark'] as const) {
      await p.emulateMedia({ colorScheme: t });
      await p.evaluate(async dark => {
        const row = [16, 32].flatMap(n => [['favicon.svg', n], ['icon-192.png', n]]).concat([['apple-touch-icon.png', 96], ['icon-192.png', 96], ['icon-maskable-192.png', 96], ['logo.svg', 96]]);
        document.body.innerHTML = `<div style="position:fixed;inset:0;padding:12px;display:flex;gap:12px;align-items:center;height:96px;background:${dark ? '#202124' : '#fff'}">${row.map(([f, n]) => `<img src="${f}?v=5" width="${n}" height="${n}">`).join('')}</div>`;
        await Promise.all([...document.images].map(b => b.decode()));
      }, t === 'dark');
      await sleep(300);
      await p.screenshot({ path: resolve(SCREENSHOTS, `icons-${t === 'dark' ? 'dark' : 'light'}.png`), clip: { x: 0, y: 0, width: 580, height: 120 } });
    }
    await p.close();
  }

  await page.locator('[data-fidelity="card"]', { hasText: 'Share an album' }).first().click();
  await panel.waitFor();
  await sleep(500);
  await contrast('the panel', '[data-fidelity="panel"]', 4);
  await accent('the panel', '[data-fidelity="panel"]', sv.panel.save);
  const L = panel.locator('[data-testid="panel-checklist"]'), C = panel.locator('[data-testid="panel-comments"]');
  await screenshot('card-top');
  await L.scrollIntoViewIfNeeded();
  await C.locator('.comment').last().scrollIntoViewIfNeeded();
  await screenshot('card-checklist-comments');

  await page.route('**/api/cards/**', r => (r.request().method() === 'PATCH' ? r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"disk full"}' }) : r.continue()));
  await C.locator('[data-testid="panel-comment-new"]').fill('The link should stop working after a month.');
  await C.locator('[data-testid="panel-comment-add"]').click();
  await L.locator('[data-testid="panel-checklist-new"]').fill('Send a reminder');
  await L.locator('[data-testid="panel-checklist-add"]').click();
  const box = panel.locator('.row-orphan');
  truthy(await until(async () => (await box.count()) === 2, 5000), 'U3: setup, two unsaved texts');
  const r = await box.evaluateAll(els => els.map(e => { const s = getComputedStyle(e), b = e.getBoundingClientRect(); return { border: s.borderTopWidth + s.borderTopStyle, space: parseFloat(s.paddingTop), ownSurface: s.backgroundColor !== getComputedStyle(e.closest('.panel')).backgroundColor && s.backgroundColor !== 'rgba(0, 0, 0, 0)', top: b.top, bottom: b.bottom }; }));
  eq(r.map(x => [x.border, x.space >= 8, x.ownSurface]), [['1pxsolid', true, true], ['1pxsolid', true, true]], 'U3: each text has a border, space and a surface of its own');
  truthy(r[1].top - r[0].bottom >= 8, `U3: space between the boxes (${r[1].top - r[0].bottom} px)`);
  await contrast('the panel with boxes', '[data-fidelity="panel"]', 4);
  await box.first().scrollIntoViewIfNeeded();
  await screenshot('unsaved-text');
  await page.unroute('**/api/cards/**');
  while (await box.count()) await box.first().locator('[data-testid="row-orphan-discard"]').click();

  const editButton = async (row: any) => { const b = await boxOf(row.locator('.row-action').last()); return b.x + b.width; };
  const commentRight = await editButton(C.locator('.comment').first()), itemRight = await editButton(L.locator('.check-row').nth(1));
  await rig.pause();
  await C.getByRole('button', { name: sv.comments.edit }).first().click({ force: true });
  await C.locator('textarea[data-testid="panel-comment-edit"]').fill('The link must work in a text message and in an email.');
  await C.locator('[data-testid="panel-comment-save"]').click();
  await L.getByRole('button', { name: sv.panel.checklistEdit }).nth(1).click({ force: true });
  await L.locator('input[data-testid="panel-checklist-edit"]').fill('Show how many days it is valid');
  await page.keyboard.press('Enter');
  const commentWait = C.locator('.comment').first().locator('.row-wait'), itemWait = L.locator('.check-row').nth(1).locator('.row-wait');
  truthy(await until(async () => (await commentWait.count()) === 1 && (await itemWait.count()) === 1, 10000), 'U4: setup, two locked rows');
  for (const [name, l, right] of [['the comment', commentWait, commentRight], ['the item', itemWait, itemRight]] as const) {
    const [color, ink, h] = await l.evaluate(e => [getComputedStyle(e).color, getComputedStyle(e.closest('.panel')).color, e.getBoundingClientRect().right - parseFloat(getComputedStyle(e).paddingRight)]);
    eq(color, ink, `U4 ${name}: the message is in ink`);
    truthy(Math.abs((h as number) - right) <= 12, `U4 ${name}: the message ends where the edit and delete buttons usually end (${h}, ${right})`);
  }
  // The message is at the same height as the item's text, and the target is 44 px on a touch
  // screen.
  const middle = async (l: any) => l.evaluate(e => { const r = document.createRange(); r.selectNodeContents(e); const b = r.getClientRects()[0]; return b.top + b.height / 2; });
  const [textMiddle, waitMiddle] = [await middle(L.locator('.check-row').nth(1).locator('.check-label > span')), await middle(itemWait)];
  truthy(Math.abs(textMiddle - waitMiddle) <= 2, `U4 the item: the message and the text at the same height (${waitMiddle}, ${textMiddle})`);
  if (PHONE) truthy((await boxOf(L.locator('.check-label').nth(2))).height >= 44, 'U4: the item\'s target is at least 44 px on a touch screen');
  const tint = async (index: number) => { const row = L.locator('.check-row').nth(index); await row.hover({ position: { x: 60, y: 10 } }); await sleep(200); return row.evaluate(e => getComputedStyle(e).backgroundColor); };
  if (!PHONE) {
    truthy((await tint(2)) !== 'rgba(0, 0, 0, 0)', 'U4: setup, an ordinary row is tinted on hover');
    eq(await tint(1), 'rgba(0, 0, 0, 0)', 'U4 the item: a locked row is not tinted');
    eq(await L.locator('.check-row').nth(1).locator('.check-label').evaluate(e => getComputedStyle(e).cursor), 'default', 'U4 the item: ...and does not look clickable');
  }
  await C.locator('.comment').first().scrollIntoViewIfNeeded();
  await screenshot('locked-rows');
  await rig.resume();
  truthy(await until(async () => (await panel.locator('.row-wait').count()) === 0, 15000), 'U4: the rows are unlocked when the pause ends');
  eq(pageErrors, [], 'no page errors');
} finally {
  if (browser) await browser.close();
  await rig.stop();
}
process.exit(finish());
