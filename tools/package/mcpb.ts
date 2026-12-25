// Builds the extension for Claude Desktop: build/mcpb/ (the content) and
// build/wahssboard-X.Y.Z.mcpb.
//
//   npm run mcpb
//
// It has the same JavaScript as the npm package (compile in build.ts) and the dependencies in the
// version that package-lock.json has, but only the files that the MCP server loads: they are found
// by following the imports from bin/wahss-mcp.js. The content is compared with mcpb-files.txt, so
// a new import stops the build until somebody has added it there.
//
// Two builds of the same source on the same computer are the same file, byte for byte.
//
// Writes only in build/. The program that packs is fetched from npm the first time.
import { execFileSync } from 'node:child_process';
import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { ROOT, compile, json, requireListed } from './build.ts';
import { thirdPartyLicenses } from './mcpb-licenses.ts';

const COMPILED = join(ROOT, 'build', 'mcpb-js');
const OUT = join(ROOT, 'build', 'mcpb');
const MODULES = join(ROOT, 'node_modules');
const PACKER = '@anthropic-ai/mcpb@2.1.2';

/** Runs the program of the MCPB project. Its output is shown only when it fails. */
export function packer(...args: string[]) {
  try {
    execFileSync('npx', ['--yes', '--prefer-offline', PACKER, ...args], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    throw new Error(`mcpb ${args[0]} failed\n${e.stdout ?? ''}${e.stderr ?? e.message}`);
  }
}

// The file that Node takes for `import`: the first condition that fits, in the order of the package.
function target(entry: any): string | undefined {
  if (typeof entry === 'string') return entry;
  for (const [condition, value] of Object.entries(entry ?? {})) {
    const found = ['node', 'import', 'default'].includes(condition) && target(value);
    if (found) return found;
  }
}

// From the syntax tree: ts.preProcessFile is shorter, but misses `export * as name from`.
function importsIn(file: string): string[] {
  const names: string[] = [];
  const visit = (node: ts.Node) => {
    let from: ts.Node | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) from = node.moduleSpecifier;
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      from = node.arguments[0];
      if (!ts.isStringLiteralLike(from)) throw new Error(`${relative(ROOT, file)} has an import() whose file cannot be read from the code`);
    }
    if (from && ts.isStringLiteralLike(from)) names.push(from.text);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest));
  return names;
}

/** Every file that `entry` loads, also with import() later on. */
function filesLoadedBy(entry: string): string[] {
  const found = new Set<string>();
  const queue = [entry];
  for (let file = queue.pop(); file; file = queue.pop()) {
    if (found.has(file)) continue;
    found.add(file);
    for (const name of importsIn(file)) {
      if (isBuiltin(name)) continue;
      if (name.startsWith('.')) { queue.push(join(dirname(file), name)); continue; }
      const parts = name.split('/');
      const dir = join(MODULES, ...parts.splice(0, name.startsWith('@') ? 2 : 1));
      const path = target(json(join(dir, 'package.json')).exports?.[['.', ...parts].join('/')]);
      if (!path) throw new Error(`cannot find "${name}", which ${relative(ROOT, file)} imports`);
      queue.push(join(dir, path));
    }
  }
  return [...found];
}

/** Puts the content in build/mcpb/, before it is packed. */
export function stage(lock = json(join(ROOT, 'package-lock.json')).packages): string {
  for (const dir of [COMPILED, OUT]) rmSync(dir, { recursive: true, force: true });
  compile(COMPILED);
  const copy = (from: string, to: string) => {
    cpSync(from, join(OUT, to), { recursive: true });
  };
  const packages = new Set<string>();
  const loaded = filesLoadedBy(join(COMPILED, 'bin', 'wahss-mcp.js'));
  for (const file of loaded) {
    if (!file.startsWith(MODULES)) { copy(file, relative(COMPILED, file)); continue; }
    const path = relative(MODULES, file);
    copy(file, join('node_modules', path));
    packages.add(path.split('/').slice(0, path.startsWith('@') ? 2 : 1).join('/'));
  }
  for (const name of packages) {
    const { version } = json(join(MODULES, name, 'package.json'));
    const locked = lock[`node_modules/${name}`]?.version;
    if (version !== locked) throw new Error(`node_modules has ${name} ${version}, and package-lock.json has ${locked}. Run npm ci`);
    for (const file of ['package.json', 'LICENSE']) copy(join(MODULES, name, file), join('node_modules', name, file));
  }
  writeFileSync(join(OUT, 'third-party-licenses.txt'), thirdPartyLicenses(loaded));
  copy(join(ROOT, 'skills'), 'skills');
  copy(join(ROOT, 'LICENSE'), 'LICENSE');
  copy(join(ROOT, 'public', 'icon-512.png'), 'icon.png');

  const { version, repository, homepage, bugs, engines } = json(join(ROOT, 'package.json'));
  const write = (name: string, content: object) => writeFileSync(join(OUT, name), JSON.stringify(content, null, 2) + '\n');
  // The MCP server reads its version here, and Node that the files are modules.
  write('package.json', { name: 'wahssboard-desktop', version, private: true, license: 'MIT', type: 'module' });
  write('manifest.json', {
    ...json(join(ROOT, 'mcpb', 'manifest.json')),
    version, license: 'MIT', repository, homepage, support: bugs,
    // Claude Desktop uses its own Node if it is new enough, and otherwise one on the computer.
    compatibility: { runtimes: { node: engines.node } },
  });
  return OUT;
}

/**
 * The names of the files in a zip. Sets the time of each to 1980-01-01, the first one that the
 * format has: the packer writes the time of the build.
 */
function clearTimes(zip: Buffer): string[] {
  const names: string[] = [];
  const end = zip.lastIndexOf('PK\x05\x06', undefined, 'latin1');
  let at = zip.readUInt32LE(end + 16);
  for (let left = zip.readUInt16LE(end + 10); left > 0; left--) {
    const [name, extra, comment] = [28, 30, 32].map(n => zip.readUInt16LE(at + n));
    names.push(zip.toString('utf8', at + 46, at + 46 + name));
    zip.writeUInt32LE(0x00210000, at + 12);
    zip.writeUInt32LE(0x00210000, zip.readUInt32LE(at + 42) + 10);
    at += 46 + name + extra + comment;
  }
  return names;
}

/** Packs the folder, and requires that the file has what mcpb-files.txt lists. */
export function pack(dir: string): string {
  const { version } = json(join(dir, 'manifest.json'));
  const file = join(ROOT, 'build', `wahssboard-${version}.mcpb`);
  rmSync(file, { force: true });
  packer('pack', dir, file);
  const zip = readFileSync(file);
  requireListed(file, clearTimes(zip), 'mcpb-files.txt');
  writeFileSync(file, zip);
  return file;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    console.log(pack(stage()));
  } catch (e) {
    console.error(`✗ mcpb: ${(e as Error).message}`);
    process.exit(1);
  }
}
