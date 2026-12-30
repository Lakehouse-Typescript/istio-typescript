import { isDeepStrictEqual } from 'node:util';
import { compileResources, upstreams, type CompileOptions, type Snapshot } from './compiler.js';
import { key, type OfKind, type Resource } from './manifest.js';
import { clustersFor, fqdn, matches, of, registry, workloadSelector } from './registry.js';

export interface UpdateStats {
  mode: 'full' | 'endpoints' | 'routes' | 'unchanged';
  servicesRebuilt: number;
  resourcesEncoded: number;
}
export interface Compilation {
  resources: Resource[];
  snapshot: Snapshot;
  routing: ReturnType<typeof upstreams>['routing'];
  stats: UpdateStats;
}
const id = (r: Resource) => r.kind + '/' + key(r);

// Use both sides of a move: a relabeled pod or slice can leave one service and join another.
function changes(previous: Resource[], resources: Resource[], domain: string) {
  let routes = false;
  const before = new Map(previous.map((r) => [id(r), r]));
  const hosts = new Set<string>(),
    pods = new Set<string>();
  const podLabels = new Map<string, Resource['metadata']['labels'][]>();
  const workloads: OfKind<'WorkloadEntry'>[] = [];
  function inspect(r: Resource) {
    const ns = r.metadata.namespace;
    if (r.kind === 'VirtualService') routes = true;
    else if (r.kind === 'Pod') {
      pods.add(key(r));
      const labels = podLabels.get(ns) ?? [];
      labels.push(r.metadata.labels);
      podLabels.set(ns, labels);
    } else if (r.kind === 'EndpointSlice') {
      const name = r.metadata.labels['kubernetes.io/service-name'];
      if (name) hosts.add(fqdn(name, ns, domain));
    } else if (r.kind === 'WorkloadEntry') workloads.push(r);
    else return false;
    return true;
  }
  for (const r of resources) {
    const old = before.get(id(r));
    before.delete(id(r));
    if (old && isDeepStrictEqual(old, r)) continue;
    if (r.kind === 'ServiceEntry' && old?.kind === 'ServiceEntry') {
      const { endpoints: _old, ...a } = old.spec,
        { endpoints: _new, ...b } = r.spec;
      if (!isDeepStrictEqual(a, b)) return;
      for (const host of r.spec.hosts) hosts.add(host);
    } else if (!inspect(r) || (old && !inspect(old))) return;
  }
  for (const old of before.values()) if (!inspect(old)) return;
  if (routes) return hosts.size || pods.size || workloads.length ? undefined : 'routes';
  if (pods.size) {
    for (const service of of(resources, 'Service')) {
      const { namespace, name } = service.metadata;
      const selector = service.spec.selector;
      if (
        selector &&
        Object.keys(selector).length &&
        podLabels.get(namespace)?.some((labels) => matches(labels, selector))
      )
        hosts.add(fqdn(name, namespace, domain));
    }
    for (const slice of of(resources, 'EndpointSlice')) {
      if (
        slice.endpoints.some(
          ({ targetRef: ref }) =>
            ref?.kind === 'Pod' && pods.has((ref.namespace ?? slice.metadata.namespace) + '/' + ref.name),
        )
      )
        inspect(slice);
    }
  }
  if (workloads.length) {
    const select = workloadSelector(workloads);
    for (const entry of of(resources, 'ServiceEntry')) {
      const selector = entry.spec.workloadSelector;
      if (selector && select(entry.metadata.namespace, selector.labels).length)
        for (const host of entry.spec.hosts) hosts.add(host);
    }
  }
  return hosts;
}

export function reconcile(
  resources: Resource[],
  options: CompileOptions,
  previous?: Compilation,
): Compilation {
  const domain = options.clusterDomain ?? 'cluster.local';
  const hosts = previous && changes(previous.resources, resources, domain);
  if (!previous || !hosts) {
    const inputs = upstreams(resources, options);
    const snapshot = compileResources(resources, options, inputs);
    const { routing } = inputs;
    return {
      resources,
      routing,
      snapshot,
      stats: { mode: 'full', servicesRebuilt: routing.size, resourcesEncoded: 0 },
    };
  }
  const { routing } = previous;
  if (hosts === 'routes') {
    // Validate the whole route graph again, including shadowed routes and TCP listener actions.
    const { clusters, endpoints } = previous.snapshot;
    const snapshot = compileResources(resources, options, { routing, clusters, endpoints });
    return {
      resources,
      routing,
      snapshot,
      stats: { mode: 'routes', servicesRebuilt: 0, resourcesEncoded: 0 },
    };
  }
  const stats: UpdateStats = { mode: 'unchanged', servicesRebuilt: 0, resourcesEncoded: 0 };
  if (!hosts.size) return { resources, routing, snapshot: previous.snapshot, stats };
  const services = registry(resources, options.namespace ?? 'default', domain, hosts);
  if (!services.size) return { resources, routing, snapshot: previous.snapshot, stats };
  const partial = clustersFor(services, true);
  const clusters = new Map(partial.clusters.map((c) => [c.name, c]));
  const endpoints = new Map(partial.endpoints.map((e) => [e.cluster_name, e]));
  const old = previous.snapshot;
  const snapshot = {
    ...old,
    clusters: clusters.size ? old.clusters.map((c) => clusters.get(c.name) ?? c) : old.clusters,
    endpoints: endpoints.size ? old.endpoints.map((e) => endpoints.get(e.cluster_name) ?? e) : old.endpoints,
  };
  return {
    resources,
    routing,
    snapshot,
    stats: { mode: 'endpoints', servicesRebuilt: services.size, resourcesEncoded: 0 },
  };
}
