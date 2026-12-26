import assert from 'node:assert/strict';
import { compile, startControlPlane } from '../dist/index.js';

const count = Number(process.argv[2] ?? 1000);
assert(Number.isSafeInteger(count) && count > 0, 'Expected a positive service count');
const apiVersion = 'networking.istio.io/v1';
const items = [];
for (let i = 0; i < count; i++) {
  const name = 'svc-' + i;
  items.push(
    {
      apiVersion,
      kind: 'ServiceEntry',
      metadata: { name },
      spec: {
        hosts: [name + '.example.test'],
        ports: [{ name: 'http', number: 8080, protocol: 'HTTP' }],
        resolution: 'STATIC',
        workloadSelector: { labels: { team: 'store', app: name } },
      },
    },
    {
      apiVersion,
      kind: 'WorkloadEntry',
      metadata: { name, labels: { team: 'store' } },
      spec: { address: '10.0.' + ((i >> 8) & 255) + '.' + (i & 255), labels: { app: name } },
    },
  );
}

function measure(run, verify) {
  const times = [];
  for (let i = 0; i < 12; i++) {
    const start = performance.now();
    const result = run(i);
    if (i >= 3) times.push(performance.now() - start);
    verify(result);
  }
  return times.sort((a, b) => a - b)[4];
}

const compileMs = measure(
  () => compile(items),
  (snapshot) => {
    assert.equal(snapshot.endpoints.length, count);
    assert(snapshot.endpoints.every((e) => e.endpoints[0].lb_endpoints.length === 1));
  },
);
console.log({ services: count, scenario: 'workload-compile', medianMs: compileMs });

const plane = await startControlPlane(items, { port: 0 });
try {
  let version = plane.version;
  const updateMs = measure(
    (i) => {
      items[1].spec.address = '10.1.0.' + (i + 1);
      return plane.update(items);
    },
    (next) => {
      assert.notEqual(next, version);
      assert.equal(plane.lastUpdate.resourcesEncoded, 1);
      version = next;
    },
  );
  console.log({ services: count, scenario: 'workload-update', medianMs: updateMs, ...plane.lastUpdate });
} finally {
  plane.close();
}
