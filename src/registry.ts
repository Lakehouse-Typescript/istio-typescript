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

function kubePorts(service: OfKind<'Service'>, resources: Resource[]): ServicePort[] {
  const { name, namespace } = service.metadata;
  const pods = of(resources, 'Pod').filter((p) => p.metadata.namespace === namespace);
  const podByName = new Map(pods.map((p) => [p.metadata.name, p]));
  const slices = of(resources, 'EndpointSlice').filter(
    (s) => s.metadata.namespace === namespace && s.metadata.labels['kubernetes.io/service-name'] === name,
  );
  return service.spec.ports.map((p) => {
    const hint = (p.appProtocol ?? p.name ?? '').split('-')[0].toUpperCase();
    const protocol = ['HTTP', 'HTTP2', 'GRPC'].includes(hint)
      ? hint
      : hint === 'KUBERNETES.IO/H2C'
        ? 'HTTP2'
        : 'TCP';
    const endpoints: Endpoint[] = [];
    if (slices.length) {
      for (const slice of slices) {
        const port = slice.ports?.find((s) => (s.name ?? '') === (p.name ?? ''))?.port;
        if (!port) continue;
        for (const ep of slice.endpoints) {
          if (ep.conditions?.ready === false) continue;
          const ref = ep.targetRef;
          const pod =
            ref?.kind === 'Pod' && (ref.namespace ?? namespace) === namespace
              ? podByName.get(ref.name)
              : undefined;
          for (const address of ep.addresses)
            endpoints.push({ address, port, labels: pod?.metadata.labels ?? {}, weight: 1 });
        }
      }
    } else if (service.spec.selector && Object.keys(service.spec.selector).length) {
      for (const pod of pods) {
        const status = pod.status;
        if (
          pod.metadata.deletionTimestamp ||
          !matches(pod.metadata.labels, service.spec.selector) ||
          !status?.podIP ||
          (status.phase && status.phase !== 'Running') ||
          status.conditions?.some((c) => c.type === 'Ready' && c.status !== 'True')
        )
          continue;
        const target = p.targetPort ?? p.port;
        const port =
          typeof target === 'number'
            ? target
            : pod.spec.containers?.flatMap((c) => c.ports ?? []).find((c) => c.name === target)
                ?.containerPort;
        if (port) endpoints.push({ address: status.podIP, port, labels: pod.metadata.labels, weight: 1 });
      }
    }
    return { number: p.port, protocol, endpoints };
  });
}
export function registry(resources: Resource[], namespace: string, domain: string) {
  const services = new Map<string, Service>();
  function add(service: Service) {
    check(!services.has(service.host), 'Duplicate service host ' + service.host);
    const numbers = service.ports.map((p) => p.number);
    check(new Set(numbers).size === numbers.length, service.host + ': duplicate service port');
    services.set(service.host, service);
  }
  for (const r of of(resources, 'Service')) {
    const { name, namespace: ns } = r.metadata;
    const host = fqdn(name, ns, domain);
    const aliases = [host, name + '.' + ns + '.svc', name + '.' + ns];
    if (ns === namespace) aliases.push(name);
    if (r.spec.clusterIP && isIP(r.spec.clusterIP)) aliases.push(r.spec.clusterIP);
    add({ host, namespace: ns, aliases, dns: false, ports: kubePorts(r, resources) });
  }
  for (const r of of(resources, 'ServiceEntry')) {
    const { spec, metadata } = r;
    const dns = spec.resolution === 'DNS';
    const workloads = spec.workloadSelector
      ? of(resources, 'WorkloadEntry')
          .filter((w) => w.metadata.namespace === metadata.namespace)
          .map((w) => ({ ...w.spec, labels: { ...w.metadata.labels, ...w.spec.labels } }))
          .filter((w) => matches(w.labels, spec.workloadSelector!.labels))
      : spec.endpoints;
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

function policyFields(
  base: TrafficPolicy | undefined,
  subset: TrafficPolicy | undefined,
  port: number,
  host: string,
  protocol: string,
) {
  function effective(p?: TrafficPolicy) {
    return p?.portLevelSettings?.find((s) => s.port.number === port) ?? p;
  }
  const p: TrafficPolicy = { ...effective(base), ...effective(subset) };
  const { tcp, http } = p.connectionPool ?? {};
  const outlier = p.outlierDetection;
  const lb = p.loadBalancer?.simple;
  const timeout = tcp?.connectTimeout ?? '10s';
  check(milliseconds(timeout) > 0, 'connectTimeout must be positive');
  return {
    ...upstreamSocket(p.tls, host, protocol),
    connect_timeout: seconds(timeout),
    lb_policy: !lb || lb === 'LEAST_CONN' ? 'LEAST_REQUEST' : lb,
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
export function clustersFor(services: Map<string, Service>) {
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
        clusters.push({
          name,
          ...policyFields(
            service.rule?.trafficPolicy,
            subset?.trafficPolicy,
            port.number,
            service.host,
            port.protocol,
          ),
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
