import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, get } from 'node:https';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import assert from 'node:assert/strict';
import { compile, analyze, bootstrap, parseManifests, startControlPlane } from '../dist/index.js';

function mesh(port, upstream, cert, key) {
  const items = parseManifests(readFileSync(new URL('../examples/reviews.yaml', import.meta.url), 'utf8'));
  items[0].spec.endpoints[0].ports.http = upstream;
  items[1].spec.trafficPolicy = {
    tls: {
      mode: 'MUTUAL',
      sni: 'reviews.example.test',
      caCertificates: cert,
      clientCertificate: cert,
      privateKey: key,
    },
  };
  items[2].spec.gateways = ['public'];
  items.push({
    kind: 'Gateway',
    apiVersion: 'networking.istio.io/v1',
    metadata: { name: 'public' },
    spec: {
      servers: [
        {
          hosts: ['reviews.example.test'],
          port: { name: 'https', number: port, protocol: 'HTTPS' },
          tls: {
            mode: 'MUTUAL',
            serverCertificate: cert,
            privateKey: key,
            caCertificates: cert,
            subjectAltNames: ['reviews.example.test'],
          },
        },
      ],
    },
  });
  return items;
}
const options = { gateway: 'public' };
test('TLS policies require complete credentials and keep peer validation enabled', () => {
  const items = mesh(8443, 9001, '/cert.pem', '/key.pem');
  const snapshot = compile(items, options);
  assert.equal(analyze(items, options).listeners, 1);
  const chain = snapshot.listeners[0].filter_chains[0];
  assert.equal(chain.transport_socket.typed_config.require_client_certificate, true);
  const client = snapshot.clusters[0].transport_socket.typed_config;
  assert.equal(
    client.common_tls_context.validation_context.match_typed_subject_alt_names[0].matcher.exact,
    'reviews.example.test',
  );
  items[1].spec.trafficPolicy.tls = { mode: 'SIMPLE' };
  assert.deepEqual(
    compile(items, options).clusters[0].transport_socket.typed_config.common_tls_context.validation_context
      .system_root_certs,
    {},
  );
  delete items[3].spec.servers[0].tls.privateKey;
  assert.throws(() => compile(items, options), /privateKey/);
  delete items[3].spec.servers[0].tls;
  assert.throws(() => compile(items, options), /TLS settings/);
});

test(
  'native Envoy validates mutual TLS on both sides of the gateway',
  { skip: !process.env.ENVOY_BIN, timeout: 15000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'istio-cert-'));
    const crt = join(dir, 'tls.crt'),
      pem = join(dir, 'tls.key');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=reviews.example.test',
        '-addext',
        'subjectAltName=DNS:reviews.example.test',
        '-keyout',
        pem,
        '-out',
        crt,
      ],
      { stdio: 'ignore' },
    );
    const cert = readFileSync(crt),
      key = readFileSync(pem);
    const backend = createServer(
      { cert, key, ca: cert, requestCert: true, rejectUnauthorized: true },
      (req, res) => res.end(req.socket.authorized ? 'authenticated' : 'unverified'),
    ).listen(0, '127.0.0.1');
    await once(backend, 'listening');
    t.after(() => {
      backend.closeAllConnections();
      backend.close();
    });
    const probe = createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const port = probe.address().port;
    await new Promise((done) => probe.close(done));
    const events = [];
    const plane = await startControlPlane(mesh(port, backend.address().port, crt, pem), {
      ...options,
      port: 0,
      onEvent: (e) => events.push(e),
    });
    t.after(() => plane.close());
    const child = spawn(process.env.ENVOY_BIN, [
      '--config-yaml',
      JSON.stringify(bootstrap(plane.port)),
      '--disable-hot-restart',
      '--concurrency',
      '1',
      '-l',
      'warning',
    ]);
    let logs = '';
    child.stderr.on('data', (b) => (logs += b));
    child.stdout.on('data', (b) => (logs += b));
    t.after(async () => {
      if (child.exitCode === null && !child.signalCode) {
        child.kill();
        await once(child, 'exit');
      }
    });
    function request(identity) {
      return new Promise((resolve, reject) => {
        get(
          {
            host: '127.0.0.1',
            port,
            servername: 'reviews.example.test',
            headers: { host: 'reviews.example.test' },
            agent: false,
            signal: AbortSignal.timeout(1000),
            ca: cert,
            ...identity,
          },
          (res) => {
            let body = '';
            res.on('data', (b) => (body += b));
            res.on('end', () => resolve(body));
          },
        ).on('error', reject);
      });
    }
    for (
      let i = 0;
      i < 120 && !events.some((e) => e.kind === 'ack' && e.typeUrl.endsWith('RouteConfiguration'));
      i++
    )
      await delay(40);
    assert.deepEqual(
      events.filter((e) => e.kind === 'nack'),
      [],
      logs,
    );
    assert.equal(await request({ key, cert }), 'authenticated', logs);
    await assert.rejects(request({}), /certificate required|socket hang up|handshake failure|ECONNRESET/i);
  },
);
