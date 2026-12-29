import assert from 'node:assert/strict';
import { compile } from '../dist/index.js';

const count = Number(process.argv[2] ?? 1000);
assert(Number.isSafeInteger(count) && count > 0, 'Expected a positive service count');

function mesh(scenario) {
  const items = [];
  for (let i = 0; i < count; i++) {
    const name = 'svc-' + i;
    const labels = { team: 'store', app: name };
    const port = scenario === 'listeners' ? 8080 + (i % 500) : 8080;
    items.push({
      apiVersion: 'v1',
      kind: 'Service',
      metadata: { name },
      spec: { selector: labels, ports: [{ name: 'http', port }] },
    });
    if (scenario === 'routes' || scenario === 'listeners') {
      items.push({
        apiVersion: 'networking.istio.io/v1',
        kind: 'VirtualService',
        metadata: { name },
        spec: { hosts: [name], http: [{ route: [{ destination: { host: name } }] }] },
      });
      continue;
    }
    const podIP = '10.0.' + ((i >> 8) & 255) + '.' + (i & 255);
    items.push({
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: { name, labels },
      spec: {},
      status: { podIP },
    });
    if (scenario === 'slices')
      items.push({
        apiVersion: 'discovery.k8s.io/v1',
        kind: 'EndpointSlice',
        metadata: { name, labels: { 'kubernetes.io/service-name': name } },
        addressType: 'IPv4',
        ports: [{ name: 'http', port: 9000 }],
        endpoints: [{ addresses: [podIP], targetRef: { kind: 'Pod', name } }],
      });
  }
  return items;
}

for (const scenario of ['selectors', 'slices', 'routes', 'listeners']) {
  const items = mesh(scenario);
  const times = [];
  for (let i = 0; i < 12; i++) {
    const start = performance.now();
    const snapshot = compile(items);
    if (i >= 3) times.push(performance.now() - start);
    assert.equal(snapshot.routes.length, scenario === 'listeners' ? Math.min(500, count) : 1);
    assert.equal(snapshot.routes.reduce((n, route) => n + route.virtual_hosts.length, 0), count);
    assert.equal(snapshot.warnings.length, 0);
    if (scenario === 'selectors' || scenario === 'slices')
      assert(snapshot.endpoints.every((e) => e.endpoints[0].lb_endpoints.length === 1));
  }
  console.log({ services: count, scenario, medianMs: times.sort((a, b) => a - b)[4] });
}
