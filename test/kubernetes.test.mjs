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
      metadata: { name: 'catalog' },
      spec: { ports: [{ name: 'http', port: 8080, targetPort: 9000 }] },
    });
    const counts = [],
      errors = [];
    watcher = await watchKubernetes(
      { url, fetch: client, kinds: ['Service', 'Pod', 'EndpointSlice'], onError: (e) => errors.push(e) },
      (resources) => {
        const { endpoints } = compile(resources);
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
    await change(slicePath + '/catalog-a');
    for (let i = 0; i < 100 && counts.at(-1) !== 0; i++) await delay(30);
    assert.equal(counts.at(-1), 0);
    assert.deepEqual(errors, []);
  },
);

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
    new Response('', { status: 410 }),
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
