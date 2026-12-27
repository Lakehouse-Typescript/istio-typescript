import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, get } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { EnvoyProxy, normalizeBootstrap } from 'envoy-typescript';
import { startControlPlane, bootstrap, compile, parseManifests, typeUrls } from '../dist/index.js';

const fixture = readFileSync(new URL('../examples/reviews.yaml', import.meta.url), 'utf8');
async function listen(handler) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}
async function request(port, path = '/', headers = {}) {
  return new Promise((resolve, reject) => {
    get(
      {
        host: '127.0.0.1',
        port,
        path,
        headers: { host: 'reviews.example.test:' + port, ...headers },
        agent: false,
        signal: AbortSignal.timeout(1000),
      },
      (res) => {
        let body = '';
        res.on('data', (b) => (body += b));
        res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
      },
    ).on('error', reject);
  });
}
async function until(fn, debug) {
  let failure;
  for (let i = 0; i < 120; i++) {
    try {
      await fn();
      return;
    } catch (e) {
      failure = e;
    }
    await delay(40);
  }
  throw Error(failure + '\n' + debug(), { cause: failure });
}

for (const native of [false, true])
  for (const delta of [false, true]) {
    test(
      (native ? 'Envoy' : 'envoy-typescript') + ' ' + (delta ? 'Delta' : 'SotW') + ' live traffic and reload',
      { skip: native && !process.env.ENVOY_BIN, timeout: 20000 },
      async (t) => {
        const backends = await Promise.all(
          ['stable', 'canary'].map((id) => listen((req, res) => res.end(id + ':' + req.url))),
        );
        t.after(() =>
          backends.forEach((server) => {
            server.closeAllConnections();
            server.close();
          }),
        );
        const probe = await listen();
        const port = probe.address().port;
        await new Promise((done) => probe.close(done));
        const input = fixture
          .replace('18080', port)
          .replace('18081', backends[0].address().port)
          .replace('18082', backends[1].address().port);
        const events = [];
        let logs = '';
        const debug = () => JSON.stringify(events) + '\n' + logs;
        const plane = await startControlPlane(input, { port: 0, onEvent: (event) => events.push(event) });
        t.after(() => plane.close());
        const config = bootstrap(plane.port, {
          delta,
          staticListeners: native ? undefined : compile(input).listeners,
        });
        if (native) {
          const child = spawn(process.env.ENVOY_BIN, [
            '--config-yaml',
            JSON.stringify(config),
            '--concurrency',
            '1',
            '--disable-hot-restart',
            '-l',
            'warning',
          ]);
          child.stderr.on('data', (data) => (logs += data));
          child.stdout.on('data', (data) => (logs += data));
          t.after(async () => {
            if (child.exitCode === null && !child.signalCode) {
              child.kill();
              await once(child, 'exit');
            }
          });
        } else {
          const proxy = new EnvoyProxy(normalizeBootstrap(config));
          t.after(() => proxy.stop());
          await proxy.start();
        }
        await until(async () => assert.equal((await request(port, '/books')).body, 'stable:/books'), debug);
        assert.equal((await request(port, '/health')).body, 'ready');
        const preview = await request(port, '/books', { 'x-preview': 'true' });
        assert.equal(preview.body, 'canary:/preview/books');
        assert.equal(preview.headers['x-version'], 'canary');
        assert.equal((await request(port, '/', { host: 'unknown.test' })).status, 404);
        const original = plane.version;
        assert.throws(() => plane.update(input.replace('subset: stable', 'subset: typo')), /unknown subset/);
        assert.equal(plane.version, original);
        assert.equal((await request(port)).body, 'stable:/');
        const next = input.replace('subset: stable', 'subset: canary');
        const version = plane.update(next);
        assert.notEqual(version, original);
        await until(async () => assert.equal((await request(port)).body, 'canary:/'), debug);
        assert.deepEqual(
          events.filter((e) => e.kind === 'sent' && e.version === version).map((e) => e.typeUrl),
          [typeUrls.routes],
        );
        plane.update(next.replace('version: v2', 'version: v3').replace('version: v1', 'version: v2'));
        await until(async () => assert.equal((await request(port)).body, 'stable:/'), debug);
        const affinity = parseManifests(input);
        affinity[1].spec.trafficPolicy = {
          loadBalancer: { consistentHash: { httpHeaderName: 'x-customer' } },
        };
        delete affinity[2].spec.http[2].route[0].destination.subset;
        const sticky = plane.update(affinity);
        await until(
          async () =>
            assert(
              events.some((e) => e.kind === 'ack' && e.typeUrl === typeUrls.routes && e.version === sticky),
            ),
          debug,
        );
        await until(
          async () =>
            assert(
              events.some((e) => e.kind === 'ack' && e.typeUrl === typeUrls.clusters && e.version === sticky),
            ),
          debug,
        );
        const routes = new Map();
        for (let i = 0; i < 64 && (i < 6 || new Set(routes.values()).size < 2); i++) {
          const id = 'customer-' + i;
          const res = await request(port, '/cart', { 'x-customer': id });
          assert.equal(res.status, 200, debug());
          routes.set(id, res.body);
        }
        assert.equal(new Set(routes.values()).size, 2, debug());
        for (const [id, body] of routes)
          assert.equal((await request(port, '/cart', { 'x-customer': id })).body, body, debug());
        assert.deepEqual(
          events.filter((e) => e.kind === 'nack'),
          [],
        );
        const acked = new Set(events.filter((e) => e.kind === 'ack').map((e) => e.typeUrl));
        for (const [name, url] of Object.entries(typeUrls))
          if (native || name !== 'listeners') assert(acked.has(url), debug());
      },
    );
  }

test(
  'native Envoy forwards TCP and replaces its upstream on a live EDS change',
  { skip: !process.env.ENVOY_BIN, timeout: 15000 },
  async (t) => {
    const { createServer, createConnection } = await import('node:net');
    const { parseManifests } = await import('../dist/index.js');
    const backends = [];
    for (const id of ['one', 'two']) {
      const server = createServer((socket) =>
        socket.once('data', (data) => socket.end(id + ':' + data)),
      ).listen(0, '127.0.0.1');
      await once(server, 'listening');
      backends.push(server);
      t.after(() => server.close());
    }
    const probe = await listen();
    const port = probe.address().port;
    await new Promise((done) => probe.close(done));
    const [entry] = parseManifests(fixture);
    entry.spec.ports = [{ name: 'tcp', number: port, protocol: 'TCP' }];
    entry.spec.endpoints = [{ address: '127.0.0.1', ports: { tcp: backends[0].address().port } }];
    const events = [];
    const plane = await startControlPlane([entry], { port: 0, onEvent: (e) => events.push(e) });
    t.after(() => plane.close());
    const child = spawn(process.env.ENVOY_BIN, [
      '--config-yaml',
      JSON.stringify(bootstrap(plane.port, { delta: true })),
      '--disable-hot-restart',
      '--concurrency',
      '1',
      '-l',
      'warning',
    ]);
    let logs = '';
    child.stderr.on('data', (b) => (logs += b));
    child.stdout.on('data', (b) => (logs += b));
    t.after(async () => {
      if (child.exitCode === null && !child.signalCode) {
        child.kill();
        await once(child, 'exit');
      }
    });
    async function exchange(expected) {
      const socket = createConnection({ host: '127.0.0.1', port });
      try {
        await once(socket, 'connect');
        socket.write('ping');
        const [data] = await once(socket, 'data', { signal: AbortSignal.timeout(500) });
        assert.equal(data.toString(), expected + ':ping');
      } finally {
        socket.destroy();
      }
    }
    const debug = () => logs + JSON.stringify(events);
    await until(() => exchange('one'), debug);
    entry.spec.endpoints[0].ports.tcp = backends[1].address().port;
    plane.update([entry]);
    await until(() => exchange('two'), debug);
    assert(!events.some((e) => e.kind === 'nack'), debug());
  },
);

test('Delta and SotW proxies apply and roll back the same route together', { timeout: 20000 }, async (t) => {
  const backends = await Promise.all(['stable', 'canary'].map((id) => listen((_req, res) => res.end(id))));
  const probes = await Promise.all([listen(), listen()]);
  t.after(() =>
    [...probes, ...backends].forEach((server) => {
      server.closeAllConnections();
      server.close();
    }),
  );
  const ports = probes.map((server) => server.address().port);
  const input = fixture
    .replace('18080', ports[0])
    .replace('18081', backends[0].address().port)
    .replace('18082', backends[1].address().port);
  const events = [];
  const plane = await startControlPlane(input, { port: 0, onEvent: (e) => events.push(e) });
  t.after(() => plane.close());
  const nodes = ['sotw', 'delta'];
  for (const [index, nodeId] of nodes.entries()) {
    // Both listeners use the same RDS resource, on distinct local ports.
    const staticListeners = structuredClone(compile(input).listeners);
    staticListeners[0].address.socket_address.port_value = ports[index];
    const config = bootstrap(plane.port, { nodeId, delta: index === 1, staticListeners });
    const proxy = new EnvoyProxy(normalizeBootstrap(config));
    t.after(() => proxy.stop());
    await new Promise((resolve) => probes[index].close(resolve));
    await proxy.start();
  }
  async function verify(expected, version) {
    await until(
      async () => {
        const responses = await Promise.all(ports.map((port) => request(port)));
        assert.deepEqual(
          responses.map((r) => r.body),
          [expected, expected],
        );
        for (const node of nodes)
          assert(
            events.some(
              (e) =>
                e.nodeId === node &&
                e.kind === 'ack' &&
                e.typeUrl === typeUrls.routes &&
                e.version === version,
            ),
          );
      },
      () => JSON.stringify(events),
    );
    assert(!events.some((e) => e.kind === 'nack'));
    events.length = 0;
  }
  const original = plane.version;
  await verify('stable', original);
  const canary = plane.update(input.replace('subset: stable', 'subset: canary'));
  await verify('canary', canary);
  assert.throws(() => plane.update(input.replace('subset: stable', 'subset: missing')), /unknown subset/);
  assert.equal(plane.version, canary);
  for (const port of ports) assert.equal((await request(port)).body, 'canary');
  assert.equal(plane.update(input), original);
  await verify('stable', original);
});

for (const delta of [false, true]) {
  test(`unnamed gateway routes work over ${delta ? 'Delta' : 'SotW'} ADS`, { timeout: 10000 }, async (t) => {
    const probe = await listen();
    const port = probe.address().port;
    await new Promise((done) => probe.close(done));
    const input = readFileSync(new URL('../examples/gateway/reviews.yaml', import.meta.url), 'utf8').replace(
      '18090',
      String(port),
    );
    const gateway = 'default/edge';
    const snapshot = compile(input, { gateway });
    for (const route of snapshot.routes[0].virtual_hosts[0].routes) {
      assert.equal(Object.hasOwn(route, 'name'), false);
    }
    const events = [];
    const plane = await startControlPlane(input, { port: 0, gateway, onEvent: (e) => events.push(e) });
    const config = bootstrap(plane.port, { delta, staticListeners: snapshot.listeners });
    const proxy = new EnvoyProxy(normalizeBootstrap(config));
    t.after(async () => {
      await proxy.stop();
      plane.close();
    });
    await proxy.start();
    await until(
      async () => {
        const health = await request(port, '/health', { host: 'reviews.example.test' });
        assert.equal(health.status, 200);
        assert.equal(health.body, 'ready');
      },
      () => JSON.stringify(events),
    );
    assert.equal((await request(port, '/admin', { host: 'reviews.example.test' })).status, 403);
    assert.deepEqual(
      events.filter((e) => e.kind === 'nack'),
      [],
    );
  });
}
