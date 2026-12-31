// Builds the website: plain HTML and CSS in build/site/.
//
//   node site/build.ts                          (npm run site)
//   python3 -m http.server -b 127.0.0.1 -d build/site 8080     to look at it
//
// What the board already has is taken from there: the colours from src/index.css, the icons from
// src/components/Icon.tsx, the logo from public/ and the fonts from the npm packages. The file and
// the board on the page are both made from coffee-timer.md, by the same parser as the real board.
//
// config.json turns two things on. Without umamiWebsiteId the pages have no script and load
// nothing from another server. With it, umamiRetention is needed too. Without sponsorUrl there is no sponsor link. The film gets its
// player when film/film.mp4 exists. Its length and the times beside the steps come from film/film.json,
// which tools/preview/film.ts writes together with the film.
//
// All links are relative, so that the site works both in a folder and on a domain. The exceptions are
// 404.html, which is shown at any address, and what must have a whole address: the picture for
// shared links, the sitemap, and what is for search engines and agents. They start with the url in config.json.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { FilmInfo } from '../tools/preview/film.ts';
import { parsePlan, type Card, type Column } from '../server/parser.ts';
import { assignedEntry } from '../src/lib/assigned.ts';
import en from '../src/i18n/en.json' with { type: 'json' };

const SITE = import.meta.dirname;
const ROOT = resolve(SITE, '..');
const read = (file: string) => readFileSync(join(ROOT, file), 'utf8');

export interface Config {
  /** Where the site is, with a / at the end. */
  url: string;
  umamiWebsiteId: string;
  /** How long Umami keeps the visits, as the privacy page says it: "two years". */
  umamiRetention: string;
  sponsorUrl: string;
  /** Bing and other search engines read KEY.txt before they accept a changed page (indexnow.org). The key is public. */
  indexNowKey: string;
  company: { name: string; legalName: string; city: string; orgNo: string; url: string; };
}
export const config: Config = JSON.parse(read('site/config.json'));
export const repo: string = JSON.parse(read('package.json')).repository.url.replace(/^git\+|\.git$/g, '');
export const planText = read('site/coffee-timer.md');
export const filmInfo: FilmInfo = JSON.parse(read('site/film/film.json'));

// Node does not read JSX.
registerHooks({
  load(url, context, next) {
    if (!url.endsWith('.tsx')) return next(url, context);
    const { outputText } = ts.transpileModule(readFileSync(fileURLToPath(url), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: 'module', source: outputText, shortCircuit: true };
  },
});
const { default: Icon, columnIconName } = await import(new URL('../src/components/Icon.tsx', import.meta.url).href);
const icon = (name: string, size: number): string => {
  const svg = renderToStaticMarkup(createElement(Icon, { name, size, className: 'icon' }));
  if (!svg) throw new Error(`src/components/Icon.tsx has no icon "${name}"`);
  return svg;
};

const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// Only for screen readers.
const spoken = (text: string) => `<span class="spoken">${escape(text)}</span>`;
const logo = read('public/logo-mark.svg').replace('<svg ', '<svg class="logo" aria-hidden="true" ').replace(/\s*\n\s*/g, '');

// ── The file and the board ──────────────────────────────────────────────────
const plan = parsePlan(planText);
const column = (id: string): Column => {
  const found = plan.columns.find(c => c.id === id);
  if (!found) throw new Error(`site/coffee-timer.md has no column ${id}`);
  return found;
};
// The card that is marked in both places, and the heading that the shown part of the file ends with.
const marked = column('backlog').cards[0];
const last = column('backlog').cards.find(c => c.isHeader);
if (!last) throw new Error('site/coffee-timer.md has no section heading in Backlog');

function filePane(): string {
  const lines = planText.split('\n');
  const start = lines.indexOf(`### ${marked.title}`);
  const end = lines.indexOf(`### ${last!.title}`);
  const markedEnd = lines.indexOf('', start);
  // A phone shows only the heading of the column and the marked card, without the last two fields.
  const wide = (i: number) => !(i >= lines.indexOf('## Backlog') && i < markedEnd) || /^- \*\*(Added|Id):/.test(lines[i]);
  const line = (i: number) => `<span class="line${wide(i) ? ' wide' : ''}">${escape(lines[i])}</span>`;
  const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => line(from + i)).join('');
  return `<figure class="pane file"><figcaption>PLAN.md</figcaption><pre>${range(0, start)}<span class="same-mark">${range(start, markedEnd)}</span>${range(markedEnd, end + 1)}</pre></figure>`;
}

const TYPES: Record<string, string> = en.type;

function cardHtml(card: Card): string {
  if (card.isHeader) return `<li class="section-heading">${escape(card.title)}</li>`;
  const type = card.type!.toLowerCase();
  const who = assignedEntry(card.assigned);
  const done = card.checklist.filter(item => item.done).length;
  const meta = [
    `<span class="badge ${type}">${escape(TYPES[type])}</span>`,
    who && `<span>${icon(who.icon, 13)}${spoken(`for ${card.assigned}`)}</span>`,
    card.size && `<span class="badge">${spoken('size ')}${escape(card.size)}</span>`,
    card.checklist.length && `<span class="count">${icon('check-square', 11)}${spoken('checklist ')}${done}/${card.checklist.length}</span>`,
    card.comments.length && `<span class="count">${icon('message-square', 11)}${spoken('comments ')}${card.comments.length}</span>`,
  ].filter(Boolean).join(' ');
  return `<li class="card value-${card.metadata.Value}${card === marked ? ' same-mark' : ''}"><div class="card-title">${escape(card.title)}</div><div class="meta">${meta}</div></li>`;
}

const count = (c: Column) => c.cards.filter(card => !card.isHeader).length;

function columnHtml(id: string, buttons: string[]): string {
  const c = column(id);
  return `<div class="column"><div class="column-head">${icon(columnIconName(id), 16)}<span class="column-name">${escape(c.name)}</span> <span class="pill">${count(c)}${spoken(' cards')}</span><span class="column-buttons" aria-hidden="true">${buttons.map(b => `<span>${icon(b, 14)}</span>`).join('')}</span></div><ul>${c.cards.map(cardHtml).join('')}</ul></div>`;
}

const collapsed = (id: string) => `<div>${icon(columnIconName(id), 16)}<span class="column-name">${escape(column(id).name)}</span> <span class="pill">${count(column(id))}${spoken(' cards')}</span></div>`;

function boardHtml(): string {
  const project = planText.split('\n')[0].replace(/^# /, '');
  return `<figure class="board"><figcaption class="spoken">The board for the project ${escape(project)}, with the same cards as the file</figcaption>
<div class="wide" aria-hidden="true"><div class="board-top">${logo}<span class="board-name">Wahssboard</span><span class="board-project">${escape(project)}${icon('chevron-down', 15)}</span></div>
<div class="toolbar"><span>${icon('pencil', 13)}changed · just now</span><span class="search">${icon('search', 13)}${escape(en.toolbar.searchPlaceholder)}</span><span class="tool">${icon('filter', 13)}${escape(en.toolbar.filter)}</span><span class="tool">${icon('archive', 13)}${escape(en.toolbar.archive)}</span></div></div>
<div class="columns" tabindex="0" role="region" aria-label="The columns of the board">${columnHtml('backlog', ['list', 'heading-plus', 'card-plus'])}${columnHtml('doing', ['heading-plus', 'card-plus'])}<div class="rail">${collapsed('review')}${collapsed('done')}</div></div></figure>`;
}

// ── The style sheet ─────────────────────────────────────────────────────────
function colours(): string {
  const css = read('src/index.css');
  const block = (selector: string) => {
    const body = css.split(`\n${selector} {\n`)[1]?.split('\n}')[0] ?? '';
    const values = body.match(/--[\w-]+:[^;]+;/g) ?? [];
    if (!body.includes('--ink-muted:')) throw new Error(`the colours are not found under ${selector} in src/index.css`);
    return values.join('');
  };
  const dark = block(':root[data-theme="dark"]');
  // .dark is for a terminal, which is dark in both themes.
  return `:root{${block(':root')}}\n@media(prefers-color-scheme:dark){:root{${dark}}}\n.dark{${dark}}\n`;
}

// Only the Latin letters, which is all that the pages have.
const FONTS = [
  { css: 'inter/opsz.css', file: 'inter-latin-opsz-normal.woff2' },
  { css: 'geist-mono/wght.css', file: 'geist-mono-latin-wght-normal.woff2' },
].map(f => ({ ...f, dir: join(ROOT, 'node_modules/@fontsource-variable') }));

function fontFaces(): string {
  return FONTS.map(({ dir, css, file }) => {
    const face = readFileSync(join(dir, css), 'utf8').match(/@font-face \{[^}]*\}/g)?.find(rule => rule.includes(`/${file})`));
    if (!face) throw new Error(`${css} has no rule for ${file}`);
    return face.replace('./files/', 'fonts/').replace('woff2-variations', 'woff2');
  }).join('\n');
}

// ── The pages ───────────────────────────────────────────────────────────────
const UMAMI_SCRIPT = 'https://cloud.umami.is/script.js';
const UMAMI_EVENTS = 'https://gateway.umami.is';
export const PAGES = ['index.html', 'privacy.html', 'accessibility.html', '404.html'];
/** The address of a page. */
export const address = (url: string, page: string) => url + page.replace(/^index\.html$/, '');

export interface Options { out: string; config: Config; film: string | null; }

/** Builds the site and returns what is not turned on yet. */
export function build({ out, config, film }: Options): string[] {
  const { url, umamiWebsiteId, umamiRetention, sponsorUrl, company } = config;
  if (!/^https:\/\/[^"<>\s]+\/$/.test(url)) throw new Error('site/config.json: url is not https://…/ with a / at the end');
  if (umamiWebsiteId && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(umamiWebsiteId)) throw new Error('site/config.json: umamiWebsiteId is not a UUID');
  if (umamiWebsiteId && !umamiRetention.trim()) throw new Error('site/config.json: umamiRetention is empty. The privacy page must say how long the visits are kept');
  if (sponsorUrl && !/^https:\/\/github\.com\/sponsors\/[\w-]+$/.test(sponsorUrl)) throw new Error('site/config.json: sponsorUrl is not https://github.com/sponsors/NAME');
  for (const [key, value] of Object.entries(company)) if (!value) throw new Error(`site/config.json: company.${key} is empty`);

  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, 'fonts'), { recursive: true });
  mkdirSync(join(out, 'film'));

  const alt = 'A frame from the film: a command in a terminal moves a card from Backlog to Doing on the board';
  const size = 'width="1920" height="1080"';
  const blocks: Record<string, string> = {
    file: filePane(),
    board: boardHtml(),
    logo,
    film: film
      ? `<div class="film"><video ${size} controls preload="none" playsinline poster="film/still.png" aria-label="The film. The same thing in words is below it."><source src="film/film.mp4" type="video/mp4"></video><button type="button" class="link-btn strong play" hidden><svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3.5v17l14-8.5z" fill="currentColor"/></svg>Play the film</button></div>`
      : `<div class="film"><img src="film/still.png" ${size} loading="lazy" alt="${alt}"></div>`,
    filmText: film
      ? `${filmInfo.seconds} seconds, no sound.`
      : 'The film is not ready yet. This is one frame of it, and what happens is in words below.',
    sponsor: sponsorUrl
      ? `<div><h2 class="item">Support the work</h2><p class="read">Sponsoring does not buy support or features.</p><a class="link-btn sponsor" href="${sponsorUrl}">Sponsor on GitHub</a></div>`
      : '',
  };
  const texts: Record<string, string> = {
    repo, url, host: new URL(url).host, year: read('LICENSE').match(/^Copyright \(c\) (\d{4})/m)![1], companyName: company.name, companyUrl: company.url, companyHost: new URL(company.url).host,
    legalName: company.legalName, city: company.city, orgNo: company.orgNo, umamiRetention,
  };

  // {{atAgent}} is where the scene "agent" begins.
  for (const { id, start } of filmInfo.scenes) texts[`at${id[0].toUpperCase()}${id.slice(1)}`] = `${Math.floor(start / 60)}:${String(Math.floor(start % 60)).padStart(2, '0')}`;

  for (const page of PAGES) {
    // `<!-- if umami -->…<!-- else -->…<!-- end -->`. Then the rest of the comments are taken away.
    const source = read(`site/${page}`);
    const about = (key: string) => {
      const value = source.match(new RegExp(`^<!-- ${key}: (.+) -->$`, 'm'))?.[1];
      if (!value) throw new Error(`site/${page} has no ${key}`);
      return value;
    };
    const content = source
      .replace(/<!-- if umami -->([\s\S]*?)<!-- else -->([\s\S]*?)<!-- end -->/g, (_, yes, no) => (umamiWebsiteId ? yes : no))
      .replace(/<!--[\s\S]*?-->\n?/g, '');
    const player = film && page === 'index.html';
    const scripts = [
      player && '<script defer src="film.js"></script>',
      // What follows a ? in an address is not counted.
      umamiWebsiteId && `<script defer src="${UMAMI_SCRIPT}" data-website-id="${umamiWebsiteId}" data-exclude-search="true"></script>`,
    ].filter(Boolean).join('\n');
    // GitHub Pages sends no headers of our own. `frame-ancestors` does not work in a <meta>.
    const sources = [player && "'self'", umamiWebsiteId && UMAMI_SCRIPT].filter(Boolean);
    const csp = [
      "default-src 'none'", "style-src 'self'", "font-src 'self'", "img-src 'self'",
      player && "media-src 'self'", sources.length && `script-src ${sources.join(' ')}`,
      umamiWebsiteId && `connect-src ${UMAMI_EVENTS}`, "base-uri 'none'", "form-action 'none'",
    ].filter(Boolean).join('; ');
    // For search engines: which address a page has, and on the front page what the program is.
    const found = page === '404.html' ? '<meta name="robots" content="noindex">' : [
      `<link rel="canonical" href="${escape(address(url, page))}">`,
      page === 'index.html' && '<link rel="alternate" type="text/plain" title="For AI agents" href="llms.txt">',
      page === 'index.html' && `<script type="application/ld+json">${JSON.stringify({
        '@context': 'https://schema.org', '@type': 'SoftwareApplication', name: 'Wahssboard', description: about('description'), url,
        image: `${url}share.png`, applicationCategory: 'DeveloperApplication', operatingSystem: 'macOS, Linux',
        offers: { '@type': 'Offer', price: '0', priceCurrency: 'EUR' }, license: `${repo}/blob/main/LICENSE`, sameAs: repo,
        author: { '@type': 'Organization', name: company.legalName, url: company.url },
      }).replace(/</g, '\\u003c')}</script>`,
    ].filter(Boolean).join('\n');
    const fill = (html: string, values: Record<string, string>) => html.replace(/\{\{(\w+)\}\}/g, (hole, name) => values[name] ?? hole);
    const values = { ...blocks, ...Object.fromEntries(Object.entries(texts).map(([k, v]) => [k, escape(v)])) };
    let html = fill(read('site/layout.html'), { ...values, csp, scripts, found, pageUrl: escape(address(url, page)), title: about('title'), description: about('description'), content: fill(content, values) });
    if (page === '404.html') html = html.replace(/(\s(?:href|src)=")(?!https:|#)/g, `$1${new URL(url).pathname}`);
    const hole = html.match(/\{\{\w+\}\}/);
    if (hole) throw new Error(`site/${page}: nothing fills ${hole[0]}`);
    writeFileSync(join(out, page), html);
  }

  const listed = PAGES.filter(page => page !== '404.html').map(page => `<url><loc>${escape(address(url, page))}</loc></url>`);
  writeFileSync(join(out, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${listed.join('\n')}\n</urlset>\n`);
  // For an agent that has only been given the address (https://llmstxt.org).
  const raw = `${repo.replace('https://github.com/', 'https://raw.githubusercontent.com/')}/main`;
  const llms = read('site/llms.txt').replace(/\{\{(\w+)\}\}/g, (hole, name) => ({ ...texts, raw } as Record<string, string>)[name] ?? hole);
  if (/\{\{\w+\}\}/.test(llms)) throw new Error('site/llms.txt: there is something that nothing fills');
  writeFileSync(join(out, 'llms.txt'), llms);
  writeFileSync(join(out, `${config.indexNowKey}.txt`), config.indexNowKey);
  writeFileSync(join(out, 'robots.txt'), `User-agent: *\nAllow: /\n\nSitemap: ${url}sitemap.xml\n`);
  writeFileSync(join(out, 'site.css'), [
    '/* Fonts: fonts/LICENSE.txt. Icons in the pages: icons-license.txt */', fontFaces(), colours(), read('site/site.css'),
  ].join('\n'));
  for (const { dir, css, file } of FONTS) cpSync(join(dir, css.split('/')[0], 'files', file), join(out, 'fonts', file));
  cpSync(join(ROOT, 'public/fonts-license.txt'), join(out, 'fonts/LICENSE.txt'));
  cpSync(join(ROOT, 'tools/package/lucide-license.txt'), join(out, 'icons-license.txt'));
  cpSync(join(ROOT, 'public/favicon.svg'), join(out, 'favicon.svg'));
  cpSync(join(SITE, 'share.png'), join(out, 'share.png'));
  cpSync(join(SITE, 'film/still.png'), join(out, 'film/still.png'));
  if (film) {
    cpSync(film, join(out, 'film/film.mp4'));
    cpSync(join(SITE, 'film.js'), join(out, 'film.js'));
  }
  return [
    !film && 'no film: site/film/film.mp4 is missing, so the page shows a still picture',
    !umamiWebsiteId && 'visits are not counted: umamiWebsiteId is empty in site/config.json',
    !sponsorUrl && 'no sponsor link: sponsorUrl is empty in site/config.json',
  ].filter(w => typeof w === 'string');
}

const filmFile = join(SITE, 'film/film.mp4');
export const film = existsSync(filmFile) ? filmFile : null;

if (import.meta.main) {
  const out = join(ROOT, 'build/site');
  for (const warning of build({ out, config, film })) console.warn(`! ${warning}`);
  console.log(`✓ ${out}`);
}
