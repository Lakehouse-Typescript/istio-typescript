import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { startApiServer } from 'kubernetes-typescript/server';
import { MemoryObjectStore } from 'kubernetes-typescript/storage';
import { compile, watchKubernetes } from '../dist/index.js';

test(
  'discovers newly created and removed EndpointSlices from the Kubernetes API',
  { timeout: 15000 },
  async (t) => {
    const bearerToken = randomUUID();
    const server = await startApiServer({
      shutdownGracePeriodMs: 100,
      port: 0,
      host: '127.0.0.1',
      advertiseAddress: '127.0.0.1',
      store: new MemoryObjectStore(),
      bearerToken,
    });
    const url = 'http://127.0.0.1:' + server.address.port;
    const client = (path, init) =>
      fetch(path, {
        ...init,
        headers: { authorization: 'Bearer ' + bearerToken, 'content-type': 'application/json' },
      });
    let watcher;
    t.after(async () => {
      await watcher?.close();
      await server.close();
    });
    async function change(path, body) {
      const response = await client(url + path, {
        method: body ? 'POST' : 'DELETE',
        body: JSON.stringify(body),
      });
      assert(response.ok, await response.text());
    }
    const slicePath = '/apis/discovery.k8s.io/v1/namespaces/default/endpointslices';
    await change('/api/v1/namespaces/default/services', {
      kind: 'Service',
      apiVersion: 'v1',
      metadata: { name: 'metrics' },
      spec: { ports: [{ name: 'statsd', port: 8125, protocol: 'UDP' }] },
    });
    await change('/api/v1/namespaces/default/services', {
      kind: 'Service',
      apiVersion: 'v1',
      metadata: { name: 'catalog' },
      spec: { ports: [{ name: 'http', port: 8080, targetPort: 9000 }] },
    });
    const counts = [],
      errors = [];
    watcher = await watchKubernetes(
      { url, fetch: client, kinds: ['Service', 'Pod', 'EndpointSlice'], onError: (e) => errors.push(e) },
      (resources) => {
        const { endpoints, warnings } = compile(resources);
        assert(warnings.some((warning) => warning.includes('metrics') && warning.includes('UDP')));
        const assignment = endpoints.find((e) =>
          e.cluster_name.endsWith('catalog.default.svc.cluster.local'),
        );
        counts.push(assignment.endpoints[0]?.lb_endpoints.length ?? 0);
      },
    );
    assert.deepEqual(counts, [0]);
    await change(slicePath, {
      kind: 'EndpointSlice',
      apiVersion: 'discovery.k8s.io/v1',
      metadata: { name: 'catalog-a', labels: { 'kubernetes.io/service-name': 'catalog' } },
      addressType: 'IPv4',
      ports: [{ name: 'http', port: 9000, protocol: 'TCP' }],
      endpoints: [{ addresses: ['10.2.0.5'], conditions: { ready: true } }],
    });
    for (let i = 0; i < 100 && counts.at(-1) !== 1; i++) await delay(30);
    assert.deepEqual(errors, []);
    assert.equal(counts.at(-1), 1);
    const listed = await Promise.all(
      ['/api/v1/namespaces/default/services', slicePath].map(async (path) =>
        (await client(url + path)).json(),
      ),
    );
    const fromList = compile(listed).endpoints.find((e) =>
      e.cluster_name.endsWith('catalog.default.svc.cluster.local'),
    );
    assert.deepEqual(fromList.endpoints[0].lb_endpoints[0].endpoint.address.socket_address, {
      address: '10.2.0.5',
      port_value: 9000,
    });
    await change(slicePath + '/catalog-a');
    for (let i = 0; i < 100 && counts.at(-1) !== 0; i++) await delay(30);
    assert.equal(counts.at(-1), 0);
    assert.deepEqual(errors, []);
  },
);

test('a failed list reports its HTTP status even if disposing of the body fails', async () => {
  const body = new ReadableStream({
    cancel() {
      throw new Error('cleanup failed');
    },
  });
  await assert.rejects(
    watchKubernetes(
      { url: 'http://localhost', kinds: ['Pod'], fetch: async () => new Response(body, { status: 503 }) },
      () => {},
    ),
    /List Pod: HTTP 503/,
  );
});

test('pagination, split watch records, bookmarks, expired revision, relist and shutdown', async () => {
  const requests = [],
    updates = [],
    errors = [];
  const meta = (name, resourceVersion) => ({ metadata: { name, resourceVersion } });
  const pages = [
    Response.json({ metadata: { resourceVersion: '10', continue: 'next +' }, items: [meta('one', '1')] }),
    Response.json({ metadata: { resourceVersion: '10' }, items: [meta('two', '2')] }),
    new Response(
      new ReadableStream({
        start(c) {
          for (const event of [
            { type: 'ADDED', object: meta('three', '11') },
            { type: 'BOOKMARK', object: meta('', '20') },
          ]) {
            const bytes = Buffer.from(JSON.stringify(event) + '\n');
            c.enqueue(bytes.subarray(0, 15));
            c.enqueue(bytes.subarray(15));
          }
          c.close();
        },
      }),
    ),
    // A stale watch must relist even if the transport never finishes cleanup.
    new Response(new ReadableStream({ cancel: () => new Promise(() => {}) }), { status: 410 }),
    Response.json({ metadata: { resourceVersion: '30' }, items: [meta('four', '25')] }),
  ];
  const watcher = await watchKubernetes(
    {
      url: 'http://localhost',
      kinds: ['Service'],
      onError: (e) => errors.push(e),
      fetch: async (url, init) => {
        requests.push(new URL(url));
        return (
          pages.shift() ??
          new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)))
        );
      },
    },
    (items) => updates.push(items.map((i) => i.metadata.name)),
  );
  try {
    for (let i = 0; i < 100 && requests.length < 6; i++) await delay(10);
    assert.deepEqual(errors, []);
    assert.deepEqual(updates, [['one', 'two'], ['one', 'two', 'three'], ['four']]);
    assert.equal(requests[1].searchParams.get('continue'), 'next +');
    assert.deepEqual(
      [2, 3, 5].map((i) => requests[i].searchParams.get('resourceVersion')),
      ['10', '20', '30'],
    );
  } finally {
    await watcher.close();
  }
});

test('UDP and SCTP ports coexist with TCP on Services, slices and named container ports', () => {
  const service = {
    kind: 'Service',
    apiVersion: 'v1',
    metadata: { name: 'dns' },
    spec: {
      selector: { app: 'dns' },
      ports: [
        { name: 'udp', port: 53, protocol: 'UDP' },
        { name: 'http', port: 53, targetPort: 'web', protocol: 'TCP' },
        { port: 90, protocol: 'SCTP' },
      ],
    },
  };
  const unrelated = {
    kind: 'Service',
    apiVersion: 'v1',
    metadata: { name: 'time' },
    spec: { ports: [{ port: 123, protocol: 'UDP' }] },
  };
  const pod = {
    kind: 'Pod',
    apiVersion: 'v1',
    metadata: { name: 'server', labels: { app: 'dns' } },
    spec: {
      containers: [
        {
          ports: [
            { name: 'web', protocol: 'UDP', containerPort: 4000 },
            { name: 'web', containerPort: 5000 },
          ],
        },
      ],
    },
    status: { podIP: '10.0.0.1' },
  };
  const items = [service, unrelated, pod];
  const onlyTcp = compile(items);
  assert.equal(onlyTcp.clusters.length, 1);
  assert.deepEqual(
    onlyTcp.warnings.map((w) => w.split('skipped ')[1]),
    ['UDP port 53', 'SCTP port 90', 'UDP port 123'],
  );
  const port = (s) => s.endpoints[0].endpoints[0].lb_endpoints[0].endpoint.address.socket_address.port_value;
  assert.equal(port(onlyTcp), 5000);
  items.push({
    kind: 'EndpointSlice',
    apiVersion: 'discovery.k8s.io/v1',
    metadata: { name: 'dns', labels: { 'kubernetes.io/service-name': 'dns' } },
    addressType: 'IPv4',
    ports: [
      { name: 'http', protocol: 'UDP', port: 7000 },
      { name: 'http', protocol: 'TCP', port: 8000 },
    ],
    endpoints: [{ addresses: ['10.0.0.1'] }],
  });
  assert.equal(port(compile(items)), 8000);
  items.at(-1).ports.pop();
  assert.deepEqual(compile(items).endpoints[0].endpoints, []);
  assert.equal(compile([unrelated]).listeners.length, 0);
  service.spec.ports[1].port = 70000;
  assert.throws(() => compile(items), /65535/);
});

test('watch batches related changes, skips bookkeeping and cancels a pending batch on close', async () => {
  const updates = [],
    errors = [];
  let emit;
  const item = (name, resourceVersion, ip) => ({
    metadata: { name, resourceVersion },
    status: { podIP: ip },
  });
  const watcher = await watchKubernetes(
    {
      url: 'http://localhost',
      kinds: ['Pod'],
      batchMs: 15,
      onError: (e) => errors.push(e),
      fetch: async (url, init) => {
        if (!url.searchParams.has('watch'))
          return Response.json({ metadata: { resourceVersion: '1' }, items: [item('one', '1', '10.0.0.1')] });
        return new Response(
          new ReadableStream({
            start(c) {
              emit = (object) => c.enqueue(Buffer.from(JSON.stringify({ type: 'MODIFIED', object }) + '\n'));
              init.signal.addEventListener('abort', () => c.close());
            },
          }),
        );
      },
    },
    (items) => updates.push(items.map((i) => i.status.podIP)),
  );
  try {
    emit(item('one', '2', '10.0.0.1'));
    await delay(45);
    assert.equal(updates.length, 1);
    for (let i = 3; i < 20; i++) emit(item('one', String(i), '10.0.0.' + i));
    emit(item('two', '20', '10.0.0.20'));
    await delay(45);
    assert.deepEqual(updates, [['10.0.0.1'], ['10.0.0.19', '10.0.0.20']]);
    emit(item('one', '21', '10.0.0.21'));
    await delay(1);
  } finally {
    await watcher.close();
  }
  await delay(25);
  assert.equal(updates.length, 2);
  assert.deepEqual(errors, []);
});

test('close interrupts a pending read even when custom fetch ignores the signal', { timeout: 5000 }, async () => {
  let canceled = false;
  const body = new ReadableStream({
    cancel() {
      canceled = true;
      return new Promise(() => {});
    },
  });
  const watcher = await watchKubernetes(
    {
      url: 'http://localhost',
      kinds: ['Pod'],
      fetch: async (url) =>
        url.searchParams.has('watch')
          ? new Response(body)
          : Response.json({ metadata: { resourceVersion: '1' }, items: [] }),
    },
    () => {},
  );
  await watcher.close();
  assert.equal(canceled, true);
  assert.equal(body.locked, false);
});
