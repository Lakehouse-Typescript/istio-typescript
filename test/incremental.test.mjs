import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { analyze, parseManifests, startControlPlane } from '../dist/index.js';

function service(name) {
  return {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: { name },
    spec: { selector: { app: name }, ports: [{ port: 8080, name: 'http' }] },
  };
}
function slice(name) {
  return {
    kind: 'EndpointSlice',
    apiVersion: 'discovery.k8s.io/v1',
    metadata: { name, labels: { 'kubernetes.io/service-name': name } },
    addressType: 'IPv4',
    ports: [{ name: 'http', port: 9000 }],
    endpoints: [{ addresses: ['10.0.0.1'] }],
  };
}
async function incremental(t, items) {
  const plane = await startControlPlane(items, { port: 0 });
  t.after(() => plane.close());
  return (mode, servicesRebuilt, resourcesEncoded) => {
    assert.equal(plane.update(items), analyze(items).version);
    assert.deepEqual(plane.lastUpdate, { mode, servicesRebuilt, resourcesEncoded });
  };
}
test('one EndpointSlice change rebuilds one Service and encodes one assignment', async (t) => {
  const data = Array.from({ length: 32 }, (_, i) => [service('svc-' + i), slice('svc-' + i)]).flat();
  const update = await incremental(t, data);
  data[1].metadata.resourceVersion = '101';
  update('unchanged', 0, 0);
  data[1].endpoints[0].addresses[0] = '10.1.1.1';
  update('endpoints', 1, 1);
  data[1].metadata.labels['kubernetes.io/service-name'] = 'svc-1';
  update('endpoints', 2, 2);
  data[1].endpoints[0].conditions = { ready: false };
  update('endpoints', 1, 1);
  data.splice(1, 1);
  update('endpoints', 1, 0);
  data.reverse();
  update('unchanged', 0, 0);
});
test('Pod, label and selector changes include old and new owners even across unobservable updates', async (t) => {
  const data = [service('one'), service('two')];
  const update = await incremental(t, data);
  const pod = {
    kind: 'Pod',
    apiVersion: 'v1',
    metadata: { name: 'test', labels: { app: 'unrelated' } },
    spec: {},
    status: { podIP: '10.0.1.1' },
  };
  data.push(pod);
  update('unchanged', 0, 0);
  pod.metadata.labels.app = 'one';
  update('endpoints', 1, 1);
  pod.metadata.labels.app = 'two';
  update('endpoints', 2, 2);
  pod.metadata.deletionTimestamp = '2026-01-01T00:00:00Z';
  update('endpoints', 1, 1);
  data.pop();
  update('endpoints', 1, 0);
  data[1].spec.ports[0].port = 8081;
  update('full', 2, 5);
});
test('STATIC, DNS and selected WorkloadEntries reconcile identically to fresh compilation', async (t) => {
  const data = parseManifests(readFileSync(new URL('../examples/reviews.yaml', import.meta.url), 'utf8'));
  const update = await incremental(t, data);
  data[0].spec.endpoints[0].address = '10.1.1.1';
  update('endpoints', 1, 2);
  data[0].spec.resolution = 'DNS';
  update('full', 1, 3);
  data[0].spec.endpoints[0].address = 'backend.example.test';
  update('endpoints', 1, 2);
  delete data[0].spec.endpoints;
  data[0].spec.workloadSelector = { labels: { team: 'blue' } };
  update('full', 1, 3);
  data.push({
    kind: 'WorkloadEntry',
    apiVersion: 'networking.istio.io/v1',
    metadata: { name: 'vm' },
    spec: { address: 'vm.test', labels: { team: 'blue', version: 'v2' } },
  });
  update('endpoints', 1, 2);
  data[3].spec.labels.team = 'green';
  update('endpoints', 1, 2);
});

test('WorkloadEntry updates rebuild only old and new selector matches', async (t) => {
  const apiVersion = 'networking.istio.io/v1';
  const data = ['blue', 'red', 'green'].map((track) => ({
    apiVersion,
    kind: 'ServiceEntry',
    metadata: { name: track },
    spec: {
      hosts: [track + '.example.test'],
      ports: [{ number: 8080, name: 'http', protocol: 'HTTP' }],
      resolution: track === 'red' ? 'DNS' : 'STATIC',
      workloadSelector: { labels: { team: 'store', track } },
    },
  }));
  const update = await incremental(t, data);
  const vm = {
    apiVersion,
    kind: 'WorkloadEntry',
    metadata: { name: 'vm', labels: { team: 'store', track: 'green' } },
    spec: { address: '10.0.0.1', labels: { track: 'other' } },
  };
  data.push(vm);
  update('unchanged', 0, 0);
  vm.spec.labels.track = 'blue';
  update('endpoints', 1, 1);
  vm.spec.address = '10.0.0.2';
  update('endpoints', 1, 1);
  vm.spec.labels.track = 'red';
  update('endpoints', 2, 2);
  delete vm.spec.labels;
  update('endpoints', 2, 2);
  vm.metadata.namespace = 'other';
  update('endpoints', 1, 1);
  vm.metadata.namespace = 'default';
  update('endpoints', 1, 1);
  data.pop();
  update('endpoints', 1, 1);
});

test('service publication changes and slice readiness agree with fresh compilation', async (t) => {
  const data = [service('peer'), slice('peer')];
  const endpoint = data[1].endpoints[0];
  endpoint.conditions = { ready: false };
  const update = await incremental(t, data);
  data[0].spec.publishNotReadyAddresses = true;
  update('full', 1, 1);
  endpoint.conditions.ready = true;
  update('endpoints', 1, 0);
  endpoint.conditions.ready = false;
  update('endpoints', 1, 0);
  delete data[0].spec.publishNotReadyAddresses;
  update('full', 1, 1);
});

test('route changes reuse the current endpoints across promotion, rollback and removal', async (t) => {
  const data = parseManifests(readFileSync(new URL('../examples/reviews.yaml', import.meta.url), 'utf8'));
  const update = await incremental(t, data);
  const [entry, , virtual] = data;
  const rule = virtual.spec.http[1];
  const preview = rule.route[0].destination;
  preview.subset = 'stable';
  update('routes', 0, 1);
  entry.spec.endpoints[1].ports.http++;
  update('endpoints', 1, 2);
  preview.subset = 'canary';
  update('routes', 0, 1);
  rule.match[0].headers['x-preview'].exact = 'inside';
  update('routes', 0, 1);
  data.pop();
  update('routes', 0, 1);
  data.push(virtual);
  update('routes', 0, 1);
  data.reverse();
  update('unchanged', 0, 0);
  rule.rewrite.uri = '/checkout/';
  entry.spec.endpoints[1].ports.http++;
  update('full', 1, 3);
});

test('a rejected route leaves every workload on its previous revision', async (t) => {
  const data = parseManifests(readFileSync(new URL('../examples/reviews.yaml', import.meta.url), 'utf8'));
  const plane = await startControlPlane(data, {
    port: 0,
    views: { blue: { labels: { team: 'blue' } }, green: { labels: { team: 'green' } } },
  });
  t.after(() => plane.close());
  const initial = plane.version;
  const rule = data[2].spec.http[1];
  rule.match[0].sourceLabels = { team: 'green' };
  rule.route[0].destination.subset = 'missing';
  assert.throws(() => plane.update(data), /unknown subset/);
  assert.equal(plane.version, initial);
  rule.route[0].destination.subset = 'canary';
  plane.update(data);
  assert.deepEqual(plane.lastUpdate, { mode: 'routes', servicesRebuilt: 0, resourcesEncoded: 1 });
  for (const team of ['blue', 'green']) {
    assert.equal(plane.viewVersions[team], analyze(data, { labels: { team } }).version);
  }
});

test('TCP route changes refresh the listener when keeping upstream data', async (t) => {
  const [entry, rule, virtual] = parseManifests(
    readFileSync(new URL('../examples/reviews.yaml', import.meta.url), 'utf8'),
  );
  entry.spec.ports[0].protocol = 'TCP';
  delete virtual.spec.http;
  const destination = { host: entry.spec.hosts[0], subset: 'stable' };
  virtual.spec.tcp = [{ route: [{ destination }] }];
  const update = await incremental(t, [entry, rule, virtual]);
  destination.subset = 'canary';
  update('routes', 0, 1);
});
