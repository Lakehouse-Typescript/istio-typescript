import { key, parseManifests, type Labels, type Resource } from './manifest.js';
import { clustersFor, registry } from './registry.js';

export interface CompileOptions {
  namespace?: string;
  clusterDomain?: string;
  bind?: string;
  /** Select namespace/name for gateway mode. The default mode is mesh. */
  gateway?: string;
  labels?: Labels;
}

function covers(pattern: string, host: string) {
  return pattern === '*' || pattern === host || (pattern.startsWith('*.') && host.endsWith(pattern.slice(1)));
}

export function intersect(pattern: string, host: string, ns: string, gatewayNs: string) {
  const parts = pattern.split('/');
  if (parts.length === 2) {
    if (!['*', ns].includes(parts[0] === '.' ? gatewayNs : parts[0])) return;
    pattern = parts[1];
  }
  if (covers(pattern, host)) return host;
  if (covers(host, pattern)) return pattern;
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
