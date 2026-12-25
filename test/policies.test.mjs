import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { analyze, compile, parseManifests } from '../dist/index.js';

const input = () =>
  parseManifests(readFileSync(new URL('../examples/reviews.yaml', import.meta.url), 'utf8'));
const view = { gateway: 'edge' };
function edge(protocol = 'HTTP') {
  const items = input();
  items[2].spec.gateways = ['edge'];
  if (protocol === 'TCP') {
    items[2].spec.tcp = [{ route: items[2].spec.http.at(-1).route }];
    delete items[2].spec.http;
  }
  items.push({
    apiVersion: 'networking.istio.io/v1',
    kind: 'Gateway',
    metadata: { name: 'edge' },
    spec: {
      selector: { app: 'edge' },
      servers: [{ port: { number: 8080, name: protocol.toLowerCase(), protocol }, hosts: ['*'] }],
    },
  });
  return items;
}
const policy = (name, spec, namespace = 'default') => ({
  apiVersion: 'security.istio.io/v1',
  kind: 'AuthorizationPolicy',
  metadata: { name, namespace },
  spec,
});
const networkFilters = (items) => compile(items, view).listeners[0].filter_chains[0].filters;
const httpFilters = (items) => networkFilters(items)[0].typed_config.http_filters;

test('gateway RBAC evaluates DENY before ALLOW and combines selectors and negative matches', () => {
  const items = edge();
  items.push(
    policy('ignored', { selector: { matchLabels: { app: 'other' } } }),
    policy('other', {}, 'elsewhere'),
  );
  assert.equal(httpFilters(items).length, 1);
  items.push(
    policy('read', {
      selector: { matchLabels: { app: 'edge' } },
      rules: [
        {
          to: [
            {
              operation: {
                methods: ['GET', 'HEAD'],
                notPaths: ['/admin*'],
                hosts: ['*.example.test'],
                ports: ['8080'],
              },
            },
          ],
          when: [{ key: 'request.headers[x-team]', values: ['*'], notValues: ['red'] }],
        },
      ],
    }),
    policy(
      'blocked',
      { action: 'DENY', rules: [{ to: [{ operation: { paths: ['/hidden'] } }] }] },
      'istio-system',
    ),
  );
  assert.equal(analyze(items, view).listeners, 1);
  const [deny, allow, router] = httpFilters(items);
  assert.equal(deny.typed_config.rules.action, 'DENY');
  assert.equal(allow.typed_config.rules.action, 'ALLOW');
  assert.equal(router.name, 'envoy.filters.http.router');
  const rule = allow.typed_config.rules.policies['default/read/0'];
  assert.equal(rule.permissions[0].and_rules.rules.length, 6);
  assert.deepEqual(rule.principals, [{ any: true }]);
  assert.match(analyze(items).warnings.join(' '), /outbound mesh/);
});
test('empty ALLOW policy, match-all rule, and missing HTTP attributes on TCP have distinct behavior', () => {
  const items = edge('TCP');
  items.push(policy('allow', {}));
  assert.deepEqual(networkFilters(items)[0].typed_config.rules.policies, {});
  items.at(-1).spec.rules = [{}];
  assert.deepEqual(networkFilters(items)[0].typed_config.rules.policies['default/allow/0'].permissions, [
    { any: true },
  ]);
  const rules = [{ to: [{ operation: { methods: ['GET'], ports: ['8080'] } }] }];
  items.at(-1).spec.rules = rules;
  items.push(policy('deny', { action: 'DENY', rules }));
  const [deny, allow] = networkFilters(items);
  assert.equal(deny.typed_config.stat_prefix, 'istio_deny');
  assert.deepEqual(deny.typed_config.rules.policies['default/deny/0'].permissions, [
    { destination_port: 8080 },
  ]);
  assert.deepEqual(allow.typed_config.rules.policies, {});
  assert.equal(analyze(items, view).routes, 0);
});
test('identity rules require authenticated downstream traffic and recognized policy syntax', () => {
  const items = edge();
  items.push(
    policy('identity', {
      rules: [{ from: [{ source: { principals: ['*'], notNamespaces: ['blocked'] } }] }],
    }),
  );
  assert.throws(() => compile(items, view), /MUTUAL/);
  const server = items[3].spec.servers[0];
  server.port.protocol = 'HTTPS';
  server.tls = {
    mode: 'MUTUAL',
    serverCertificate: 'server.crt',
    privateKey: 'tls.key',
    caCertificates: 'ca.crt',
  };
  assert.equal(analyze(items, view).listeners, 1);
  items.at(-1).spec.rules = [{ when: [{ key: 'unsupported', values: ['*'] }] }];
  assert.throws(() => analyze(items, view), /when/);
  items.at(-1).spec = { action: 'CUSTOM' };
  assert.throws(() => analyze(items, view), /action/);
});
test('consistent hashing spans implicit routes, subsets, port overrides and query keys', () => {
  const [entry, rule, vs] = input();
  const loadBalancer = {
    consistentHash: { httpQueryParameterName: 'tenant', ringHash: { minimumRingSize: 4096 } },
  };
  rule.spec.trafficPolicy = { loadBalancer };
  const implicit = compile([entry, rule]);
  assert.equal(implicit.clusters[0].lb_policy, 'RING_HASH');
  assert.equal(implicit.clusters[0].ring_hash_lb_config.minimum_ring_size, 4096);
  assert.deepEqual(implicit.routes[0].virtual_hosts[0].routes[0].route.hash_policy, [
    { query_parameter: { name: 'tenant' } },
  ]);
  rule.spec.subsets[0].trafficPolicy = {
    portLevelSettings: [{ port: { number: 18080 }, loadBalancer: { consistentHash: { useSourceIp: true } } }],
  };
  const items = [entry, rule, vs];
  assert.equal(analyze(items).clusters, 3);
  assert.deepEqual(compile(items).routes[0].virtual_hosts[0].routes.at(-1).route.hash_policy, [
    { connection_properties: { source_ip: true } },
  ]);
  const destinations = vs.spec.http.at(-1).route;
  destinations[0].weight = 50;
  destinations.push({ destination: { host: 'reviews.example.test', subset: 'canary' }, weight: 50 });
  assert.throws(() => analyze(items), /common hash key/);
  loadBalancer.consistentHash.httpHeaderName = 'x-tenant';
  assert.throws(() => analyze(items), /hash key|loadBalancer/);
});

test('dry-run gateway rules stay in shadow mode, including an empty ALLOW policy', () => {
  for (const protocol of ['HTTP', 'TCP']) {
    const items = edge(protocol);
    const preview = policy('preview', {});
    preview.metadata.annotations = { 'istio.io/dry-run': 'true' };
    items.push(preview);
    const filters = protocol === 'TCP' ? networkFilters : httpFilters;
    const config = filters(items)[0].typed_config;
    assert.equal(config.rules, undefined);
    assert.deepEqual(config.shadow_rules, { action: 'ALLOW', policies: {} });
    assert.notEqual(analyze(items, view).version, analyze(edge(protocol), view).version);
    items.push(policy('live', { rules: [{}] }));
    const both = filters(items)[0].typed_config;
    assert.deepEqual(Object.keys(both.rules.policies), ['default/live/0']);
    assert.deepEqual(both.shadow_rules, config.shadow_rules);
    preview.metadata.annotations['istio.io/dry-run'] = 'typo';
    assert.throws(() => compile(items, view), /dry-run/);
  }
});
