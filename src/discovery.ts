import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import * as grpc from '@grpc/grpc-js';
import pb from 'protobufjs';
import json from 'protobufjs/ext/protojson.js';
import schema from './envoy.json' with { type: 'json' };
import { compile, type Snapshot, type CompileOptions } from './compiler.js';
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
function encode(snapshot: Snapshot) {
  const groups = new Map<string, Entry[]>();
  for (const key of Object.keys(typeUrls) as (keyof typeof typeUrls)[]) {
    const type_url = typeUrls[key],
      type = root.lookupType(type_url.split('/')[1]);
    const entries = snapshot[key].map((item) => {
      const name = String(item.name ?? item.cluster_name);
      const value = Buffer.from(type.encode(json.fromJson(type, item)).finish());
      return { name, version: hash(value), resource: { type_url, value } };
    });
    groups.set(type_url, entries);
  }
  return {
    groups,
    version: hash(JSON.stringify([...groups].map(([url, entries]) => [url, entries.map((e) => e.version)]))),
  };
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
  options: { host?: string; nodeId?: string; delta?: boolean; staticListeners?: Snapshot['listeners'] } = {},
) {
  const host = options.host ?? '127.0.0.1';
  check(Number.isInteger(port) && port > 0 && port <= 65535, 'Invalid ADS port');
  check(isIP(host), 'ADS host must be an IP address');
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
  before: Map<string, string>;
  sent: boolean;
}
type Stream = grpc.ServerDuplexStream<Request, Response>;
export async function startControlPlane(input: string | readonly unknown[], options: ServerOptions = {}) {
  const { host = '127.0.0.1', port = 15010, onEvent } = options;
  check(isIP(host), 'ADS host must be an IP address');
  check(Number.isInteger(port) && port >= 0 && port <= 65535, 'Invalid ADS port');
  let current = encode(compile(input, options)),
    closed = false;
  const server = new grpc.Server();
  const clients = new Set<() => void>();
  function connect(call: Stream, delta: boolean) {
    const subscriptions = new Map<string, Subscription>();
    let sequence = 0,
      nodeId = '',
      paused = false;
    const pending = new Set<string>();
    function push(url: string, force = false) {
      const sub = subscriptions.get(url);
      if (!sub || call.cancelled) return;
      if (paused) {
        pending.add(url);
        return;
      }
      const entries = current.groups.get(url)!.filter((e) => sub.wildcard || sub.names.has(e.name));
      const next = new Map(entries.map((e) => [e.name, e.version]));
      const changed = entries.filter((e) => sub.known.get(e.name) !== e.version);
      const removed = [...new Set([...sub.known.keys(), ...sub.requested])].filter((name) => !next.has(name));
      sub.requested.clear();
      if (sub.sent && !force && !changed.length && !removed.length) return;
      sub.nonce = String(++sequence);
      sub.version = current.version;
      sub.sent = true;
      sub.before = sub.known;
      sub.known = next;
      const common = { type_url: url, nonce: sub.nonce };
      paused = !call.write(
        delta
          ? { ...common, system_version_info: sub.version, resources: changed, removed_resources: removed }
          : { ...common, version_info: sub.version, resources: entries.map((e) => e.resource) },
      );
      onEvent?.({ nodeId, typeUrl: url, kind: 'sent', nonce: sub.nonce, version: sub.version });
    }
    call.on('drain', () => {
      paused = false;
      for (const url of [...pending]) {
        pending.delete(url);
        push(url, true);
      }
    });
    const publish = () => {
      for (const url of current.groups.keys()) push(url);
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
      nodeId = req.node?.id || nodeId;
      const url = req.type_url;
      if (!current.groups.has(url)) {
        call.emit('error', { code: grpc.status.INVALID_ARGUMENT, details: 'Unknown resource type ' + url });
        return;
      }
      const previous = subscriptions.get(url);
      const sub: Subscription = previous ?? {
        names: new Set(),
        requested: new Set(),
        before: new Map(),
        wildcard: false,
        nonce: '',
        version: '',
        sent: false,
        known: new Map(Object.entries(req.initial_resource_versions ?? {})),
      };
      if (req.response_nonce && req.response_nonce === sub.nonce) {
        // A Delta NACK leaves the client at its previous set of resource versions.
        if (delta && req.error_detail) sub.known = new Map(sub.before);
        onEvent?.({
          nodeId,
          typeUrl: url,
          kind: req.error_detail ? 'nack' : 'ack',
          nonce: sub.nonce,
          version: sub.version,
          ...(req.error_detail && { error: req.error_detail.message }),
        });
      } else if (req.response_nonce && !delta) return;
      if (delta) {
        const add = req.resource_names_subscribe,
          remove = req.resource_names_unsubscribe;
        if (previous && !add.length && !remove.length) return;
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
            sub.known.delete(name);
            if (sub.wildcard) sub.requested.add(name);
            else sub.requested.delete(name);
          }
        }
        for (const name of sub.known.keys())
          if (!sub.wildcard && !sub.names.has(name)) sub.known.delete(name);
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
    server.bindAsync(address, grpc.ServerCredentials.createInsecure(), (err, p) =>
      err ? reject(err) : resolve(p),
    ),
  );
  return {
    port: boundPort,
    get version() {
      return current.version;
    },
    get connections() {
      return clients.size;
    },
    update(next: string | readonly unknown[]) {
      check(!closed, 'Control plane is closed');
      // Validate and serialize the entire candidate before any stream can see it.
      const candidate = encode(compile(next, options));
      if (candidate.version !== current.version) {
        current = candidate;
        for (const publish of clients) publish();
      }
      return current.version;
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
