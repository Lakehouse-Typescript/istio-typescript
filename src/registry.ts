import { upstreamSocket } from './tls.js';
import { isIP } from 'node:net';
import {
  key,
  MeshError,
  milliseconds,
  type Labels,
  type OfKind,
  type Resource,
  type TrafficPolicy,
} from './manifest.js';

export const ads = Object.freeze({ ads: Object.freeze({}), resource_api_version: 'V3' });
export const socket = (address: string, port_value: number) => ({ socket_address: { address, port_value } });
export const seconds = (duration: string) => milliseconds(duration) / 1000 + 's';
export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new MeshError([message]);
}
export function matches(labels: Labels, selector: Labels = {}) {
  return Object.entries(selector).every(([k, v]) => Object.hasOwn(labels, k) && labels[k] === v);
}
export function fqdn(name: string, namespace: string, domain: string) {
  return name.includes('.') || name === '*' ? name : [name, namespace, 'svc', domain].join('.');
}
export function of<K extends Resource['kind']>(resources: Resource[], kind: K) {
  return resources.filter((r): r is OfKind<K> => r.kind === kind);
}
interface Endpoint {
  address: string;
  port: number;
  labels: Labels;
  weight: number;
}
export interface ServicePort {
  number: number;
  protocol: string;
  endpoints: Endpoint[];
}
export interface Service {
  host: string;
  namespace: string;
  aliases: string[];
  dns: boolean;
  ports: ServicePort[];
  rule?: OfKind<'DestinationRule'>['spec'];
}
export const clusterName = (host: string, port: number, subset = '') =>
  ['outbound', port, subset, host].join('|');

type Pod = OfKind<'Pod'>;

function append<T>(groups: Map<string, T[]>, name: string, item: T) {
  const group = groups.get(name);
  if (group) group.push(item);
  else groups.set(name, [item]);
}

function indexLabels<T>(items: Iterable<T>, labelsOf: (item: T) => Labels) {
  const index = new Map<string, Map<string, T[]>>();
  for (const item of items) {
    for (const [label, value] of Object.entries(labelsOf(item))) {
      let values = index.get(label);
      if (!values) {
        values = new Map();
        index.set(label, values);
      }
      append(values, value, item);
    }
  }
  return index;
}

function labelSelector<T>(
  groups: ReadonlyMap<string, T[] | Map<string, T>>,
  labelsOf: (item: T) => Labels,
  single: boolean,
) {
  const indexes = new Map<string, ReturnType<typeof indexLabels<T>>>();
  return (namespace: string, selector: Labels) => {
    const group = groups.get(namespace);
    if (!group) return [];
    const entries = Object.entries(selector);
    if (!entries.length) return [...group.values()];
    const match = (item: T) => matches(labelsOf(item), selector);
    // A single-service update cannot reuse the label index.
    if (single) return [...group.values()].filter(match);
    let index = indexes.get(namespace);
    if (!index) {
      index = indexLabels(group.values(), labelsOf);
      indexes.set(namespace, index);
    }
    // Every bucket preserves manifest order. Check all labels on the smallest one.
    let candidates: T[] | undefined;
    for (const [label, value] of entries) {
      const bucket = index.get(label)?.get(value);
      if (!bucket) return [];
      if (!candidates || bucket.length < candidates.length) candidates = bucket;
    }
    return candidates?.filter(match) ?? [];
  };
}

export function workloadSelector(workloads: OfKind<'WorkloadEntry'>[], single = false) {
  type Workload = OfKind<'WorkloadEntry'>['spec'] & { labels: Labels };
  const groups = new Map<string, Workload[]>();
  for (const { metadata, spec } of workloads) {
    append(groups, metadata.namespace, { ...spec, labels: { ...metadata.labels, ...spec.labels } });
  }
  return labelSelector(groups, (w) => w.labels, single);
}

function kubeIndex(resources: Resource[], single: boolean) {
  const slices = new Map<string, OfKind<'EndpointSlice'>[]>();
  const pods = new Map<string, Map<string, Pod>>();
  for (const r of resources) {
    const { namespace, name, labels } = r.metadata;
    if (r.kind === 'EndpointSlice') {
      const service = labels['kubernetes.io/service-name'];
      if (service) append(slices, namespace + '/' + service, r);
    } else if (r.kind === 'Pod') {
      let byName = pods.get(namespace);
      if (!byName) {
        byName = new Map();
        pods.set(namespace, byName);
      }
      byName.set(name, r);
    }
  }
  const select = labelSelector(pods, (pod) => pod.metadata.labels, single);
  return { slices, pods, select };
}

function kubePorts(service: OfKind<'Service'>, index: ReturnType<typeof kubeIndex>): ServicePort[] {
  const { namespace } = service.metadata;
  const { selector, publishNotReadyAddresses } = service.spec;
  const requireReady = !publishNotReadyAddresses;
  const slices = index.slices.get(key(service));
  const podByName = index.pods.get(namespace);
  // An empty Kubernetes selector selects no Pods. An empty workloadSelector matches all VMs.
  const pods = !slices && selector && Object.keys(selector).length ? index.select(namespace, selector) : [];
  return service.spec.ports
    .filter((p) => !p.protocol || p.protocol === 'TCP')
    .map((p) => {
      const hint = (p.appProtocol ?? p.name ?? '').split('-')[0].toUpperCase();
      const protocol = ['HTTP', 'HTTP2', 'GRPC'].includes(hint)
        ? hint
        : hint === 'KUBERNETES.IO/H2C'
          ? 'HTTP2'
          : 'TCP';
      const endpoints: Endpoint[] = [];
      if (slices) {
        for (const slice of slices) {
          const port = slice.ports?.find(
            (s) => (s.name ?? '') === (p.name ?? '') && (!s.protocol || s.protocol === 'TCP'),
          )?.port;
          if (!port) continue;
          for (const ep of slice.endpoints) {
            if (requireReady && ep.conditions?.ready === false) continue;
            const ref = ep.targetRef;
            const pod =
              ref?.kind === 'Pod' && (ref.namespace ?? namespace) === namespace
                ? podByName?.get(ref.name)
                : undefined;
            for (const address of ep.addresses)
              endpoints.push({ address, port, labels: pod?.metadata.labels ?? {}, weight: 1 });
          }
        }
      } else {
        for (const pod of pods) {
          const status = pod.status;
          if (
            pod.metadata.deletionTimestamp ||
            !status?.podIP ||
            (status.phase && status.phase !== 'Running') ||
            (requireReady && status.conditions?.some((c) => c.type === 'Ready' && c.status !== 'True'))
          )
            continue;
          const target = p.targetPort ?? p.port;
          const port =
            typeof target === 'number'
              ? target
              : pod.spec.containers
                  ?.flatMap((c) => c.ports ?? [])
                  .find((c) => c.name === target && (!c.protocol || c.protocol === 'TCP'))?.containerPort;
          if (port) endpoints.push({ address: status.podIP, port, labels: pod.metadata.labels, weight: 1 });
        }
      }
      return { number: p.port, protocol, endpoints };
    });
}
export function registry(
  resources: Resource[],
  namespace: string,
  domain: string,
  only?: ReadonlySet<string>,
) {
  const services = new Map<string, Service>();
  function add(service: Service) {
    check(!services.has(service.host), 'Duplicate service host ' + service.host);
    const numbers = service.ports.map((p) => p.number);
    check(new Set(numbers).size === numbers.length, service.host + ': duplicate service port');
    services.set(service.host, service);
  }
  let index: ReturnType<typeof kubeIndex> | undefined;
  const kubeServices = of(resources, 'Service');
  for (const r of kubeServices) {
    const { name, namespace: ns } = r.metadata;
    const host = fqdn(name, ns, domain);
    if (only && !only.has(host)) continue;
    const aliases = [host, name + '.' + ns + '.svc', name + '.' + ns];
    if (ns === namespace) aliases.push(name);
    if (r.spec.clusterIP && isIP(r.spec.clusterIP)) aliases.push(r.spec.clusterIP);
    index ??= kubeIndex(resources, only?.size === 1 || kubeServices.length === 1);
    const ports = kubePorts(r, index);
    if (ports.length) add({ host, namespace: ns, aliases, dns: false, ports });
  }
  const entries = of(resources, 'ServiceEntry');
  let selectWorkloads: ReturnType<typeof workloadSelector> | undefined;
  for (const r of entries) {
    const { spec, metadata } = r;
    if (only && !spec.hosts.some((host) => only.has(host))) continue;
    const dns = spec.resolution === 'DNS';
    let workloads = spec.endpoints;
    if (spec.workloadSelector) {
      selectWorkloads ??= workloadSelector(
        of(resources, 'WorkloadEntry'),
        only?.size === 1 || entries.length === 1,
      );
      workloads = selectWorkloads(metadata.namespace, spec.workloadSelector.labels);
    }
    check(
      new Set(spec.ports.map((p) => p.name)).size === spec.ports.length,
      key(r) + ': duplicate port name',
    );
    for (const host of spec.hosts) {
      const endpoints = workloads ?? (dns ? [{ address: host }] : []);
      const ports = spec.ports.map((p) => ({
        number: p.number,
        protocol: p.protocol,
        endpoints: endpoints.map((ep) => {
          check(dns || isIP(ep.address), key(r) + ': STATIC endpoints require IP addresses');
          return {
            address: ep.address,
            port: ep.ports?.[p.name] ?? p.targetPort ?? p.number,
            labels: ep.labels ?? {},
            weight: ep.weight || 1,
          };
        }),
      }));
      add({ host, namespace: metadata.namespace, aliases: [host], dns, ports });
    }
  }
  for (const r of of(resources, 'DestinationRule')) {
    const host = fqdn(r.spec.host, r.metadata.namespace, domain);
    if (only && !only.has(host)) continue;
    const service = services.get(host);
    check(service, key(r) + ': unknown service ' + host);
    check(!service.rule, host + ': multiple destination rules');
    for (const policy of [
      r.spec.trafficPolicy,
      ...(r.spec.subsets ?? []).map((subset) => subset.trafficPolicy),
    ]) {
      const numbers = policy?.portLevelSettings?.map((setting) => setting.port.number) ?? [];
      check(new Set(numbers).size === numbers.length, key(r) + ': duplicate port policy');
      for (const number of numbers)
        check(
          service.ports.some((p) => p.number === number),
          key(r) + ': unknown policy port ' + number,
        );
    }
    const names = r.spec.subsets?.map((s) => s.name) ?? [];
    check(new Set(names).size === names.length, key(r) + ': duplicate subset');
    service.rule = r.spec;
  }
  return services;
}

function policyFor(service: Pick<Service, 'rule'>, port: number, subset?: string): TrafficPolicy {
  function effective(p?: TrafficPolicy) {
    return p?.portLevelSettings?.find((s) => s.port.number === port) ?? p;
  }
  return {
    ...effective(service.rule?.trafficPolicy),
    ...effective(service.rule?.subsets?.find((s) => s.name === subset)?.trafficPolicy),
  };
}

export function httpHash(service: Pick<Service, 'rule'>, port: number, subset?: string) {
  const lb = policyFor(service, port, subset).loadBalancer;
  if (!lb || !('consistentHash' in lb)) return;
  const hash = lb.consistentHash;
  if (hash.httpHeaderName) return { header: { header_name: hash.httpHeaderName } };
  if (hash.httpQueryParameterName) return { query_parameter: { name: hash.httpQueryParameterName } };
  return { connection_properties: { source_ip: true } };
}
function policyFields(p: TrafficPolicy, host: string, protocol: string) {
  const { tcp, http } = p.connectionPool ?? {};
  const outlier = p.outlierDetection;
  const lb = p.loadBalancer && 'simple' in p.loadBalancer ? p.loadBalancer.simple : undefined;
  const hash =
    p.loadBalancer && 'consistentHash' in p.loadBalancer ? p.loadBalancer.consistentHash : undefined;
  check(!hash || protocol !== 'TCP', host + ': consistent hashing requires an HTTP service port');
  const timeout = tcp?.connectTimeout ?? '10s';
  check(milliseconds(timeout) > 0, 'connectTimeout must be positive');
  return {
    ...upstreamSocket(p.tls, host, protocol),
    connect_timeout: seconds(timeout),
    lb_policy: hash ? 'RING_HASH' : !lb || lb === 'LEAST_CONN' ? 'LEAST_REQUEST' : lb,
    ...(hash && { ring_hash_lb_config: { minimum_ring_size: hash.ringHash?.minimumRingSize ?? 1024 } }),
    ...(p.connectionPool && {
      circuit_breakers: {
        thresholds: [
          {
            max_connections: tcp?.maxConnections || 2147483647,
            max_pending_requests: http?.http1MaxPendingRequests || 2147483647,
            max_requests: http?.http2MaxRequests || 2147483647,
            max_retries: http?.maxRetries || 2147483647,
          },
        ],
      },
    }),
    ...(outlier && {
      outlier_detection: {
        consecutive_5xx: outlier.consecutive5xxErrors ?? 5,
        enforcing_consecutive_5xx: outlier.consecutive5xxErrors === 0 ? 0 : 100,
        interval: seconds(outlier.interval ?? '10s'),
        base_ejection_time: seconds(outlier.baseEjectionTime ?? '30s'),
        max_ejection_percent: outlier.maxEjectionPercent ?? 10,
      },
    }),
  };
}
export function clustersFor(services: Map<string, Service>, endpointsOnly = false) {
  const clusters = [],
    endpoints = [];
  for (const service of services.values()) {
    for (const port of service.ports) {
      for (const subset of [undefined, ...(service.rule?.subsets ?? [])]) {
        const name = clusterName(service.host, port.number, subset?.name);
        const selected = port.endpoints.filter((e) => matches(e.labels, subset?.labels));
        const unique = new Map(selected.map((e) => [e.address + '|' + e.port, e]));
        const lb_endpoints = [...unique.values()].map((e) => ({
          endpoint: { address: socket(e.address, e.port) },
          load_balancing_weight: e.weight,
        }));
        check(
          lb_endpoints.reduce((sum, e) => sum + e.load_balancing_weight, 0) <= 4294967295,
          name + ': endpoint weights overflow',
        );
        const assignment = { cluster_name: name, endpoints: lb_endpoints.length ? [{ lb_endpoints }] : [] };
        if (!service.dns) endpoints.push(assignment);
        if (endpointsOnly && !service.dns) continue;
        clusters.push({
          name,
          ...policyFields(policyFor(service, port.number, subset?.name), service.host, port.protocol),
          ...(['GRPC', 'HTTP2'].includes(port.protocol) && { http2_protocol_options: {} }),
          ...(service.dns
            ? { type: 'STRICT_DNS', load_assignment: assignment, dns_lookup_family: 'AUTO' }
            : { type: 'EDS', eds_cluster_config: { eds_config: ads, service_name: name } }),
        });
      }
    }
  }
  return { clusters, endpoints };
}
