import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import * as grpc from '@grpc/grpc-js';
import pb from 'protobufjs';
import json from 'protobufjs/ext/protojson.js';
import schema from './envoy.json' with { type: 'json' };
import { isDeepStrictEqual } from 'node:util';
import { reconcile, type Compilation } from './incremental.js';
import { compile, sortedResources, type Snapshot, type CompileOptions } from './compiler.js';
import { upstreamSocket } from './tls.js';
import {
  viewOptions,
  verifyClient,
  type WorkloadView,
  type AdsClientTls,
  type AdsServerTls,
} from './views.js';
import { ads, check, socket } from './registry.js';

const root = pb.Root.fromJSON(schema).resolveAll();
const service = 'envoy.service.discovery.v3.';
export const typeUrls = {
  clusters: 'type.googleapis.com/envoy.config.cluster.v3.Cluster',
  endpoints: 'type.googleapis.com/envoy.config.endpoint.v3.ClusterLoadAssignment',
  listeners: 'type.googleapis.com/envoy.config.listener.v3.Listener',
  routes: 'type.googleapis.com/envoy.config.route.v3.RouteConfiguration',
} as const;
interface Request {
  node?: { id: string };
  type_url: string;
  response_nonce: string;
  error_detail?: { message: string };
  resource_names: string[];
  resource_names_subscribe: string[];
  resource_names_unsubscribe: string[];
  initial_resource_versions: Record<string, string>;
}
type Response = Record<string, unknown>;
function method(delta: boolean): grpc.MethodDefinition<Request, Response> {
  const prefix = delta ? 'DeltaDiscovery' : 'Discovery';
  const request = root.lookupType(service + prefix + 'Request'),
    response = root.lookupType(service + prefix + 'Response');
  return {
    path:
      '/' + service + 'AggregatedDiscoveryService/' + (delta ? 'Delta' : 'Stream') + 'AggregatedResources',
    requestStream: true,
    responseStream: true,
    requestSerialize: (value) => Buffer.from(request.encode(value).finish()),
    requestDeserialize: (bytes) => request.decode(bytes) as unknown as Request,
    responseSerialize: (value) => Buffer.from(response.encode(value).finish()),
    responseDeserialize: (bytes) => response.toObject(response.decode(bytes)),
  };
}
export const definition = { stream: method(false), delta: method(true) };
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex').slice(0, 24);
interface Entry {
  name: string;
  version: string;
  resource: { type_url: string; value: Buffer };
}
interface Encoded {
  groups: Map<string, Entry[]>;
  version: string;
  snapshot: Snapshot;
  resourcesEncoded: number;
}
function encode(snapshot: Snapshot, previous?: Encoded): Encoded {
  if (snapshot === previous?.snapshot) return { ...previous, resourcesEncoded: 0 };
  let resourcesEncoded = 0;
  const groups = new Map<string, Entry[]>();
  for (const key of Object.keys(typeUrls) as (keyof typeof typeUrls)[]) {
    const type_url = typeUrls[key],
      type = root.lookupType(type_url.split('/')[1]);
    const old = previous?.groups.get(type_url);
    if (old && previous?.snapshot[key] === snapshot[key]) {
      groups.set(type_url, old);
      continue;
    }
    const byName = new Map(old?.map((e, i) => [e.name, { entry: e, item: previous!.snapshot[key][i] }]));
    const entries = snapshot[key].map((item) => {
      const name = String(item.name ?? item.cluster_name);
      const cached = byName.get(name);
      if (cached && isDeepStrictEqual(cached.item, item)) return cached.entry;
      resourcesEncoded++;
      const value = Buffer.from(type.encode(json.fromJson(type, item)).finish());
      return { name, version: hash(value), resource: { type_url, value } };
    });
    groups.set(type_url, entries);
  }
  return {
    groups,
    snapshot,
    resourcesEncoded,
    version: hash(JSON.stringify([...groups].map(([url, entries]) => [url, entries.map((e) => e.version)]))),
  };
}
interface View extends Encoded {
  compilation: Compilation;
}
function prepare(
  resources: ReturnType<typeof sortedResources>,
  options: CompileOptions,
  previous?: View,
): View {
  const compilation = reconcile(resources, options, previous?.compilation);
  const encoded = encode(compilation.snapshot, previous);
  compilation.stats.resourcesEncoded = encoded.resourcesEncoded;
  return { ...encoded, compilation };
}
export function analyze(input: string | readonly unknown[], options?: CompileOptions) {
  const snapshot = compile(input, options);
  const { version } = encode(snapshot);
  return {
    version,
    warnings: snapshot.warnings,
    clusters: snapshot.clusters.length,
    endpoints: snapshot.endpoints.length,
    listeners: snapshot.listeners.length,
    routes: snapshot.routes.length,
  };
}

export function bootstrap(
  port = 15010,
  options: {
    host?: string;
    adsTls?: AdsClientTls;
    nodeId?: string;
    delta?: boolean;
    staticListeners?: Snapshot['listeners'];
  } = {},
) {
  const host = options.host ?? '127.0.0.1';
  check(Number.isInteger(port) && port > 0 && port <= 65535, 'Invalid ADS port');
  check(isIP(host), 'ADS host must be an IP address');
  const tls = options.adsTls;
  check(!tls || !!tls.caCertificates, 'ADS TLS requires caCertificates');
  check(
    !tls || !!tls.clientCertificate === !!tls.privateKey,
    'Provide both ADS client certificate and private key',
  );
  const transport = tls
    ? upstreamSocket(
        tls.clientCertificate
          ? {
              mode: 'MUTUAL',
              caCertificates: tls.caCertificates,
              clientCertificate: tls.clientCertificate,
              privateKey: tls.privateKey!,
            }
          : { mode: 'SIMPLE', caCertificates: tls.caCertificates },
        tls.serverName ?? host,
        'GRPC',
      )
    : {};
  return {
    node: {
      id: options.nodeId ?? 'sidecar~127.0.0.1~local.default~default.svc.cluster.local',
      cluster: 'istio-typescript',
    },
    static_resources: {
      ...(options.staticListeners && { listeners: options.staticListeners }),
      clusters: [
        {
          name: 'xds-grpc',
          ...transport,
          type: 'STATIC',
          connect_timeout: '5s',
          http2_protocol_options: {},
          load_assignment: {
            cluster_name: 'xds-grpc',
            endpoints: [{ lb_endpoints: [{ endpoint: { address: socket(host, port) } }] }],
          },
        },
      ],
    },
    dynamic_resources: {
      cds_config: ads,
      ...(!options.staticListeners && { lds_config: ads }),
      ads_config: {
        api_type: options.delta ? 'DELTA_GRPC' : 'GRPC',
        transport_api_version: 'V3',
        set_node_on_first_message_only: true,
        grpc_services: [{ envoy_grpc: { cluster_name: 'xds-grpc' } }],
      },
    },
  };
}
export interface DiscoveryEvent {
  nodeId: string;
  typeUrl: string;
  nonce: string;
  kind: 'sent' | 'ack' | 'nack';
  version: string;
  error?: string;
}
export interface ServerOptions extends CompileOptions {
  views?: Record<string, WorkloadView>;
  adsTls?: AdsServerTls;
  host?: string;
  port?: number;
  onEvent?: (event: DiscoveryEvent) => void;
}
interface Subscription {
  names: Set<string>;
  requested: Set<string>;
  wildcard: boolean;
  nonce: string;
  version: string;
  known: Map<string, string>;
  // Only the most recent write to a name can invalidate the speculative client state.
  owner: Map<string, string>;
  inflight: Map<string, { version: string; names: string[] }>;
  deferred: boolean;
  sent: boolean;
}
type Stream = grpc.ServerDuplexStream<Request, Response>;
export async function startControlPlane(input: string | readonly unknown[], options: ServerOptions = {}) {
  const { host = '127.0.0.1', port = 15010, onEvent } = options;
  check(isIP(host), 'ADS host must be an IP address');
  check(Number.isInteger(port) && port >= 0 && port <= 65535, 'Invalid ADS port');
  const configs = viewOptions(options);
  const named = options.views !== undefined;
  const tls = options.adsTls;
  const credentials = tls
    ? grpc.ServerCredentials.createSsl(
        tls.clientCa ?? null,
        [{ cert_chain: tls.cert, private_key: tls.key }],
        !!tls.clientCa,
      )
    : grpc.ServerCredentials.createInsecure();
  function buildViews(source: string | readonly unknown[], previous?: Map<string, View>) {
    const resources = sortedResources(source);
    const views = new Map<string, View>();
    for (const [name, config] of configs) views.set(name, prepare(resources, config, previous?.get(name)));
    const version = named
      ? hash(JSON.stringify([...views].map(([id, v]) => [id, v.version])))
      : views.get('')!.version;
    return { views, version };
  }
  let state = buildViews(input),
    closed = false;
  const server = new grpc.Server();
  const clients = new Set<() => void>();
  function connect(call: Stream, delta: boolean) {
    const subscriptions = new Map<string, Subscription>();
    let sequence = 0,
      nodeId = '',
      paused = false;
    const pending = new Set<string>();
    let selected: string | undefined,
      ended = false;
    function reject(code: grpc.status, details: string) {
      ended = true;
      call.emit('error', { code, details });
    }
    function push(url: string, force = false) {
      const sub = subscriptions.get(url);
      if (!sub || call.cancelled || ended || selected === undefined) return;
      const current = state.views.get(selected)!;
      if (paused) {
        pending.add(url);
        return;
      }
      if (delta && sub.inflight.size >= 64) {
        sub.deferred = true;
        return;
      }
      sub.deferred = false;
      const entries = current.groups.get(url)!.filter((e) => sub.wildcard || sub.names.has(e.name));
      const next = new Map(entries.map((e) => [e.name, e.version]));
      const changed = entries.filter((e) => sub.known.get(e.name) !== e.version);
      const removed = [...new Set([...sub.known.keys(), ...sub.requested])].filter((name) => !next.has(name));
      sub.requested.clear();
      if (sub.sent && !force && !changed.length && !removed.length) return;
      sub.nonce = String(++sequence);
      sub.version = current.version;
      sub.sent = true;
      if (delta) {
        const names = [...changed.map((e) => e.name), ...removed];
        sub.inflight.set(sub.nonce, { version: sub.version, names });
        for (const name of names) sub.owner.set(name, sub.nonce);
      }
      sub.known = next;
      const common = { type_url: url, nonce: sub.nonce };
      paused = !call.write(
        delta
          ? { ...common, system_version_info: sub.version, resources: changed, removed_resources: removed }
          : { ...common, version_info: sub.version, resources: entries.map((e) => e.resource) },
      );
      onEvent?.({ nodeId, typeUrl: url, kind: 'sent', nonce: sub.nonce, version: sub.version });
      // Envoy warms a replaced EDS cluster with a fresh assignment, even when its
      // endpoint bytes and its existing subscription are both unchanged.
      if (url === typeUrls.clusters && changed.length) {
        const eds = subscriptions.get(typeUrls.endpoints);
        if (eds) {
          const assigned = new Set(current.groups.get(typeUrls.endpoints)!.map((e) => e.name));
          for (const entry of changed) if (assigned.has(entry.name)) eds.known.delete(entry.name);
          push(typeUrls.endpoints);
        }
      }
    }
    call.on('drain', () => {
      paused = false;
      for (const url of [...pending]) {
        pending.delete(url);
        push(url, true);
      }
    });
    const publish = () => {
      if (selected !== undefined) for (const url of state.views.get(selected)!.groups.keys()) push(url);
    };
    clients.add(publish);
    const cleanup = () => clients.delete(publish);
    call
      .on('error', cleanup)
      .on('cancelled', cleanup)
      .on('close', cleanup)
      .on('end', () => {
        cleanup();
        call.end();
      });
    call.on('data', (req: Request) => {
      if (ended) return;
      if (selected === undefined) {
        nodeId = req.node?.id ?? '';
        const id = named ? nodeId : '';
        const config = configs.get(id);
        if (
          !config ||
          (config.clientDnsName &&
            !verifyClient(config.clientDnsName, call.getAuthContext().sslPeerCertificate?.raw))
        )
          return reject(grpc.status.PERMISSION_DENIED, 'No authorized workload view for this node');
        selected = id;
      } else if (req.node?.id && req.node.id !== nodeId) {
        return reject(grpc.status.INVALID_ARGUMENT, 'Node identity changed within an ADS stream');
      }
      const current = state.views.get(selected)!;
      const url = req.type_url;
      if (!current.groups.has(url)) {
        return reject(grpc.status.INVALID_ARGUMENT, 'Unknown resource type ' + url);
      }
      const previous = subscriptions.get(url);
      const sub: Subscription = previous ?? {
        names: new Set(),
        requested: new Set(),
        owner: new Map(),
        inflight: new Map(),
        deferred: false,
        wildcard: false,
        nonce: '',
        version: '',
        sent: false,
        known: new Map(Object.entries(req.initial_resource_versions ?? {})),
      };
      const nonce = req.response_nonce;
      const response = delta
        ? sub.inflight.get(nonce)
        : nonce && nonce === sub.nonce
          ? { version: sub.version, names: [] }
          : undefined;
      let repair = false;
      if (response) {
        sub.inflight.delete(nonce);
        for (const name of response.names) {
          if (sub.owner.get(name) !== nonce) continue;
          sub.owner.delete(name);
          if (req.error_detail) {
            // Retry both additions and tombstones. A NACK can represent partial acceptance.
            sub.known.delete(name);
            sub.requested.add(name);
            repair ||= response.version !== current.version;
          }
        }
        onEvent?.({
          nodeId,
          typeUrl: url,
          kind: req.error_detail ? 'nack' : 'ack',
          nonce,
          version: response.version,
          ...(req.error_detail && { error: req.error_detail.message }),
        });
      } else if (nonce && !delta) return;
      if (delta) {
        const add = req.resource_names_subscribe,
          remove = req.resource_names_unsubscribe;
        if (previous && !add.length && !remove.length) {
          if (repair || sub.deferred) push(url);
          return;
        }
        if (!previous && !add.length && !remove.length) sub.wildcard = true;
        for (const name of add) {
          if (name === '*') sub.wildcard = true;
          else {
            sub.names.add(name);
            sub.requested.add(name);
            if (previous) sub.known.delete(name);
          }
        }
        for (const name of remove) {
          if (name === '*') sub.wildcard = false;
          else {
            sub.names.delete(name);
            sub.owner.delete(name);
            sub.known.delete(name);
            if (sub.wildcard) sub.requested.add(name);
            else sub.requested.delete(name);
          }
        }
        if (!sub.wildcard) {
          for (const map of [sub.known, sub.owner, sub.requested]) {
            for (const name of map.keys()) if (!sub.names.has(name)) map.delete(name);
          }
        }
      } else {
        const names = new Set(req.resource_names);
        if (previous && names.size === sub.names.size && [...names].every((n) => sub.names.has(n))) return;
        sub.wildcard = names.has('*') || (!names.size && !previous);
        sub.names = names;
      }
      subscriptions.set(url, sub);
      push(url, !delta);
    });
  }
  server.addService(definition, {
    stream: (s: Stream) => connect(s, false),
    delta: (s: Stream) => connect(s, true),
  });
  const address = (isIP(host) === 6 ? '[' + host + ']' : host) + ':' + port;
  const boundPort = await new Promise<number>((resolve, reject) =>
    server.bindAsync(address, credentials, (err, p) => (err ? reject(err) : resolve(p))),
  );
  return {
    port: boundPort,
    get version() {
      return state.version;
    },
    get viewVersions() {
      return Object.fromEntries([...state.views].map(([id, v]) => [id, v.version]));
    },
    get lastUpdate() {
      const stats = [...state.views.values()].map((v) => v.compilation.stats);
      return {
        mode:
          stats.find((s) => s.mode === 'full')?.mode ??
          stats.find((s) => s.mode === 'endpoints')?.mode ??
          stats.find((s) => s.mode === 'routes')?.mode ??
          'unchanged',
        servicesRebuilt: stats.reduce((n, s) => n + s.servicesRebuilt, 0),
        resourcesEncoded: stats.reduce((n, s) => n + s.resourcesEncoded, 0),
      };
    },
    get connections() {
      return clients.size;
    },
    update(next: string | readonly unknown[]) {
      check(!closed, 'Control plane is closed');
      // Validate and serialize the entire candidate before any stream can see it.
      const candidate = buildViews(next, state.views);
      const changed = candidate.version !== state.version;
      state = candidate;
      if (changed) {
        for (const publish of clients) publish();
      }
      return state.version;
    },
    close() {
      if (!closed) {
        closed = true;
        clients.clear();
        server.forceShutdown();
      }
    },
  };
}
