import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const cwd = mkdtempSync(join(tmpdir(), 'istio-consumer-'));
function run(cmd, args) {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8', timeout: 90000 });
}
try {
  const [pack] = JSON.parse(
    execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', cwd], {
      encoding: 'utf8',
    }),
  );
  const files = pack.files.map((file) => file.path);
  for (const name of [
    'LICENSE',
    'NOTICE',
    'README.md',
    'dist/index.js',
    'dist/index.d.ts',
    'dist/envoy.json',
    'dist/cli.js',
    'examples/reviews.yaml',
  ])
    assert(files.includes(name), name);
  assert(files.every((name) => !name.startsWith('test/') && !name.startsWith('src/')));
  writeFileSync(
    join(cwd, 'package.json'),
    JSON.stringify({ name: 'consumer', type: 'module', private: true }),
  );
  run('npm', ['install', join(cwd, pack.filename), '--prefer-offline', '--no-audit', '--no-fund']);
  const path = 'node_modules/istio-typescript/examples/reviews.yaml';
  const result = JSON.parse(run('node_modules/.bin/istio-typescript', ['analyze', '-f', path]));
  assert.equal(result.clusters, 3);
  writeFileSync(
    join(cwd, 'consumer.mts'),
    `
    import {compile, analyze, bootstrap, parseManifests, startControlPlane, type Snapshot, type ServerOptions} from 'istio-typescript';
    const input = ${JSON.stringify(readFileSync(join(cwd, path), 'utf8'))};
    const config: Snapshot = compile(parseManifests(input));
    const options: ServerOptions = {port:0};
    const server = await startControlPlane(input,options);
    try {
      if (server.version !== analyze(input).version) throw Error("version mismatch");
      if (!bootstrap(server.port,{staticListeners:config.listeners}).static_resources.listeners?.length) throw Error("listener missing");
    } finally {server.close()}
  `,
  );
  run(resolve('node_modules/.bin/tsc'), [
    '--strict',
    '--target',
    'es2022',
    '--module',
    'nodenext',
    'consumer.mts',
  ]);
  run(process.execPath, ['consumer.mjs']);
  console.log('Installed and verified ' + pack.filename + ' (' + pack.size + ' bytes)');
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
