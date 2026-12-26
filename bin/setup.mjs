#!/usr/bin/env node
// Configures an APP with this package: pappai setup APP -- node …/bin/setup.mjs. With --print it only prints the manifest.
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { manifest } from '../src/manifest.mjs';

const root = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const value = manifest(root, process.execPath);
if (process.argv.includes('--print')) console.log(JSON.stringify(value, null, 2));
else if (!process.env.PAPPAI_SETUP) {
  console.error('Run it in a setup session: pappai setup APP -- node bin/setup.mjs, or print the manifest with --print');
  process.exitCode = 2;
} else {
  const r = spawnSync('pappai', ['--as', process.env.PAPPAI_SETUP, 'submit', JSON.stringify(value)], {stdio: 'inherit'});
  process.exitCode = r.status ?? 1;
}
