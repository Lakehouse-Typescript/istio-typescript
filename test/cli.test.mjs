import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import test from 'node:test';

const input = readFileSync(new URL('../examples/reviews.yaml', import.meta.url), 'utf8');
const cli = (...args) =>
  spawnSync(process.execPath, ['dist/cli.js', ...args], { input, encoding: 'utf8', timeout: 5000 });
test('CLI outputs machine-readable snapshots, reports diagnostics and selects static or dynamic listeners', () => {
  const snapshot = JSON.parse(cli('compile', '-f', '-').stdout);
  assert.equal(snapshot.listeners.length, 1);
  assert.equal(JSON.parse(cli('analyze', '-f', 'examples').stdout).clusters, 3);
  const bound = JSON.parse(cli('bootstrap', '-f', '-', '--delta').stdout);
  assert.deepEqual(bound.static_resources.listeners, snapshot.listeners);
  assert.equal(bound.dynamic_resources.ads_config.api_type, 'DELTA_GRPC');
  assert(!bound.dynamic_resources.lds_config);
  assert(JSON.parse(cli('bootstrap').stdout).dynamic_resources.lds_config);
  for (const args of [
    ['analyze'],
    ['serve', '-f', '-', '--watch'],
    ['bootstrap', '--port', 'aaa'],
    ['unknown'],
  ]) {
    const result = cli(...args);
    assert.equal(result.status, 1);
    assert(result.stderr);
    assert.equal(result.stdout, '');
  }
});
test(
  'file watcher keeps the last version during invalid edits and follows atomic replacements',
  { timeout: 12000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'istio-cli-')),
      path = join(dir, 'mesh.yaml');
    writeFileSync(path, input);
    const child = spawn(process.execPath, ['dist/cli.js', 'serve', '-f', dir, '--port', '0', '--watch']);
    let logs = '';
    child.stderr.on('data', (chunk) => (logs += chunk));
    t.after(async () => {
      if (child.exitCode === null && !child.signalCode) {
        child.kill('SIGKILL');
        await once(child, 'exit');
      }
      rmSync(dir, { recursive: true, force: true });
    });
    async function waitFor(pattern) {
      for (let i = 0; i < 120 && !pattern.test(logs); i++) await delay(25);
      assert.match(logs, pattern);
    }
    await waitFor(/ADS listening/);
    writeFileSync(path, input.replace('subset: stable', 'subset: invalid'));
    await waitFor(/unknown subset/);
    assert.doesNotMatch(logs, /Published/);
    writeFileSync(path + '.tmp', input.replace('subset: stable', 'subset: canary'));
    renameSync(path + '.tmp', path);
    await waitFor(/Published/);
    child.kill('SIGTERM');
    const [code] = await once(child, 'exit');
    assert.equal(code, 0);
  },
);

test('CLI generates verified ADS bootstraps and rejects incomplete TLS settings', () => {
  const result = cli(
    'bootstrap',
    '--node-id',
    'blue',
    '--ads-server-name',
    'ads.test',
    '--ads-ca',
    'root.pem',
    '--ads-cert',
    'client.crt',
    '--ads-key',
    'client.key',
  );
  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(result.stdout);
  assert.equal(config.node.id, 'blue');
  const ctx = config.static_resources.clusters[0].transport_socket.typed_config;
  assert.equal(ctx.sni, 'ads.test');
  assert.equal(ctx.common_tls_context.validation_context.trusted_ca.filename, 'root.pem');
  assert.equal(ctx.common_tls_context.tls_certificates[0].private_key.filename, 'client.key');
  for (const args of [
    ['bootstrap', '--ads-cert', 'client.pem'],
    ['bootstrap', '--ads-server-name', 'ads.test'],
    ['serve', '--ads-ca', 'root.pem', '-f', '-'],
  ]) {
    assert.equal(cli(...args).status, 1);
  }
});
