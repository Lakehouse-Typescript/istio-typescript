# Configuring Istio routes and Envoy discovery

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line) · [Features](FEATURES.md)

- [Inspect a manifest](#inspect-a-manifest)
- [Run with Envoy](#run-with-envoy)
- [Embed the control plane](#embed-the-control-plane)
- [Discover Kubernetes workloads](#discover-kubernetes-workloads)
- [Authorize gateway traffic](#authorize-gateway-traffic)
- [Compatibility](#compatibility)
- [Handle errors](#handle-errors)
- [Development](#development)

The installed command is `istio`. Its aliases are `istio-ts` and `istio-typescript`.

The [local demo](README.md#try-it-locally) uses loopback ports 18080, 18081 and 18082.

## Inspect a manifest

Start with the [reviews manifest](examples/reviews.yaml). Compare its route
rules with the generated configuration before [starting Envoy](#run-with-envoy).

Use `analyze` for a quick check before generating the full Envoy
configuration. For the bundled reviews manifest, expect an empty
`warnings` list, one listener, and one route.

```sh
npm run build
node dist/cli.js analyze -f examples/reviews.yaml
node dist/cli.js compile -f examples/reviews.yaml
```

Analysis reports resource counts, warnings, and a version derived from the encoded resources. Compilation prints the listener, route, cluster, and endpoint configuration as JSON. Use repeated `-f` arguments for a set of files, a directory for its top-level YAML and JSON files, or `-f -` for standard input.

To try a routing change, edit a copy of `examples/reviews.yaml` and run
`analyze` on both files separately. Compare the versions to see whether
the generated configuration changed. Use `compile` to inspect the selected
cluster and rewritten path for the preview header.

## Run with Envoy

Start the discovery service in one terminal.

```sh
node dist/cli.js serve -f examples/reviews.yaml --watch --verbose
```

Generate a bootstrap and run Envoy in a second terminal.

```sh
node dist/cli.js bootstrap > /tmp/reviews-bootstrap.json
envoy -c /tmp/reviews-bootstrap.json --concurrency 1
```

Check the example service's direct response. The proxy answers this route itself.

```sh
curl -fsS -H 'Host: reviews.example.test' http://127.0.0.1:18080/health
```

Expect `ready`. Edit the response body in the YAML and repeat the request. The watcher checks every 500 ms, compiles and encodes a candidate in memory, and publishes changed resources. The last valid snapshot remains active during invalid file edits. Verbose output reports each stream's send, ACK, and NACK events. Envoy applies resource types independently.

The default bootstrap uses State of the World ADS. Add `--delta` to select Delta ADS. For envoy-typescript 0.2.0, use `bootstrap -f examples/reviews.yaml` to supply listeners at startup. Clusters, endpoints, and routes stay dynamic in this mode. Regenerate that bootstrap for listener changes.

## Embed the control plane

After `npm run build`, save this example as `plane.mjs` in the checkout and
run `node plane.mjs`. The example starts discovery on an available port,
prints a Delta ADS bootstrap, applies a manifest change and closes the
listener. You can run it independently of the Envoy proxy and the demo
backends.

```ts
import { readFileSync } from 'node:fs';
import { startControlPlane, bootstrap } from 'istio-typescript';

const source = readFileSync('examples/reviews.yaml', 'utf8');
const server = await startControlPlane(source, { port: 0 });
try {
  console.log(bootstrap(server.port, { delta: true }));
  console.log(server.update(source.replace('string: ready', 'string: healthy')));
} finally {
  server.close();
}
```

Use `parseManifests` for typed resources, `compile` for a snapshot, and `analyze` for validation including protobuf encoding. Each accepts YAML text or an array of objects. `MeshError.diagnostics` lists manifest problems. Set `namespace`, `clusterDomain`, and `labels` to describe the source workload. The default server publishes one shared workload view.

### Serve multiple workloads over mutual TLS

Save the following map as `views.json`. Each key is the Envoy node ID. The server selects a view on the first message and keeps it for the stream. Each view inherits the server's compilation settings and can override its namespace, labels, cluster domain, bind address and gateway.

```json
{
  "blue": { "namespace": "shop", "labels": { "track": "blue" }, "clientDnsName": "blue.shop.test" },
  "green": { "namespace": "shop", "labels": { "track": "green" }, "clientDnsName": "green.shop.test" }
}
```

Use a server certificate for `ads.shop.test` and a client certificate for `blue.shop.test`. The server reads its certificate, key and client CA locally. The bootstrap refers to files on the Envoy host.

```sh
node dist/cli.js serve -f examples/reviews.yaml --views views.json \
  --ads-cert server.crt --ads-key server.key --ads-ca clients.pem
```

```sh
node dist/cli.js bootstrap --delta --node-id blue --ads-server-name ads.shop.test \
  --ads-ca servers.pem --ads-cert blue.crt --ads-key blue.key > /tmp/blue.json
envoy -c /tmp/blue.json --concurrency 1
```

In the SDK, pass `views` and `adsTls: { cert, key, clientCa }` as server options with PEM buffers. For server-only TLS, supply `cert` and `key`. For mutual TLS, add `clientCa`. A node ID selects configuration. Set `clientDnsName` for each protected view to require an exact DNS subject alternative name in a verified client certificate. Use `bootstrap(port, { nodeId, adsTls: { caCertificates, serverName, clientCertificate, privateKey } })` with proxy-local paths.

The server validates all views before publishing an update. Inspect `server.version` for the combined version and `server.viewVersions` for each node. Delta ADS tracks each outstanding response by nonce and retries rejected resources that still need delivery. Each subscription holds up to 64 unacknowledged responses and coalesces later changes until an acknowledgement frees space.

## Discover Kubernetes workloads

Pass parsed Kubernetes collection responses straight to the compiler. This example combines a
`ServiceList`, an `EndpointSliceList`, and a VirtualService for the same namespace.

```js
import { compile } from 'istio-typescript';

const snapshot = compile([services, endpointSlices, virtualService], { namespace: 'sales' });
console.log(snapshot.endpoints);
```

Each typed list supplies its API version and resource kind to members that omit those fields.
The same inputs work with `analyze`, `startControlPlane`, and `server.update`. Include every
page of a paginated collection for a complete snapshot. The compiler checks explicit item types
and duplicate resource names across pages. For continuous updates, use `watchKubernetes`.

Use a local Kubernetes API proxy with list and watch access to the chosen namespace.

```sh
node dist/cli.js serve --kube-url http://127.0.0.1:8001 -n shop --gateway shop/public
```

Grant list and watch permissions for Services, Pods, EndpointSlices, ServiceEntries, WorkloadEntries, VirtualServices, Gateways, DestinationRules and AuthorizationPolicies (`security.istio.io/v1`). Use `--core-only` with `-f` for local Istio policies and Kubernetes endpoints. The SDK's `watchKubernetes` accepts a custom fetch function for cluster authentication and a list of resource kinds. It reads paginated lists, follows each collection's resource version, and relists a collection when its watch expires. Call `await watcher.close()` during shutdown.

The initial list publishes immediately. Watch updates share a 20 ms batching window. Set `batchMs: 0` for immediate delivery. Changes to resource versions and managed fields alone advance the watch cursor silently. TCP ports on mixed-protocol Services stay available, and `analyze` lists skipped UDP and SCTP ports.

Each update validates the input. Endpoint changes rebuild the affected services and reuse existing route and listener data. A WorkloadEntry change rebuilds only ServiceEntries whose selectors match its old or new labels in the same namespace. Labels in `spec.labels` override keys in `metadata.labels`. When only VirtualServices change, the `routes` mode reuses the current clusters and endpoints, validates all destinations again, and updates the HTTP routes and TCP listeners. Changes to a DestinationRule, or to routes and endpoints together, trigger a full compile. All modes reuse encoded resources with identical contents. Inspect `server.lastUpdate` for the compilation mode, services rebuilt and resources encoded across all views.

## Authorize gateway traffic

[The gateway example](examples/gateway/reviews.yaml) allows GET requests to the health and book paths. Run it with the default dynamic Envoy bootstrap from above.

```sh
node dist/cli.js serve -f examples/gateway/reviews.yaml --gateway default/edge
```

```sh
curl -i -H 'Host: reviews.example.test' http://127.0.0.1:18090/health
curl -i -H 'Host: reviews.example.test' http://127.0.0.1:18090/admin
```

Expect `200 ready` and `403` respectively. With backends on ports 18081 and 18082, requests to `/books` use the `x-reader` header for consistent hashing. [DestinationRule](https://istio.io/latest/docs/reference/config/networking/destination-rule/) also supports query parameter and source IP keys for HTTP routes.

[AuthorizationPolicy](https://istio.io/latest/docs/reference/config/security/authorization-policy/) applies to gateway listeners. Selectors match the view's labels, falling back to the Gateway selector. Supply policies from the gateway namespace and any shared policies from `istio-system` in the input. DENY runs before ALLOW. An empty ALLOW policy establishes a default deny, while an empty rule matches every request. Set the annotation `istio.io/dry-run: "true"` to evaluate a policy through Envoy shadow rules.

For identity rules, use a MUTUAL gateway and client certificates with SPIFFE URI subject alternative names. A certificate for `spiffe://cluster.local/ns/shop/sa/reader` matches the principal `cluster.local/ns/shop/sa/reader` and namespace `shop`. Scope HTTP DENY rules to HTTP ports on mixed gateways because Istio treats missing HTTP attributes as matches for TCP DENY.

## Compatibility

The traffic model follows [Istio 1.32 networking](https://istio.io/latest/docs/reference/config/networking/virtual-service/) and [Envoy v3 discovery](https://www.envoyproxy.io/docs/envoy/v1.40.2/api-docs/xds_protocol). Each workload view uses explicit mesh or gateway listeners.

| Resource                       | Supported behavior                                                                                                                             |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Service and EndpointSlice      | DNS aliases, TCP ports on mixed-protocol Services, readiness, `publishNotReadyAddresses`, Pod labels, selector fallback                                                    |
| ServiceEntry and WorkloadEntry | STATIC and DNS resolution, workload selectors, endpoint weights and port overrides                                                             |
| DestinationRule                | Label subsets, port settings, load balancing, ring hash affinity, connection limits, outlier detection and TLS                                 |
| VirtualService                 | Ordered HTTP matches, weights, rewrites, redirects, direct responses, request and response headers, retries, timeouts, mirrors and TCP routing |
| Gateway                        | Explicit selection using `--gateway namespace/name`, host intersection, HTTP, HTTP/2, gRPC, TCP and file-based HTTPS or TLS termination        |
| AuthorizationPolicy            | Gateway ALLOW and DENY, dry run, methods, paths, hosts, ports, request headers, SPIFFE principals and namespaces                               |

Mesh mode binds one listener per service port. HTTP services can share a port using distinct domains. Give TCP services distinct ports. Short service names resolve relative to the policy namespace. A Gateway uses the selected resource's server list. Use one TLS configuration per listening port.

Gateway `SIMPLE` and `MUTUAL` modes read `serverCertificate` and `privateKey` on the proxy host. Mutual TLS adds `caCertificates` for client verification. DestinationRule TLS supports `DISABLE`, `SIMPLE` and `MUTUAL`. The proxy verifies its upstream against the configured CA or system roots. The expected peer name defaults to the configured SNI or destination hostname. Set `subjectAltNames` for explicit peer identities.

Keep the plaintext ADS management port on loopback or a trusted private transport. Use trusted manifests and proxy-local certificate paths. Data traffic and management traffic have separate transport settings.

## Handle errors

Import `isMeshError` from `istio-typescript` or `istio-typescript/errors`.
`isMeshError(error)` narrows a caught value to `MeshError`. Use
`error.diagnostics` for the individual manifest problems.

## Development

```sh
npm run lint
npm test
npm run check:package
node scripts/benchmark-compile.mjs 1000
node scripts/benchmark-updates.mjs
node scripts/benchmark-workloads.mjs 1000
ENVOY_BIN=/path/to/envoy npm run coverage
istioctl validate -f examples/reviews.yaml
istioctl analyze --use-kube=false examples/reviews.yaml
```

The compile benchmark measures median full compilation time for Pod selectors, EndpointSlices and exact VirtualService hosts. The update benchmark measures median update time across 250 Services and 250 EndpointSlices. The workload benchmark measures full compilation and a single VM address change with one WorkloadEntry per ServiceEntry. Both the compile and workload benchmarks accept a service count.

The local tests run envoy-typescript and a kubernetes-typescript API server. The live rollout test sends traffic through two proxies, one using Delta and one using SotW, during a canary switch and rollback. Setting `ENVOY_BIN` adds native Envoy HTTP, TCP and mutual TLS tests. The TLS test uses OpenSSL for temporary certificates. The package check installs a tarball into a fresh project, invokes the CLI, and compiles and runs a TypeScript consumer.

To regenerate the reduced descriptor from an Envoy v1.40.2 source checkout, run `node scripts/generate-schema.mjs /path/to/envoy/api`. The checked-in descriptor supports ordinary builds.

### Check gateway policy order

The gateway fixtures combine selectors, negative matches and overlapping
rules. They verify that a matching `DENY` rule takes precedence over `ALLOW`
and cover TCP requests with HTTP-only attributes.

```sh
npm run build
node --test test/policies.test.mjs
```
