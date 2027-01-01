// Run `npm run demo` from the repository root.

import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, get } from 'node:http';
import { EnvoyProxy, normalizeBootstrap } from 'envoy-typescript';
import { bootstrap, compile, startControlPlane } from 'istio-typescript';

const input = readFileSync(new URL('./reviews.yaml', import.meta.url), 'utf8');
const servers = [];
let plane, proxy;
async function request(headers) {
  return new Promise((resolve, reject) => {
    get(
      {
        host: '127.0.0.1',
        port: 18080,
        path: '/books',
        headers: { host: 'reviews.example.test', ...headers },
        signal: AbortSignal.timeout(3000),
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () =>
          res.statusCode === 200 ? resolve(body) : reject(Error('HTTP ' + res.statusCode)),
        );
      },
    ).on('error', reject);
  });
}
try {
  for (const [port, id] of [
    [18081, 'stable'],
    [18082, 'canary'],
  ]) {
    const backend = createServer((req, res) => res.end(id + ' ' + req.url)).listen(port, '127.0.0.1');
    servers.push(backend);
    await once(backend, 'listening');
  }
  plane = await startControlPlane(input, { port: 0 });
  const config = bootstrap(plane.port, { staticListeners: compile(input).listeners });
  proxy = new EnvoyProxy(normalizeBootstrap(config));
  await proxy.start();
  console.log(await request({}));
  console.log(await request({ 'x-preview': 'true' }));
} finally {
  await proxy?.stop();
  plane?.close();
  for (const server of servers) server.close();
}
