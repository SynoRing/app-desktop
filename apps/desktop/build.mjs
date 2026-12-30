// Puts together what the installed app consists of, in ./app, for electron-builder to pack
// (electron-builder.yml): the main process as one file with its libraries inside, the preload script, and the
// built page. Nothing in there needs node_modules, so the packer has no dependencies to collect.
//
// The version is APP_VERSION when set (the release workflow takes it from the tag), otherwise the version in
// the workspace's package.json.
import { build } from 'esbuild';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, 'app');
const page = path.join(here, '../web/dist');
const workspace = JSON.parse(readFileSync(path.join(here, '../../package.json'), 'utf8'));
const version = (process.env.APP_VERSION || workspace.version).replace(/^v/, '');

if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`Not a version: ${version}`);
if (!existsSync(path.join(page, 'index.html'))) throw new Error('Build the page first: pnpm --filter @synoring/web build');

rmSync(out, { recursive: true, force: true });
mkdirSync(out);
await build({
  entryPoints: [path.join(here, 'main.mjs')],
  outfile: path.join(out, 'main.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['electron'],
  legalComments: 'none',
});
cpSync(path.join(here, 'preload.cjs'), path.join(out, 'preload.cjs'));
cpSync(page, path.join(out, 'web'), { recursive: true });
writeFileSync(
  path.join(out, 'package.json'),
  `${JSON.stringify({ name: 'syno-ring', productName: 'Syno Ring', version, description: 'Syno Ring companion app', author: 'Syno Labs', main: 'main.cjs' }, null, 2)}\n`,
);
console.log(`Syno Ring ${version} is ready to pack in ${path.relative(process.cwd(), out)}`);
