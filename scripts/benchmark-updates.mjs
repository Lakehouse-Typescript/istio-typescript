import { startControlPlane } from '../dist/index.js';

const count = 250;
const items = [];
for (let i = 0; i < count; i++) {
  const name = 'svc-' + i;
  items.push(
    {
      kind: 'Service',
      apiVersion: 'v1',
      metadata: { name },
      spec: { ports: [{ port: 8080, name: 'http' }] },
    },
    {
      kind: 'EndpointSlice',
      apiVersion: 'discovery.k8s.io/v1',
      metadata: { name, labels: { 'kubernetes.io/service-name': name } },
      addressType: 'IPv4',
      ports: [{ name: 'http', port: 9000 }],
      endpoints: [{ addresses: ['10.1.0.1'] }],
    },
  );
}
const plane = await startControlPlane(items, { port: 0 });
try {
  for (const scenario of ['metadata', 'endpoint']) {
    const times = [];
    for (let i = 0; i < 28; i++) {
      items[1].metadata.resourceVersion = String(i);
      if (scenario === 'endpoint') items[1].endpoints[0].addresses[0] = '10.1.0.' + (i + 2);
      const start = performance.now();
      plane.update(items);
      if (i >= 3) times.push(performance.now() - start);
    }
    console.log({
      services: count,
      scenario,
      medianMs: times.sort((a, b) => a - b)[12],
      ...plane.lastUpdate,
    });
  }
} finally {
  plane.close();
}
