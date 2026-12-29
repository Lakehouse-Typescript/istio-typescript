import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { analyze, bootstrap, compile, MeshError, parseManifests } from '../dist/index.js';

const file = readFileSync(new URL('../examples/reviews.yaml', import.meta.url), 'utf8');
const input = () => parseManifests(file);
const resource = (kind, name, spec, namespace = 'default') => ({
  apiVersion: 'networking.istio.io/v1',
  kind,
  metadata: { name, namespace },
  spec,
});
const httpRoutes = (s) => s.routes[0].virtual_hosts[0].routes;
const target = { destination: { host: 'reviews.example.test', subset: 'stable' } };
const addresses = (e) =>
  e.endpoints.flatMap((g) => g.lb_endpoints.map((p) => p.endpoint.address.socket_address));

test('YAML, Kubernetes List and SDK objects compile to the same immutable input projection', () => {
  const items = input(),
    copy = structuredClone(items);
  assert.deepEqual(compile(file), compile([{ kind: 'List', items }]));
  assert.deepEqual(items, copy);
  const { clusters, endpoints, routes } = compile(items);
  assert.deepEqual(
    clusters.map((c) => c.name),
    [
      'outbound|18080||reviews.example.test',
      'outbound|18080|stable|reviews.example.test',
      'outbound|18080|canary|reviews.example.test',
    ],
  );
  assert.deepEqual(
    endpoints.map((e) => addresses(e).length),
    [2, 1, 1],
  );
  assert.deepEqual(addresses(endpoints[2]), [{ address: '127.0.0.1', port_value: 18082 }]);
  assert.equal(routes[0].virtual_hosts[0].routes.length, 3);
  assert.equal(analyze(items).version, analyze(file).version);
});

test('reports independent document errors and rejects ambiguous or unsupported policies', () => {
  assert.throws(
    () => parseManifests('kind: Unknown\n---\na: 1\na: 2'),
    (e) => e instanceof MeshError && e.diagnostics.length > 1,
  );
  assert.throws(() => compile([...input(), input()[0]]), /duplicate ServiceEntry/);
  for (const [pattern, replacement, error] of [
    ['subset: stable', 'subset: absent', /unknown subset/],
    ['subset: stable', 'port: {number: 1}', /unknown port/],
    ['name: stable', 'name: canary', /duplicate subset/],
    ['name: stable', 'name: canary.invalid', /DNS label/],
    ['number: 18080', 'number: 65536', /65535/],
    ['127.0.0.1', 'localhost', /STATIC endpoints/],
    ['protocol: HTTP', 'protocol: HTTPS', /protocol/],
    ['uri: {exact: /health}', 'uri: {regex: "["}', /uri/],
    ['rewrite:', 'rewrit: ', /rewrit/],
    ['name: default', 'name: default\n      redirect: {uri: /other}', /exactly one/],
    [
      'name: default',
      'name: default\n      timeout: 1s\n      retries: {attempts: 1, perTryTimeout: 2s}',
      /exceeds/,
    ],
    ['name: default', 'name: default\n      retries: {attempts: 1, retryOn: bogus}', /Unknown retry/],
    ['name: default', 'name: default\n      mirrorPercentage: {value: 50}', /requires mirror/],
    ['resolution: STATIC', 'resolution: STATIC\n  addresses: [10.0.0.1]', /addresses/],
  ])
    assert.throws(() => analyze(file.replace(pattern, replacement)), error, pattern);
  assert.throws(() => compile(input().slice(1)), /unknown service/);
  assert.throws(() => compile(file, { gateway: 'external' }), /Unknown gateway/);
  assert.throws(() => bootstrap(-1), /ADS port/);
});

test('resolves short names in the resource namespace and selects ready Pods by label and named port', () => {
  const service = {
    kind: 'Service',
    apiVersion: 'v1',
    metadata: { name: 'catalog', namespace: 'shop' },
    spec: {
      selector: { app: 'catalog' },
      clusterIP: '10.0.0.1',
      ports: [{ port: 8080, name: 'http-api', targetPort: 'web' }],
    },
  };
  const pod = (name, ready) => ({
    kind: 'Pod',
    apiVersion: 'v1',
    metadata: { name, namespace: 'shop', labels: { app: 'catalog', version: 'blue' } },
    spec: { containers: [{ ports: [{ name: 'web', containerPort: 9000 }] }] },
    status: {
      phase: 'Running',
      podIP: '10.0.0.' + (ready ? 2 : 3),
      conditions: [{ type: 'Ready', status: ready ? 'True' : 'False' }],
    },
  });
  const dr = resource(
    'DestinationRule',
    'catalog',
    { host: 'catalog', subsets: [{ name: 'blue', labels: { version: 'blue' } }] },
    'shop',
  );
  const vs = resource(
    'VirtualService',
    'catalog',
    { hosts: ['catalog'], http: [{ route: [{ destination: { host: 'catalog', subset: 'blue' } }] }] },
    'shop',
  );
  const data = [service, pod('one', true), pod('two', false), dr, vs];
  const snapshot = compile(data, { namespace: 'shop', clusterDomain: 'cluster.test' });
  assert.deepEqual(addresses(snapshot.endpoints[1]), [{ address: '10.0.0.2', port_value: 9000 }]);
  assert.equal(httpRoutes(snapshot)[0].route.cluster, 'outbound|8080|blue|catalog.shop.svc.cluster.test');
  assert(snapshot.routes[0].virtual_hosts[0].domains.includes('catalog'));
  assert(!compile(data).routes[0].virtual_hosts[0].domains.includes('catalog'));
  service.spec.publishNotReadyAddresses = true;
  const terminating = pod('terminating', false);
  terminating.metadata.deletionTimestamp = '2026-01-01T00:00:00Z';
  terminating.status.podIP = '10.0.0.8';
  const stopped = pod('stopped', false);
  stopped.status.phase = 'Failed';
  stopped.status.podIP = '10.0.0.9';
  assert.deepEqual(addresses(compile([...data, terminating, stopped]).endpoints[1]), [
    { address: '10.0.0.2', port_value: 9000 },
    { address: '10.0.0.3', port_value: 9000 },
  ]);
  service.spec.publishNotReadyAddresses = false;
  data.push({
    kind: 'EndpointSlice',
    apiVersion: 'discovery.k8s.io/v1',
    metadata: { name: 'slice', namespace: 'shop', labels: { 'kubernetes.io/service-name': 'catalog' } },
    addressType: 'IPv4',
    ports: [{ name: 'http-api', port: 9090 }],
    endpoints: [
      { addresses: ['10.0.0.4'], targetRef: { kind: 'Pod', name: 'one' } },
      { addresses: ['10.0.0.5'], conditions: { ready: false } },
    ],
  });
  assert.deepEqual(addresses(compile(data).endpoints[1]), [{ address: '10.0.0.4', port_value: 9090 }]);
  service.spec.publishNotReadyAddresses = true;
  assert.deepEqual(addresses(compile(data).endpoints[0]), [
    { address: '10.0.0.4', port_value: 9090 },
    { address: '10.0.0.5', port_value: 9090 },
  ]);
  assert.deepEqual(addresses(compile(data).endpoints[1]), [{ address: '10.0.0.4', port_value: 9090 }]);
});

test('ServiceEntry workload selection, port override, DNS fallback and empty subsets', () => {
  const [entry, dr] = input();
  delete entry.spec.endpoints;
  entry.spec.workloadSelector = { labels: { app: 'reviews' } };
  const workload = resource('WorkloadEntry', 'one', {
    address: '::1',
    ports: { http: 9090 },
    labels: { app: 'reviews', version: 'v1' },
    weight: 3,
  });
  const other = resource('WorkloadEntry', 'two', workload.spec, 'other');
  const snapshot = compile([entry, dr, workload, other]);
  assert.deepEqual(addresses(snapshot.endpoints[1]), [{ address: '::1', port_value: 9090 }]);
  assert.equal(snapshot.endpoints[0].endpoints[0].lb_endpoints[0].load_balancing_weight, 3);
  assert.deepEqual(snapshot.endpoints[2].endpoints, []);
  delete entry.spec.workloadSelector;
  entry.spec.resolution = 'DNS';
  const dns = compile([entry]);
  assert.equal(dns.clusters[0].type, 'STRICT_DNS');
  assert.deepEqual(addresses(dns.clusters[0].load_assignment), [
    { address: 'reviews.example.test', port_value: 18080 },
  ]);
  assert.equal(analyze([entry]).endpoints, 0);
});

test('WorkloadEntry selectors use effective labels, namespace and stable endpoint order', () => {
  const entry = (name, labels) =>
    resource('ServiceEntry', name, {
      hosts: [name + '.example.test'],
      ports: [{ number: 8080, name: 'http', protocol: 'HTTP' }],
      resolution: 'STATIC',
      workloadSelector: { labels },
    });
  const vm = (name, address, track, namespace = 'default', team = 'store') => ({
    ...resource('WorkloadEntry', name, { address, labels: { track } }, namespace),
    metadata: { name, namespace, labels: { team, track: 'red' } },
  });
  const data = [
    entry('all', {}),
    entry('blue', { team: 'store', track: 'blue' }),
    entry('missing', { zone: 'west' }),
    entry('red', { track: 'red' }),
    vm('z', '10.1.0.3', 'blue'),
    vm('a', '10.1.0.1', 'blue'),
    vm('b', '10.1.0.2', 'red'),
    vm('c', '10.1.0.4', 'blue', 'default', 'other'),
    vm('a', '10.2.0.1', 'blue', 'other'),
  ];
  const ips = (items) => compile(items).endpoints.map((e) => addresses(e).map((p) => p.address));
  const expected = [
    ['10.1.0.1', '10.1.0.2', '10.1.0.4', '10.1.0.3'],
    ['10.1.0.1', '10.1.0.3'],
    [],
    ['10.1.0.2'],
  ];
  assert.deepEqual(ips(data), expected);
  assert.deepEqual(ips(data.reverse()), expected);
});

test('gateway selection intersects wildcard and namespace-qualified hosts and honors per-match gateways', () => {
  const data = input(),
    vs = data[2];
  const gateway = resource(
    'Gateway',
    'public',
    {
      servers: [{ hosts: ['default/*.example.org'], port: { name: 'http', number: 8080, protocol: 'HTTP' } }],
    },
    'edge',
  );
  vs.spec.hosts = ['store.example.org', 'other.test'];
  vs.spec.gateways = ['edge/public'];
  vs.spec.http[0].match[0].port = 8081;
  vs.spec.http[1].match[0].gateways = ['mesh'];
  data.push(gateway);
  const snapshot = compile(data, { gateway: 'edge/public' });
  assert.deepEqual(snapshot.routes[0].virtual_hosts[0].domains, ['store.example.org']);
  assert.equal(httpRoutes(snapshot).length, 1);
  assert.equal(httpRoutes(snapshot)[0].route.cluster, 'outbound|18080|stable|reviews.example.test');
  assert.equal(analyze(data, { gateway: 'edge/public' }).routes, 1);
  gateway.spec.servers[0].hosts = ['./*.example.org'];
  assert.equal(compile(data, { gateway: 'edge/public' }).routes[0].virtual_hosts.length, 0);
});

test('weighted routing, mirrors, matches, redirects, retries, headers and traffic policy survive wire encoding', () => {
  const data = input(),
    policy = data[1].spec,
    vs = data[2].spec;
  policy.trafficPolicy = {
    loadBalancer: { simple: 'RANDOM' },
    connectionPool: { tcp: { maxConnections: 42, connectTimeout: '250ms' }, http: { http2MaxRequests: 30 } },
    outlierDetection: { consecutive5xxErrors: 4, baseEjectionTime: '1m' },
  };
  policy.subsets[0].trafficPolicy = { loadBalancer: { simple: 'ROUND_ROBIN' } };
  const other = { destination: { host: 'reviews.example.test', subset: 'canary' } };
  vs.http = [
    {
      name: 'move',
      match: [{ uri: { exact: '/old' } }],
      redirect: { uri: '/new', redirectCode: 308, scheme: 'https' },
    },
    {
      name: 'api',
      match: [
        {
          uri: { regex: '^/api/.*' },
          method: { exact: 'GET' },
          withoutHeaders: { 'x-skip': {} },
          queryParams: { view: { prefix: 'full' } },
        },
        { name: 'alias', uri: { prefix: '/next' }, ignoreUriCase: true },
      ],
      route: [
        { ...target, weight: 60, headers: { request: { set: { 'x-test': 'abc' } } } },
        { ...other, weight: 40 },
        { ...other, weight: 0 },
      ],
      retries: { attempts: 3, perTryTimeout: '1.5s', retryOn: 'connect-failure,503' },
      timeout: '2m',
      mirror: other.destination,
      mirrorPercentage: { value: 2.5 },
      rewrite: { authority: 'new.example.test', uriRegexRewrite: { match: '^/api/', rewrite: '/v2/' } },
    },
    { route: [target], retries: { attempts: 0 } },
    { directResponse: { status: 400 } },
  ];
  const snapshot = compile(data),
    routes = httpRoutes(snapshot);
  assert.equal(snapshot.clusters[0].connect_timeout, '0.25s');
  assert.equal(snapshot.clusters[0].lb_policy, 'RANDOM');
  assert.equal(snapshot.clusters[1].lb_policy, 'ROUND_ROBIN');
  assert.equal(snapshot.clusters[1].circuit_breakers.thresholds[0].max_connections, 42);
  assert.equal(snapshot.clusters[0].outlier_detection.base_ejection_time, '60s');
  assert.equal(routes[0].redirect.response_code, 'PERMANENT_REDIRECT');
  assert.equal(routes[1].match.headers[1].invert_match, true);
  assert.equal(routes[1].route.timeout, '120s');
  assert.equal(routes[1].route.request_mirror_policies[0].runtime_fraction.default_value.numerator, 25000);
  assert.equal(routes[1].route.retry_policy.per_try_timeout, '1.5s');
  assert.deepEqual(
    routes[1].route.weighted_clusters.clusters.map((c) => c.weight),
    [60, 40],
  );
  assert.equal(routes[2].name, 'api.alias');
  assert.equal(routes[2].match.case_sensitive, false);
  assert.equal(routes[3].route.retry_policy, undefined);
  assert.match(analyze(data).warnings[0], /unreachable/);
  vs.http[1].route = [target, other];
  assert.throws(() => compile(data), /positive weight/);
});

test('TCP proxy supports weighted clusters and rejects ambiguous binds', () => {
  const data = input();
  data[0].spec.ports[0].protocol = 'TCP';
  data[2].spec.tcp = [
    {
      route: [
        { ...target, weight: 30 },
        { destination: { host: 'reviews.example.test', subset: 'canary' }, weight: 70 },
      ],
    },
  ];
  delete data[2].spec.http;
  assert.equal(analyze(data).routes, 0);
  const config = compile(data).listeners[0].filter_chains[0].filters[0].typed_config;
  assert.deepEqual(
    config.weighted_clusters.clusters.map((c) => c.weight),
    [30, 70],
  );
  const other = input()[0];
  other.metadata.name = 'other';
  other.spec.hosts = ['other.test'];
  assert.throws(() => compile([...data, other]), /Conflicting listeners/);
});

test('presence matchers, inverted headers and millisecond precision follow Istio HTTP rules', () => {
  const data = input();
  const preview = data[2].spec.http[1];
  preview.timeout = '1.001s';
  preview.match = [
    {
      headers: { 'x-present': { regex: '*' } },
      withoutHeaders: { 'x-disabled': { exact: 'yes' } },
      queryParams: { search: {} },
    },
  ];
  const translated = httpRoutes(compile(data))[1];
  assert.equal(translated.route.timeout, '1.001s');
  assert.equal(translated.match.headers[0].present_match, true);
  assert.equal(translated.match.headers[1].treat_missing_header_as_empty, true);
  assert.equal(translated.match.query_parameters[0].present_match, true);
  assert.equal(analyze(data).routes, 1);
});

test('validates references in other proxy views and keeps versions stable across relists', () => {
  const data = input();
  const second = structuredClone(data[0]);
  second.metadata.name = 'store';
  second.spec.hosts = ['store.example.test'];
  data.push(second);
  assert.equal(analyze(data).version, analyze([...data].reverse()).version);
  data[2].spec.gateways = ['elsewhere'];
  assert.match(analyze(data).warnings.join('\n'), /unknown gateway default\/elsewhere/);
  data[2].spec.http[2].route[0].destination.host = 'typo.example.test';
  assert.throws(() => analyze(data), /unknown destination typo.example.test/);
});

test('typed API lists supply missing type metadata and validate explicit member types', () => {
  const service = {
    metadata: { name: 'receipts', namespace: 'sales' },
    spec: { ports: [{ name: 'http', port: 8080, targetPort: 'web' }] },
  };
  const services = { apiVersion: 'v1', kind: 'ServiceList', items: [service] };
  const slices = {
    apiVersion: 'discovery.k8s.io/v1',
    kind: 'EndpointSliceList',
    items: [
      {
        metadata: {
          name: 'receipts-a',
          namespace: 'sales',
          labels: { 'kubernetes.io/service-name': 'receipts' },
        },
        addressType: 'IPv4',
        ports: [{ name: 'http', port: 8888 }],
        endpoints: [{ addresses: ['127.0.0.1'] }],
      },
    ],
  };
  const items = [services, slices];
  const copy = structuredClone(items);
  const expected = [
    { ...service, apiVersion: 'v1', kind: 'Service' },
    { ...slices.items[0], apiVersion: slices.apiVersion, kind: 'EndpointSlice' },
  ];
  assert.deepEqual(compile(items), compile(expected));
  assert.deepEqual(compile(JSON.stringify({ kind: 'List', items })), compile(expected));
  assert.deepEqual(items, copy);
  assert.throws(() => compile([...items, expected[0]]), /duplicate Service sales\/receipts/);
  for (const mismatch of [{ kind: 'Pod' }, { apiVersion: 'v2' }]) {
    assert.throws(
      () => compile([{ ...services, items: [{ ...service, ...mismatch }] }]),
      /items\[0\]: expected v1 Service/,
    );
  }
  assert.throws(
    () => compile([{ ...slices, apiVersion: 'v1', items: [] }]),
    /invalid apiVersion for EndpointSliceList/,
  );
  assert.throws(() => compile([{ kind: 'UnknownList', apiVersion: 'v1', items: [] }]), MeshError);
});

test('Pod selectors intersect all labels within the namespace and preserve endpoint order', () => {
  const service = (name, selector, namespace = 'shop') => ({
    kind: 'Service',
    apiVersion: 'v1',
    metadata: { name, namespace },
    spec: { selector, ports: [{ port: 8080, name: 'http' }] },
  });
  const pod = (name, podIP, app, track, namespace = 'shop') => ({
    kind: 'Pod',
    apiVersion: 'v1',
    metadata: { name, namespace, labels: { app, track } },
    spec: {},
    status: { podIP },
  });
  const selector = { app: 'reviews', track: 'blue' };
  const data = [
    service('reviews', selector),
    service('reviews', selector, 'other'),
    service('empty', {}),
    service('missing', { region: 'west' }),
    pod('z', '10.0.0.2', 'reviews', 'blue'),
    pod('a', '10.0.0.1', 'reviews', 'blue'),
    pod('b', '10.0.0.3', 'reviews', 'red'),
    pod('c', '10.0.0.4', 'catalog', 'blue'),
    pod('a', '10.0.0.5', 'reviews', 'blue', 'other'),
  ];
  const ips = (items) => compile(items).endpoints.map((e) => addresses(e).map((p) => p.address));
  assert.deepEqual(ips(data), [['10.0.0.5'], [], [], ['10.0.0.1', '10.0.0.2']]);
  assert.deepEqual(ips(data.reverse()), [['10.0.0.5'], [], [], ['10.0.0.1', '10.0.0.2']]);
});

test('mesh ports index exact hosts once per listener and retain namespace and rule ordering', () => {
  const services = {
    apiVersion: 'v1',
    kind: 'ServiceList',
    items: [
      { metadata: { name: 'reports', namespace: 'sales' }, spec: { ports: [{ name: 'http', port: 8001 }] } },
      {
        metadata: { name: 'receipts', namespace: 'sales' },
        spec: {
          ports: [
            { name: 'http', port: 8001 },
            { name: 'http-alt', port: 8002 },
          ],
        },
      },
      { metadata: { name: 'receipts', namespace: 'other' }, spec: { ports: [{ name: 'http', port: 8003 }] } },
    ],
  };
  const rules = {
    apiVersion: 'networking.istio.io/v1',
    kind: 'VirtualServiceList',
    items: [
      {
        metadata: { name: 'sales', namespace: 'sales' },
        spec: {
          hosts: ['reports', 'receipts', 'receipts.sales.svc.custom.local'],
          http: [{ directResponse: { status: 202 } }],
        },
      },
    ],
  };
  const result = compile([services, rules], { clusterDomain: 'custom.local' });
  const routes = new Map(
    result.routes.map((r) => [
      r.name,
      r.virtual_hosts.map((h) => [h.domains[0], h.routes[0].direct_response?.status]),
    ]),
  );
  assert.deepEqual(routes.get('8001'), [
    ['reports.sales.svc.custom.local', 202],
    ['receipts.sales.svc.custom.local', 202],
  ]);
  assert.deepEqual(routes.get('8002'), [['receipts.sales.svc.custom.local', 202]]);
  assert.deepEqual(routes.get('8003'), [['receipts.other.svc.custom.local', undefined]]);
  assert.deepEqual(result.warnings, []);
});

test('mesh routes combine exact and wildcard hosts in order on the matching listener only', () => {
  const entry = (name, hosts, number) =>
    resource('ServiceEntry', name, {
      hosts,
      resolution: 'DNS',
      ports: [{ name: 'http', number, protocol: 'HTTP' }],
    });
  const vs = resource('VirtualService', 'store', {
    hosts: ['b.shop.test', '*.shop.test', 'absent.test'],
    http: [{ directResponse: { status: 204 } }],
  });
  const snapshot = compile([
    entry('shop', ['a.shop.test', 'b.shop.test'], 8080),
    entry('other', ['other.test'], 9090),
    vs,
  ]);
  const [other, shop] = snapshot.routes;
  assert.deepEqual(
    shop.virtual_hosts.map((v) => v.domains[0]),
    ['b.shop.test', 'a.shop.test'],
  );
  assert(shop.virtual_hosts.every((v) => v.routes[0].direct_response.status === 204));
  assert.deepEqual(
    other.virtual_hosts.map((v) => v.domains[0]),
    ['other.test'],
  );
  assert.deepEqual(snapshot.warnings, []);
});

test('skips separated empty YAML documents and rejects explicit null resources', () => {
  assert.deepEqual(parseManifests('---\n# comment\n---\n...\n'), []);
  assert.deepEqual(parseManifests('---\n# comment\n---\n' + file + '\n---\n'), input());
  for (const value of ['null', '~', '!!null null', "''", 'false']) {
    assert.throws(() => parseManifests('---\n# empty\n---\n' + value), /document 2/);
  }
});
