#!/usr/bin/env node
import { createRequire } from 'node:module';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { analyze, bootstrap, compile, parseManifests, startControlPlane, watchKubernetes } from './index.js';

const invokedName = process.argv[1]?.split(/[\\/]/).pop();
const cliName = invokedName === 'istio-ts' || invokedName === 'istio-typescript' ? invokedName : 'istio';

const usage = `Usage: ${cliName} <command> [options]

  analyze -f PATH        Validate references and print resource counts
  compile -f PATH        Print the Envoy v3 resource snapshot
  bootstrap              Print a dynamic Envoy bootstrap
  bootstrap -f PATH      Embed static listeners for envoy-typescript
  serve -f PATH          Serve SotW and Delta ADS
  serve --kube-url URL   Watch Kubernetes and Istio resources in a namespace

  -f, --file PATH        YAML or JSON file, directory, or - for stdin (repeatable)
  -n, --namespace NAME   Proxy and Kubernetes namespace (default)
  --gateway NS/NAME      Select an Istio Gateway (default mesh)
  --bind IP              Listener address (127.0.0.1)
  --host IP              ADS address (127.0.0.1)
  --port NUMBER          ADS port (15010, or 0 for an allocated server port)
  --delta                Generate a Delta ADS bootstrap
  --views PATH           JSON map from node IDs to workload options (serve)
  --node-id ID           Workload identity in the bootstrap
  --ads-cert PATH        Management server or bootstrap client certificate
  --ads-key PATH         Matching private key
  --ads-ca PATH          Client CA on serve or trusted server CA on bootstrap
  --ads-server-name DNS  Expected server identity for the TLS bootstrap
  --watch                Reload file changes while serving
  --verbose              Print stream events
  --core-only            Watch Services, Pods and EndpointSlices with local policies

Options:
  -h, --help  Show this help
  --version   Print the installed version

Example:
  ${cliName} analyze -f manifests.yaml`;

function read(files: string[]) {
  const paths = files.flatMap((file) =>
    file !== '-' && statSync(file).isDirectory()
      ? readdirSync(file)
          .filter((name) => /\.(ya?ml|json)$/i.test(name))
          .sort()
          .map((name) => join(file, name))
      : [file],
  );
  const resources = paths.flatMap((path) => {
    try {
      return parseManifests(readFileSync(path === '-' ? 0 : path, 'utf8'));
    } catch (err) {
      throw Error(path + ': ' + (err as Error).message);
    }
  });
  if (files.length && !resources.length) throw Error('Expected a nonempty manifest set');
  return resources;
}
const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));
const report = (error: unknown) => console.error(error instanceof Error ? error.message : String(error));
async function main() {
  if (process.argv.length === 3 && process.argv[2] === '--version') {
    const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
    console.log(version);
    return;
  }
  const { values: v, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      file: { type: 'string', short: 'f', multiple: true },
      namespace: { type: 'string', short: 'n' },
      gateway: { type: 'string' },
      bind: { type: 'string' },
      host: { type: 'string' },
      port: { type: 'string' },
      watch: { type: 'boolean' },
      delta: { type: 'boolean' },
      views: { type: 'string' },
      'node-id': { type: 'string' },
      'ads-cert': { type: 'string' },
      'ads-key': { type: 'string' },
      'ads-ca': { type: 'string' },
      'ads-server-name': { type: 'string' },
      verbose: { type: 'boolean' },
      'kube-url': { type: 'string' },
      'core-only': { type: 'boolean' },
      help: { short: 'h', type: 'boolean' },
    },
  });
  if (v.help || !positionals.length) return console.log(usage);
  const [cmd] = positionals,
    files = v.file ?? [],
    kube = v['kube-url'];
  if (positionals.length !== 1 || !['bootstrap', 'compile', 'analyze', 'serve'].includes(cmd))
    throw Error(usage);
  if ((kube || v.watch) && cmd !== 'serve') throw Error('Use --watch and --kube-url with serve');
  if (v['core-only'] && !kube) throw Error('--core-only requires --kube-url');
  if (v.watch && (!files.length || files.includes('-'))) throw Error('--watch requires a file or directory');
  if (v.delta && cmd !== 'bootstrap') throw Error('Use --delta with bootstrap');
  if (cmd !== 'bootstrap' && !files.length && !kube) throw Error('Supply -f PATH or --kube-url');
  const cert = v['ads-cert'],
    key = v['ads-key'],
    ca = v['ads-ca'],
    serverName = v['ads-server-name'];
  if (v.views && cmd !== 'serve') throw Error('Use --views with serve');
  if ((v['node-id'] || serverName) && cmd !== 'bootstrap')
    throw Error('Use --node-id and --ads-server-name with bootstrap');
  if ((cert || key || ca) && !['serve', 'bootstrap'].includes(cmd))
    throw Error('ADS TLS applies to serve and bootstrap');
  if (!!cert !== !!key) throw Error('Supply --ads-cert and --ads-key together');
  if (cmd === 'serve' && ca && !cert) throw Error('ADS client verification requires a server certificate');
  if (cmd === 'bootstrap' && (cert || serverName) && !ca) throw Error('TLS bootstrap requires --ads-ca');
  const options = { gateway: v.gateway, namespace: v.namespace, bind: v.bind };
  const port = Number(v.port ?? 15010);
  let local = read(files);
  if (cmd === 'analyze') return print(analyze(local, options));
  if (cmd === 'compile') return print(compile(local, options));
  if (cmd === 'bootstrap')
    return print(
      bootstrap(port, {
        host: v.host,
        delta: v.delta,
        nodeId: v['node-id'],
        adsTls: ca ? { caCertificates: ca, serverName, clientCertificate: cert, privateKey: key } : undefined,
        staticListeners: files.length ? compile(local, options).listeners : undefined,
      }),
    );

  let plane: Awaited<ReturnType<typeof startControlPlane>> | undefined;
  let remote: unknown[] = [];
  function publish() {
    if (!plane) return;
    const old = plane.version;
    const version = plane.update([...local, ...remote]);
    if (old !== version) console.error('Published ' + version);
  }
  const watcher = kube
    ? await watchKubernetes(
        {
          url: kube,
          namespace: v.namespace,
          onError: report,
          kinds: v['core-only'] ? ['Service', 'Pod', 'EndpointSlice'] : undefined,
        },
        (items) => {
          remote = items;
          publish();
        },
      )
    : undefined;
  try {
    const initial = remote;
    plane = await startControlPlane([...local, ...initial], {
      ...options,
      port,
      host: v.host,
      views: v.views ? JSON.parse(readFileSync(v.views, 'utf8')) : undefined,
      adsTls:
        cert && key
          ? { cert: readFileSync(cert), key: readFileSync(key), clientCa: ca ? readFileSync(ca) : undefined }
          : undefined,
      onEvent: (event) => {
        if (v.verbose || event.kind === 'nack') console.error(JSON.stringify(event));
      },
    });
    console.error(
      'ADS listening on ' + (v.host ?? '127.0.0.1') + ':' + plane.port + ' version ' + plane.version,
    );
    if (initial !== remote) {
      try {
        publish();
      } catch (error) {
        report(error);
      }
    }
    let last = JSON.stringify(local),
      lastError = '';
    const timer = v.watch
      ? setInterval(() => {
          try {
            const next = read(files);
            const serialized = JSON.stringify(next);
            if (serialized === last) return;
            local = next;
            last = serialized;
            publish();
            lastError = '';
          } catch (error) {
            if (lastError !== String(error)) report(error);
            lastError = String(error);
          }
        }, 500)
      : undefined;
    await new Promise<void>((resolve) => {
      process.once('SIGINT', resolve);
      process.once('SIGTERM', resolve);
    });
    clearInterval(timer);
  } finally {
    plane?.close();
    await watcher?.close();
  }
}
main().catch((error) => {
  if (error instanceof Error && 'code' in error && error.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
    const message = error.message.split('. To specify a positional argument')[0];
    console.error(`${cliName}: ${message}\nRun ${cliName} --help for usage.`);
  } else {
    report(error);
  }
  process.exitCode = 1;
});
