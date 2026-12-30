import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const root = dirname(require.resolve('prettier/package.json'));
const cli = join(root, require('prettier/package.json').bin);
const result = spawnSync(process.execPath, [cli, '--check', ...process.argv.slice(2)], { stdio: 'inherit' });
if (result.error) {
  throw result.error;
}
// Prettier uses 1 for formatting differences and 2 for execution errors.
if (result.status !== 0 && result.status !== 1) {
  process.exitCode = result.status ?? 2;
}
