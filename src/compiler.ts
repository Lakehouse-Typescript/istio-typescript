import { authorizationFilters } from './authorization.js';
import { downstreamSocket } from './tls.js';
import { isIP } from 'node:net';
import {
  key,
  parseManifests,
  type Labels,
  type Resource,
  type DownstreamTls,
  type Match,
  type OfKind,
  type Target,
} from './manifest.js';
import {
  ads,
  check,
  clusterName,
  clustersFor,
  fqdn,
  httpHash,
  matches,
  of,
  registry,
  socket,
} from './registry.js';
import { forward, httpRoute } from './routes.js';

export interface CompileOptions {
  namespace?: string;
  clusterDomain?: string;
  bind?: string;
  /** Select namespace/name for gateway mode. The default mode is mesh. */
  gateway?: string;
  labels?: Labels;
}
export interface Snapshot {
  clusters: { name: string; [k: string]: unknown }[];
  endpoints: { cluster_name: string; [k: string]: unknown }[];
  routes: {
    name: string;
    virtual_hosts: { name: string; domains: string[]; routes: Record<string, unknown>[] }[];
    [k: string]: unknown;
  }[];
  listeners: { name: string; [k: string]: unknown }[];
  warnings: string[];
}
type VS = OfKind<'VirtualService'>;
interface Listener {
  port: number;
  tcp: boolean;
  bind: string;
  hosts: string[];
  tls?: DownstreamTls;
}
function gatewayName(name: string, ns: string) {
  return name === 'mesh' || name.includes('/') ? name : ns + '/' + name;
}
function covers(pattern: string, host: string) {
  return pattern === '*' || pattern === host || (pattern.startsWith('*.') && host.endsWith(pattern.slice(1)));
}
function intersect(pattern: string, host: string, ns: string, gatewayNs: string) {
  const parts = pattern.split('/');
  if (parts.length === 2) {
    if (!['*', ns].includes(parts[0] === '.' ? gatewayNs : parts[0])) return;
    pattern = parts[1];
  }
  if (covers(pattern, host)) return host;
  if (covers(host, pattern)) return pattern;
}
const typed = (type: string) => 'type.googleapis.com/envoy.extensions.filters.' + type;

export function compile(input: string | readonly unknown[], options: CompileOptions = {}): Snapshot {
  return compileResources(sortedResources(input), options);
}
export function sortedResources(input: string | readonly unknown[]) {
  // Kubernetes list order can change between relists. Preserve only the order inside each resource.
  return parseManifests(input).sort((a, b) => {
    const left = a.kind + '/' + key(a),
      right = b.kind + '/' + key(b);
    return left < right ? -1 : left > right ? 1 : 0;
  });
}
export function upstreams(resources: Resource[], options: CompileOptions) {
  const services = registry(
    resources,
    options.namespace ?? 'default',
    options.clusterDomain ?? 'cluster.local',
  );
  const assignments = clustersFor(services);
  // Route compilation needs aliases, ports and policies. Keep endpoint data in the assignments only.
  const routing = new Map(
    [...services].map(([name, service]) => [
      name,
      { ...service, ports: service.ports.map(({ number, protocol }) => ({ number, protocol })) },
    ]),
  );
  return { ...assignments, routing };
}
type Inputs = Pick<Snapshot, 'clusters' | 'endpoints'> & Pick<ReturnType<typeof upstreams>, 'routing'>;

export function compileResources(
  resources: Resource[],
  options: CompileOptions,
  inputs: Inputs = upstreams(resources, options),
): Snapshot {
  const namespace = options.namespace ?? 'default',
    domain = options.clusterDomain ?? 'cluster.local';
  const bind = options.bind ?? '127.0.0.1';
  check(isIP(bind), 'Listener bind must be an IP address');
  const selected = gatewayName(options.gateway ?? 'mesh', namespace);
  const { routing: services, clusters, endpoints } = inputs;
  const virtuals = of(resources, 'VirtualService'),
    gateways = of(resources, 'Gateway');
  const warnings: string[] = [];
  const policies = of(resources, 'AuthorizationPolicy');
  const gateway = gateways.find((g) => key(g) === selected);
  if (selected === 'mesh' && policies.length)
    warnings.push('AuthorizationPolicy applies to gateway listeners; this view serves outbound mesh traffic');
  for (const service of of(resources, 'Service')) {
    for (const port of service.spec.ports) {
      if (port.protocol && port.protocol !== 'TCP')
        warnings.push('Service ' + key(service) + ': skipped ' + port.protocol + ' port ' + port.port);
    }
  }
  const listeners = new Map<number, Listener>();
  function add(port: number, protocol: string, hosts: string[], address = bind, tls?: DownstreamTls) {
    const prior = listeners.get(port),
      tcp = protocol === 'TCP' || protocol === 'TLS';
    if (prior) {
      check(
        prior.tcp === tcp && prior.bind === address && JSON.stringify(prior.tls) === JSON.stringify(tls),
        'Conflicting listeners on port ' + port,
      );
      prior.hosts.push(...hosts);
    } else listeners.set(port, { port, tcp, tls, bind: address, hosts: [...hosts] });
  }
  if (selected === 'mesh') {
    for (const service of services.values())
      for (const p of service.ports) add(p.number, p.protocol, [service.host]);
  } else {
    const gw = gateway;
    check(gw, 'Unknown gateway ' + selected);
    for (const server of gw.spec.servers)
      add(server.port.number, server.port.protocol, server.hosts, options.bind ?? server.bind, server.tls);
  }
  function applies(v: VS, m: Match, port: number) {
    const names = m.gateways?.length ? m.gateways : v.spec.gateways?.length ? v.spec.gateways : ['mesh'];
    return (
      names.some((g) => gatewayName(g, v.metadata.namespace) === selected) &&
      (!m.port || m.port === port) &&
      (!m.sourceNamespace || m.sourceNamespace === namespace) &&
      matches(options.labels ?? {}, m.sourceLabels)
    );
  }
  function lookup(v: VS, d: Target['destination']) {
    const host = fqdn(d.host, v.metadata.namespace, domain);
    const service = services.get(host);
    check(service, key(v) + ': unknown destination ' + host);
    check(
      !d.subset || service.rule?.subsets?.some((s) => s.name === d.subset),
      key(v) + ': unknown subset ' + d.subset + ' for ' + host,
    );
    check(
      !d.port || service.ports.some((p) => p.number === d.port?.number),
      key(v) + ': unknown port ' + d.port?.number + ' for ' + host,
    );
    return service;
  }
  // Check references even when a route is shadowed or belongs to a different proxy view.
  for (const v of virtuals) {
    const gatewayRefs = new Set(v.spec.gateways);
    for (const r of [...(v.spec.http ?? []), ...(v.spec.tcp ?? [])]) {
      for (const target of r.route ?? []) lookup(v, target.destination);
      for (const match of r.match ?? []) for (const gateway of match.gateways ?? []) gatewayRefs.add(gateway);
    }
    for (const r of v.spec.http ?? []) {
      if (r.mirror) lookup(v, r.mirror);
      for (const mirror of r.mirrors ?? []) lookup(v, mirror.destination);
    }
    for (const ref of gatewayRefs) {
      const name = gatewayName(ref, v.metadata.namespace);
      if (name !== 'mesh' && !gateways.some((g) => key(g) === name))
        warnings.push(key(v) + ': unknown gateway ' + name);
    }
  }
  function resolve(v: VS, port: number) {
    return (d: Target['destination']) => {
      const service = lookup(v, d);
      const number = d.port?.number ?? (service.ports.length === 1 ? service.ports[0].number : port);
      check(
        service.ports.some((p) => p.number === number),
        key(v) + ': unknown port ' + number + ' for ' + service.host,
      );
      return clusterName(service.host, number, d.subset);
    };
  }
  function affinity(v: VS, targets: Target[] | undefined, port: number) {
    let keyPolicy: ReturnType<typeof httpHash>;
    if (!targets) return;
    for (const t of targets) {
      if (targets.length > 1 && !t.weight) continue;
      const d = t.destination,
        service = lookup(v, d);
      const number = d.port?.number ?? (service.ports.length === 1 ? service.ports[0].number : port);
      const hash = httpHash(service, number, d.subset);
      if (!hash) continue;
      check(
        !keyPolicy || JSON.stringify(hash) === JSON.stringify(keyPolicy),
        key(v) + ': weighted destinations require a common hash key',
      );
      keyPolicy = hash;
    }
    return keyPolicy;
  }
  const result: Snapshot = { clusters, endpoints, listeners: [], routes: [], warnings };
  const used = new Set<VS>();
  // Each exact mesh host can only match its registered service ports. Preserve
  // the resource order across wildcard and exact rules on every listener.
  const candidates = selected === 'mesh' && listeners.size > 1 ? new Map<number, VS[]>() : undefined;
  if (candidates) {
    for (const v of virtuals) {
      const ports = new Set<number>();
      const wildcard = v.spec.hosts.some((host) => host.startsWith('*'));
      if (!wildcard) {
        for (const host of v.spec.hosts) {
          const service = services.get(fqdn(host, v.metadata.namespace, domain));
          for (const p of service?.ports ?? []) ports.add(p.number);
        }
      }
      for (const port of wildcard ? listeners.keys() : ports) {
        const list = candidates.get(port);
        if (list) list.push(v);
        else candidates.set(port, [v]);
      }
    }
  }
  for (const l of listeners.values()) {
    const { port } = l,
      name = String(port);
    const vhosts = new Map<string, Snapshot['routes'][number]['virtual_hosts'][number]>();
    // Mesh listener hosts are concrete service names. Gateways can also carry namespace patterns.
    const meshHosts = selected === 'mesh' && virtuals.length ? new Set(l.hosts) : undefined;
    let tcp: Record<string, unknown> | undefined;
    for (const v of candidates ? (candidates.get(port) ?? []) : virtuals) {
      const ns = v.metadata.namespace;
      const hosts = new Set<string>();
      for (const h of v.spec.hosts) {
        const host = selected === 'mesh' ? fqdn(h, ns, domain) : h;
        if (meshHosts && !host.startsWith('*')) {
          if (meshHosts.has(host)) hosts.add(host);
          continue;
        }
        for (const allowed of l.hosts) {
          const common = intersect(allowed, host, ns, selected.split('/')[0]);
          if (common) hosts.add(common);
        }
      }
      if (!hosts.size) continue;
      if (l.tcp) {
        const rule = v.spec.tcp?.find((r) =>
          (r.match?.length ? r.match : [{}]).some((m) => applies(v, m, port)),
        );
        if (rule) {
          check(!tcp, 'Multiple TCP routes on port ' + port);
          tcp = forward(rule.route, resolve(v, port), true);
          used.add(v);
        }
        continue;
      }
      const routes = [];
      let terminal = false;
      for (const [i, r] of (v.spec.http ?? []).entries()) {
        for (const m of r.match?.length ? r.match : [{}]) {
          if (!applies(v, m, port)) continue;
          if (terminal) {
            warnings.push(key(v) + ': unreachable HTTP route ' + (r.name ?? i) + ' on port ' + port);
            continue;
          }
          routes.push(httpRoute(r, m, resolve(v, port), affinity(v, r.route, port)));
          terminal =
            (!m.uri || ('prefix' in m.uri && m.uri.prefix === '/')) &&
            !m.scheme &&
            !m.method &&
            !m.authority &&
            !Object.keys(m.headers ?? {}).length &&
            !Object.keys(m.withoutHeaders ?? {}).length &&
            !Object.keys(m.queryParams ?? {}).length;
        }
      }
      if (!routes.length) continue;
      used.add(v);
      for (const host of hosts) {
        check(!vhosts.has(host), 'Conflicting virtual services for ' + host + ' on port ' + port);
        const domains = selected === 'mesh' ? (services.get(host)?.aliases ?? [host]) : [host];
        vhosts.set(host, { name: host + ':' + port, domains, routes });
      }
    }
    if (selected === 'mesh') {
      for (const host of l.hosts) {
        const cluster = clusterName(host, port);
        if (l.tcp) {
          check(l.hosts.length === 1, 'TCP requires a distinct listener port per service: ' + port);
          tcp ??= { cluster };
        } else if (!vhosts.has(host)) {
          const hash = httpHash(services.get(host)!, port);
          vhosts.set(host, {
            name: host + ':' + port,
            domains: services.get(host)!.aliases,
            routes: [
              {
                match: { prefix: '/' },
                route: { cluster, timeout: '0s', ...(hash && { hash_policy: [hash] }) },
              },
            ],
          });
        }
      }
    }
    if (l.tcp) check(tcp, 'No matching TCP route for port ' + port);
    else {
      const domains = [...vhosts.values()].flatMap((v) => v.domains);
      check(new Set(domains).size === domains.length, 'Duplicate domain on port ' + port);
      if (!vhosts.size) warnings.push('No matching virtual hosts on port ' + port);
      result.routes.push({
        name,
        virtual_hosts: [...vhosts.values()],
        ignore_port_in_host_matching: true,
        max_direct_response_body_size_bytes: 1048576,
      });
    }
    const auth = authorizationFilters(policies, gateway, options.labels, l.tcp, l.tls?.mode === 'MUTUAL');
    const filter = l.tcp
      ? {
          name: 'envoy.filters.network.tcp_proxy',
          typed_config: {
            '@type': typed('network.tcp_proxy.v3.TcpProxy'),
            stat_prefix: 'tcp_' + port,
            ...tcp,
          },
        }
      : {
          name: 'envoy.filters.network.http_connection_manager',
          typed_config: {
            '@type': typed('network.http_connection_manager.v3.HttpConnectionManager'),
            stat_prefix: 'http_' + port,
            rds: { config_source: ads, route_config_name: name },
            http_filters: [
              ...auth,
              {
                name: 'envoy.filters.http.router',
                typed_config: { '@type': typed('http.router.v3.Router') },
              },
            ],
          },
        };
    result.listeners.push({
      name: l.bind + '_' + port,
      address: socket(l.bind, port),
      filter_chains: [{ ...downstreamSocket(l.tls, l.tcp), filters: [...(l.tcp ? auth : []), filter] }],
    });
  }
  for (const v of virtuals) if (!used.has(v)) warnings.push(key(v) + ': no applicable route for ' + selected);
  return result;
}
