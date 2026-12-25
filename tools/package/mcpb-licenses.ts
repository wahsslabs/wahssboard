// The licenses of the code that other projects have put in the files of our dependencies. The
// MCP SDK has whole packages baked into its files, and does not bring their licenses.
//
// Where the same version is installed the text is read from node_modules. The others are in
// licenses/, copied word for word from the address in `source`.
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { ROOT, firstLicense, json } from './build.ts';

interface Part { name: string; version?: string; license: string; what: string; source?: string; }

const SDK = 'In files of @modelcontextprotocol/server.';
/** Found by the marks that the bundler of the SDK leaves. Another version stops the build. */
const BAKED_IN: Part[] = [
  { name: 'ajv', version: '8.18.0', license: 'MIT', what: SDK, source: 'https://github.com/ajv-validator/ajv/blob/v8.18.0/LICENSE' },
  { name: 'ajv-formats', version: '3.0.1', license: 'MIT', what: SDK, source: 'https://github.com/ajv-validator/ajv-formats/blob/v3.0.1/LICENSE' },
  { name: 'content-type', version: '1.0.5', license: 'MIT', what: SDK },
  { name: 'fast-deep-equal', version: '3.1.3', license: 'MIT', what: SDK },
  { name: 'fast-uri', version: '3.1.8', license: 'BSD-3-Clause', what: SDK, source: 'https://github.com/fastify/fast-uri/blob/v3.1.8/LICENSE' },
  { name: 'rolldown', license: 'MIT', what: `${SDK} The module helpers of the bundler. The files do not say which version.` },
  { name: 'json-schema-traverse', version: '1.0.0', license: 'MIT', what: SDK, source: 'https://github.com/epoberezkin/json-schema-traverse/blob/v1.0.0/LICENSE' },
];
/** Named in a comment only, so a new one is not found by the build. */
const ADAPTED: Part[] = [
  { name: 'mapOnSchema', license: 'Apache-2.0', what: 'zod has a pattern from it in v4/core/visit.js. The whole license is in node_modules/@modelcontextprotocol/server/LICENSE.', source: 'https://gist.github.com/jaens/7e15ae1984bb338c86eb5e452dee3010' },
  { name: 'valibot', license: 'MIT', what: 'zod has a function from it in v4/core/schemas.js.', source: 'https://github.com/fabian-hiller/valibot/blob/main/LICENSE.md' },
];

function licenseText({ name, version, source }: Part): string {
  if (source) return readFileSync(join(ROOT, 'tools', 'package', 'licenses', `${name}.txt`), 'utf8');
  if (!version) return firstLicense(`node_modules/${name}/LICENSE`);
  const dir = join(ROOT, 'node_modules', name);
  const installed = json(join(dir, 'package.json')).version;
  if (installed !== version) throw new Error(`the license of ${name} ${version} is read from node_modules, which has ${installed}`);
  return readFileSync(join(dir, 'LICENSE'), 'utf8');
}

/** The content of third-party-licenses.txt. Throws unless BAKED_IN is what the files have. */
export function thirdPartyLicenses(files: string[]): string {
  const found = new Set<string>();
  for (const file of files) {
    for (const [mark] of readFileSync(file, 'utf8').matchAll(/^\s*\/\/\s*#region\b.*$/gm)) {
      // The SDK's own code.
      if (/#region (\.\.\/core-internal\/)?src\/[^\s]+$/.test(mark) && !mark.includes('node_modules')) continue;
      if (/#region rolldown:runtime$/.test(mark)) { found.add('rolldown'); continue; }
      // //#region ../../node_modules/.pnpm/ajv@8.18.0/node_modules/ajv/dist/core.js
      const version = /\/\.pnpm\/@?[^/@]+@([^/_(]+)/.exec(mark)?.[1];
      const name = /.*\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(mark)?.[1];
      if (!name || !version) throw new Error(`cannot read which package this is, in ${relative(ROOT, file)}: ${mark.trim()}`);
      found.add(`${name} ${version}`);
    }
  }
  const listed = BAKED_IN.map(p => (p.version ? `${p.name} ${p.version}` : p.name));
  const missing = [...found].filter(p => !listed.includes(p));
  const extra = listed.filter(p => !found.has(p));
  if (missing.length || extra.length) {
    throw new Error(`the packages baked into the dependencies do not match tools/package/mcpb-licenses.ts\n${missing.map(p => `  no license for: ${p}\n`).join('')}${extra.map(p => `  not in the files: ${p}\n`).join('')}`);
  }
  return 'Code from these projects is in the files under node_modules/, and its license is not there.\n'
    + 'The packages themselves have a LICENSE file each.\n'
    + [...BAKED_IN, ...ADAPTED].map(p => `\n${'='.repeat(72)}\n${p.name}${p.version ? ` ${p.version}` : ''} (${p.license})\n${p.what}\n${p.source ? `Source: ${p.source}\n` : ''}\n${licenseText(p).trim()}\n`).join('');
}
