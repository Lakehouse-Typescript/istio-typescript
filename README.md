# istio-typescript

A TypeScript control plane for Istio traffic policies. Compile Kubernetes and Istio resources into Envoy v3 configuration, inspect routes locally, or stream live updates over gRPC.

## Try it locally

Use Node.js 22.13 or newer in the project directory.

```sh
npm ci
npm run demo
```

The demo starts two HTTP backends and an Envoy TypeScript proxy on loopback ports 18081, 18082, and 18080. It requests the same path twice and closes all three servers. The second request carries the `x-preview: true` header.

```text
stable /books
canary /preview/books
```

[The example manifest](examples/reviews.yaml) gives each backend a version label. A DestinationRule groups them into subsets. A VirtualService selects the canary for preview requests, rewrites its path, and routes other requests to the stable subset.

## Inspect a manifest

```sh
npm run build
node dist/cli.js analyze -f examples/reviews.yaml
node dist/cli.js compile -f examples/reviews.yaml
```

Analysis reports resource counts, warnings, and a version derived from the encoded resources. Compilation prints the listener, route, cluster, and endpoint configuration as JSON. Use repeated `-f` arguments for a set of files, a directory for its top-level YAML and JSON files, or `-f -` for standard input.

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

Use `parseManifests` for typed resources, `compile` for a snapshot, and `analyze` for validation including protobuf encoding. Each accepts YAML text or an array of objects. `MeshError.diagnostics` lists manifest problems. Set `namespace`, `clusterDomain`, and `labels` to describe the source workload. Each server publishes one workload view to its clients.

## Discover Kubernetes workloads

Use a local Kubernetes API proxy with list and watch access to the chosen namespace.

```sh
node dist/cli.js serve --kube-url http://127.0.0.1:8001 -n shop --gateway shop/public
```

The default source watches Services, Pods, EndpointSlices and five Istio networking collections. Use `--core-only` with `-f` for local Istio policies and Kubernetes endpoints. The SDK's `watchKubernetes` accepts a custom fetch function for cluster authentication and a list of resource kinds. It reads paginated lists, follows each collection's resource version, and relists a collection when its watch expires. Call `await watcher.close()` during shutdown.

## Compatibility

The traffic model follows [Istio 1.32 networking](https://istio.io/latest/docs/reference/config/networking/virtual-service/) and [Envoy v3 discovery](https://www.envoyproxy.io/docs/envoy/v1.40.2/api-docs/xds_protocol). The current scope is explicit listeners with a single mesh or gateway view.

| Resource                       | Supported behavior                                                                                                                             |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Service and EndpointSlice      | DNS aliases, named ports, readiness, Pod labels, selector fallback                                                                             |
| ServiceEntry and WorkloadEntry | STATIC and DNS resolution, workload selectors, endpoint weights and port overrides                                                             |
| DestinationRule                | Label subsets, port settings, load balancing, connection limits, outlier detection and TLS                                                     |
| VirtualService                 | Ordered HTTP matches, weights, rewrites, redirects, direct responses, request and response headers, retries, timeouts, mirrors and TCP routing |
| Gateway                        | Explicit selection using `--gateway namespace/name`, host intersection, HTTP, HTTP/2, gRPC, TCP and file-based HTTPS or TLS termination        |

Mesh mode binds one listener per service port. HTTP services can share a port using distinct domains. Give TCP services distinct ports. Short service names resolve relative to the policy namespace. A Gateway uses the selected resource's server list. Use one TLS configuration per listening port.

Gateway `SIMPLE` and `MUTUAL` modes read `serverCertificate` and `privateKey` on the proxy host. Mutual TLS adds `caCertificates` for client verification. DestinationRule TLS supports `DISABLE`, `SIMPLE` and `MUTUAL`. The proxy verifies its upstream against the configured CA or system roots. The expected peer name defaults to the configured SNI or destination hostname. Set `subjectAltNames` for explicit peer identities.

Keep the plaintext ADS management port on loopback or a trusted private transport. Use trusted manifests and proxy-local certificate paths. Data traffic and management traffic have separate transport settings.

## Development

```sh
npm run lint
npm test
npm run check:package
ENVOY_BIN=/path/to/envoy npm run coverage
istioctl validate -f examples/reviews.yaml
istioctl analyze --use-kube=false examples/reviews.yaml
```

The local tests run envoy-typescript and a kubernetes-typescript API server. Setting `ENVOY_BIN` adds native Envoy HTTP, TCP and mutual TLS tests. The TLS test uses OpenSSL for temporary certificates. The package check installs a tarball into a fresh project, invokes the CLI, and compiles and runs a TypeScript consumer.

To regenerate the reduced descriptor from an Envoy v1.40.2 source checkout, run `node scripts/generate-schema.mjs /path/to/envoy/api`. The checked-in descriptor supports ordinary builds.

## License

[Apache License 2.0](LICENSE) · [Attribution](NOTICE)
