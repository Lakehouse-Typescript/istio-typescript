# Istio TypeScript - Turn Kubernetes routing rules into Envoy configuration

Compile Istio and Kubernetes routing rules into Envoy v3 configuration in Node.js. Inspect the routes locally or send live updates to Envoy over gRPC.

Node.js 22.13+ · [`istio-typescript` on npm](https://www.npmjs.com/package/istio-typescript) · [Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#command-line) · [Features](https://github.com/Lakehouse-Typescript/istio-typescript/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/istio-typescript/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE) · [Notice](NOTICE)

<a id="try-it-locally"></a>

## Quick start

The [routing demo](examples/demo.mjs) sends two requests for `/books` through an Envoy TypeScript proxy. Run it from the repository root with ports `18080`–`18082` free.

```sh
npm ci
npm run demo
```

The first request goes to the stable backend. Adding the header `x-preview: true` sends the second to the canary and rewrites the path to `/preview/books`.

```text
stable /books
canary /preview/books
```

See the [manifest](examples/reviews.yaml) for the rule that matches the header. The demo shuts down the proxy, control plane and both backends on exit.

## Command line

After `npm run build`, use `node dist/cli.js --help` for options or `node dist/cli.js --version` to check the version. The installed command is `istio`.

Run `node dist/cli.js analyze -f examples/reviews.yaml` to check the sample routing rules. The report lists three clusters and one listener. See [Envoy TypeScript](https://github.com/Lakehouse-Typescript/envoy-typescript) to follow an HTTP request from the proxy to its upstream.

## Install from source

### Run the local CLI

After `npm install` and `npm run build` in the repository root, use these commands to see the options and version for `istio`.

```sh
npm run --silent cli -- --help
npm run --silent cli -- --version
```

### Test the npm archive

Pack the checkout and install the archive in a temporary project. The final command prints the version of `istio` from that project.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/istio" --version
```

## Guides

[Inspect a manifest](https://github.com/Lakehouse-Typescript/istio-typescript/blob/main/GUIDE.md#inspect-a-manifest) · [Run with Envoy](https://github.com/Lakehouse-Typescript/istio-typescript/blob/main/GUIDE.md#run-with-envoy) · [Discover Kubernetes workloads](https://github.com/Lakehouse-Typescript/istio-typescript/blob/main/GUIDE.md#discover-kubernetes-workloads) · [Development](https://github.com/Lakehouse-Typescript/istio-typescript/blob/main/GUIDE.md#development)
