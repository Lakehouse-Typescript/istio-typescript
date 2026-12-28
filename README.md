# Istio TypeScript — Envoy traffic routing and Kubernetes policies

Compile Istio and Kubernetes resources into Envoy v3 configuration in Node.js. Inspect routes locally or stream changes to Envoy over gRPC.

Node.js 22.13+ · [`istio-typescript` on npm](https://www.npmjs.com/package/istio-typescript) · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/istio-typescript/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/istio-typescript/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE) · [Notice](NOTICE)

<a id="try-it-locally"></a>

## Quick start

Run the [traffic routing demo](examples/demo.mjs) from this checkout.

```sh
npm ci
npm run demo
```

The demo sends two requests to an Envoy TypeScript proxy. The first reaches the stable backend. The second includes `x-preview: true`, so it reaches the canary with a rewritten path.

```text
stable /books
canary /preview/books
```

The [manifest](examples/reviews.yaml) defines the two subsets and routing rules. The demo closes all three local servers when it finishes.

## Guides

[Inspect a manifest](https://github.com/Lakehouse-Typescript/istio-typescript/blob/main/GUIDE.md#inspect-a-manifest) · [Run with Envoy](https://github.com/Lakehouse-Typescript/istio-typescript/blob/main/GUIDE.md#run-with-envoy) · [Discover Kubernetes workloads](https://github.com/Lakehouse-Typescript/istio-typescript/blob/main/GUIDE.md#discover-kubernetes-workloads) · [Development](https://github.com/Lakehouse-Typescript/istio-typescript/blob/main/GUIDE.md#development)
