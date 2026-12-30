// Builds the npm package: build/npm/ (the content) and build/wahssboard-X.Y.Z.tgz.
//
//   npm run package
//
// Node does not run .ts files under node_modules, so the package has server/, bin/ and
// the hooks for Claude Code as JavaScript (tsconfig.build.json). The board is built to build/npm/dist, and never to dist/,
// which a running server reads from.
//
// The content is compared with files.txt. One file too many stops the build just like one that
// is missing: a plan or a private setting must never go along because nobody excluded it.
//
// The package can be published, the repository cannot: its own package.json has `private: true`,
// so npm publish refuses there. Publish the .tgz. Writes only in build/, and uses no network.
import { execFileSync } from 'node:child_process';
import { appendFileSync, cpSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { build } from 'vite';
import { withCsp } from '../csp.ts';
import { PUBLIC_DOCS, publicDoc } from './public-docs.ts';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = join(ROOT, 'build', 'npm');
// react and dnd-kit are already bundled in dist/, so they are not installed.
const RUNTIME_DEPENDENCIES = ['@modelcontextprotocol/server', 'express', 'jose', 'zod'];
export const json = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
const run = (cmd: string, args: string[], cwd: string) => execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });

/** The files in the tarball, without npm's `package/` in front. */
export function filesIn(tarball: string): string[] {
  return run('tar', ['-tzf', tarball], ROOT).trim().split('\n').map(f => f.replace(/^package\//, ''));
}

// What ends up in dist/ without Vite seeing it as a bundled package: its own list
// (licenses.md) has only the modules in the script. Lucide is no dependency. Its license is
// copied from github.com/lucide-icons/lucide.
const BUNDLED = [
  { name: 'Lucide', license: 'ISC, MIT', what: 'The icons are copied from Lucide.', file: 'tools/package/lucide-license.txt' },
  { name: 'tailwindcss', license: 'MIT', what: 'The style sheet contains the base styles of Tailwind CSS.', file: 'node_modules/tailwindcss/LICENSE' },
  { name: 'vite', license: 'MIT', what: 'The script contains a small piece of code that Vite adds.', file: 'node_modules/vite/LICENSE.md' },
  { name: 'rolldown', license: 'MIT', what: 'The script contains the module helpers of Rolldown.', file: 'node_modules/rolldown/LICENSE' },
];

/** The first license in a file. Those of Vite and Rolldown go on with more than their own. */
export function firstLicense(file: string): string {
  const text = readFileSync(join(ROOT, file), 'utf8').split(/^# Licenses of bundled|^end of terms/m)[0].replace(/^[\s\S]*?(?=^(?:MIT|ISC) License$)/m, '').trim();
  if (!/^Copyright \(c\) /m.test(text) || !/THE SOFTWARE IS PROVIDED "AS IS"/.test(text)) throw new Error(`${file} is not a whole license text`);
  return text;
}

function writeLicenses(dist: string) {
  const parts = BUNDLED.map(({ name, license, what, file }) => {
    const text = firstLicense(file);
    const version = file.startsWith('node_modules/') ? ` - ${json(join(ROOT, 'node_modules', name, 'package.json')).version}` : '';
    return `\n## ${name}${version} (${license})\n\n${what}\n\n${text}\n`;
  });
  appendFileSync(join(dist, 'licenses.md'), parts.join(''));
}

// Vite leaves index.html as it is, with the comments. The scripts go through TypeScript, which
// can tell a comment from a string.
function withoutComments(html: string) {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/(<script>)([\s\S]*?)(<\/script>)/g, (_h, start, code, end) =>
      `${start}\n${ts.transpileModule(code, { compilerOptions: { removeComments: true, target: ts.ScriptTarget.ESNext } }).outputText}${end}`)
    .replace(/^\s*\n/gm, '');
}

/** The difference from the list in both directions. */
function compare(list: string[], actual: string[]) {
  const withoutHash = actual.map(f => f.replace(/^(dist\/assets\/.+)-[\w-]{8}(\.\w+)$/, '$1-HASH$2'));
  const count = (l: string[], f: string) => l.filter(x => x === f).length;
  const diff = (a: string[], b: string[]) => [...new Set(a)].filter(f => count(a, f) > count(b, f));
  return { extra: diff(withoutHash, list), missing: diff(list, withoutHash) };
}

/** Deletes the file that was built, and throws, unless it has exactly what the list says. */
export function requireListed(built: string, files: string[], listName: string) {
  const list = readFileSync(join(ROOT, 'tools', 'package', listName), 'utf8').split('\n').filter(r => r && !r.startsWith('#'));
  const { extra, missing } = compare(list, files);
  if (!extra.length && !missing.length) return;
  rmSync(built);
  throw new Error(`the package does not match tools/package/${listName}\n${extra.map(f => `  too many: ${f}\n`).join('')}${missing.map(f => `  missing: ${f}\n`).join('')}`);
}

/** server/ and bin/ as JavaScript, for the npm package and the extension for Claude Desktop. */
export function compile(outDir: string) {
  run(process.execPath, ['node_modules/typescript-7/bin/tsc', '-p', 'tsconfig.build.json', '--outDir', outDir], ROOT);
}

export async function buildPackage(): Promise<string> {
  const pkg = json(join(ROOT, 'package.json'));
  const lock = json(join(ROOT, 'package-lock.json')).packages;
  rmSync(join(ROOT, 'build', 'npm'), { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });

  compile(OUT);
  // Easier to find than in a folder that starts with a dot.
  renameSync(join(OUT, '.claude', 'hooks'), join(OUT, 'hooks'));
  rmSync(join(OUT, '.claude'), { recursive: true });
  await build({ root: ROOT, logLevel: 'warn', build: { outDir: join(OUT, 'dist'), emptyOutDir: true, license: { fileName: 'licenses.md' } } });
  writeLicenses(join(OUT, 'dist'));
  const page = join(OUT, 'dist', 'index.html');
  // The scripts have new text, so they need new hashes.
  writeFileSync(page, withCsp(withoutComments(readFileSync(page, 'utf8'))));
  for (const [from, to] of [
    [join(ROOT, 'skills'), 'skills'], [join(ROOT, 'LICENSE'), 'LICENSE'],
    ...PUBLIC_DOCS.map(name => [publicDoc(name), name]),
  ]) cpSync(from, join(OUT, to), { recursive: true });

  const { name, version, description, license, author, repository, homepage, bugs, engines } = pkg;
  writeFileSync(join(OUT, 'package.json'), JSON.stringify({
    name, version, description, license, author, repository, homepage, bugs, type: 'module', engines,
    bin: { wahss: 'bin/main.js' },
    files: ['bin', 'server', 'dist', 'skills', 'hooks', 'docs', 'CONTRIBUTING.md', 'SECURITY.md', 'npm-shrinkwrap.json'],
    dependencies: Object.fromEntries(RUNTIME_DEPENDENCIES.map(n => [n, lock[`node_modules/${n}`].version])),
  }, null, 2) + '\n');
  // The dependencies have the exact version that this repository tests: with ^ a newer SDK was
  // installed than the one tested. The shrinkwrap is meant to lock their own dependencies too,
  // but npm ignores it when a tarball is installed. Not tried from the registry. npm cuts the
  // lock file down to the dependencies above, without the network.
  cpSync(join(ROOT, 'package-lock.json'), join(OUT, 'npm-shrinkwrap.json'));
  run('npm', ['install', '--package-lock-only', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], OUT);

  const [{ filename }] = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', join(ROOT, 'build')], OUT));
  const tarball = join(ROOT, 'build', filename);
  requireListed(tarball, filesIn(tarball), 'files.txt');
  return tarball;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    console.log(await buildPackage());
  } catch (e) {
    console.error(`✗ package: ${(e as Error).message}`);
    process.exit(1);
  }
}
