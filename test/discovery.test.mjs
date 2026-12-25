import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import * as grpc from '@grpc/grpc-js';
import { startControlPlane, parseManifests, typeUrls } from '../dist/index.js';
import { definition } from '../dist/discovery.js';

const fixture = readFileSync(new URL('../examples/reviews.yaml', import.meta.url), 'utf8');
const Client = grpc.makeGenericClientConstructor(definition, 'ADS');
async function streams(t) {
  const events = [];
  const plane = await startControlPlane(fixture, { port: 0, onEvent: (event) => events.push(event) });
  const client = new Client('127.0.0.1:' + plane.port, grpc.credentials.createInsecure());
  const calls = [];
  function open(mode) {
    const stream = client[mode]();
    calls.push(stream);
    stream.on('error', () => {});
    const send = async (fields) => {
      const data = once(stream, 'data', { signal: AbortSignal.timeout(2500) });
      stream.write({ type_url: typeUrls.clusters, ...fields });
      return (await data)[0];
    };
    return { stream, send };
  }
  t.after(() => {
    for (const call of calls) call.cancel();
    client.close();
    plane.close();
  });
  return { events, plane, open };
}
test('SotW subscriptions stay isolated and a NACK does not spin or change other streams', async (t) => {
  const { plane, events, open } = await streams(t);
  const a = open('stream'),
    b = open('stream');
  const first = await a.send({ node: { id: 'one' } });
  assert.equal(first.resources.length, 3);
  const name = 'outbound|18080|stable|reviews.example.test';
  const single = await b.send({ node: { id: 'two' }, resource_names: [name] });
  assert.equal(single.resources.length, 1);
  assert.equal(plane.connections, 2);
  a.stream.write({
    type_url: typeUrls.clusters,
    response_nonce: first.nonce,
    error_detail: { code: 3, message: 'rejected' },
  });
  b.stream.write({
    type_url: typeUrls.clusters,
    response_nonce: single.nonce,
    resource_names: [name],
    version_info: single.version_info,
  });
  for (let i = 0; i < 50 && events.length < 4; i++) await delay(10);
  assert.equal(events.filter((e) => e.kind === 'sent').length, 2);
  assert.equal(events.find((e) => e.kind === 'nack').nodeId, 'one');
  assert.equal(events.find((e) => e.kind === 'ack').nodeId, 'two');
  const none = await b.send({ response_nonce: single.nonce, resource_names: [] });
  assert.equal(none.resources?.length ?? 0, 0);
  const wildcard = await b.send({ resource_names: ['*'] });
  assert.equal(wildcard.resources.length, 3);
  assert.equal((await b.send({ resource_names: [] })).resources?.length ?? 0, 0);
  const sent = events.length;
  plane.update(fixture);
  assert.equal(events.length, sent);
  a.stream.end();
  for (let i = 0; i < 50 && plane.connections > 1; i++) await delay(10);
  assert.equal(plane.connections, 1);
});
test('Delta subscriptions handle missing names, resubscription, reconnect versions and removal', async (t) => {
  const { plane, open } = await streams(t);
  const name = 'outbound|18080|canary|reviews.example.test';
  const a = open('delta');
  const first = await a.send({ resource_names_subscribe: [name, 'missing'] });
  assert.deepEqual(first.removed_resources, ['missing']);
  assert.deepEqual(
    first.resources.map((e) => e.name),
    [name],
  );
  const again = await a.send({ resource_names_subscribe: [name] });
  assert.equal(again.resources[0].version, first.resources[0].version);
  const b = open('delta');
  const current = await b.send({
    initial_resource_versions: { [name]: first.resources[0].version, gone: 'old' },
  });
  assert.deepEqual(current.removed_resources, ['gone']);
  assert.equal(current.resources.length, 2);
  const next = once(a.stream, 'data', { signal: AbortSignal.timeout(2000) });
  const data = parseManifests(fixture);
  data[1].spec.subsets.pop();
  data[2].spec.http.splice(1, 1);
  plane.update(data);
  assert.deepEqual((await next)[0].removed_resources, [name]);
});
test('Delta restores rejected versions on the next publication', async (t) => {
  const { plane, open, events } = await streams(t);
  const a = open('delta');
  const first = await a.send({ type_url: typeUrls.endpoints });
  a.stream.write({
    type_url: typeUrls.endpoints,
    response_nonce: first.nonce,
    error_detail: { code: 3, message: 'no' },
  });
  for (let i = 0; i < 50 && !events.some((e) => e.kind === 'nack'); i++) await delay(10);
  const next = once(a.stream, 'data', { signal: AbortSignal.timeout(2000) });
  plane.update(fixture.replace('18081', '18091'));
  assert.equal((await next)[0].resources.length, 3);
});
test('closed servers reject updates and release their socket', async () => {
  const first = await startControlPlane(fixture, { port: 0 });
  first.close();
  first.close();
  assert.throws(() => first.update(fixture), /closed/);
  const second = await startControlPlane(fixture, { port: first.port });
  second.close();
});

for (const order of ['ack-first', 'nack-first'])
  test('Delta repairs unsuperseded names after an overlapping NACK: ' + order, async (t) => {
    const { plane, open, events } = await streams(t);
    const { send, stream } = open('delta'),
      type_url = typeUrls.endpoints;
    const first = await send({ type_url });
    const receive = () =>
      once(stream, 'data', { signal: AbortSignal.timeout(2000) }).then(([response]) => response);
    const secondReceived = receive();
    plane.update(fixture.replace('18081', '18091'));
    const second = await secondReceived;
    assert.equal(second.resources.length, 2);
    const repair = receive();
    const ack = { type_url, response_nonce: second.nonce };
    const nack = {
      type_url,
      response_nonce: first.nonce,
      error_detail: { code: 3, message: 'initial rejected' },
    };
    for (const req of order === 'ack-first' ? [ack, nack] : [nack, ack]) stream.write(req);
    const retry = await repair;
    assert.deepEqual(
      retry.resources.map((r) => r.name),
      ['outbound|18080|canary|reviews.example.test'],
    );
    assert.equal(retry.system_version_info, second.system_version_info);
    assert.equal(events.find((e) => e.kind === 'nack').version, first.system_version_info);
    stream.write(nack);
    stream.write({ type_url, response_nonce: retry.nonce });
    const thirdReceived = receive();
    plane.update(fixture.replace('18081', '18092'));
    const third = await thirdReceived;
    assert.deepEqual(
      third.resources.map((r) => r.name),
      second.resources.map((r) => r.name),
    );
    assert.equal(events.filter((e) => e.kind === 'nack').length, 1);
  });

test('a rejected removal is retried while a newer update remains applied', async (t) => {
  const { plane, open } = await streams(t);
  const { stream, send } = open('delta'),
    type_url = typeUrls.endpoints;
  const first = await send({ type_url });
  stream.write({ type_url, response_nonce: first.nonce });
  const update = async (input) => {
    const data = once(stream, 'data', { signal: AbortSignal.timeout(2000) });
    plane.update(input);
    return (await data)[0];
  };
  const data = parseManifests(fixture);
  data[1].spec.subsets.pop();
  data[2].spec.http.splice(1, 1);
  const removal = await update(data);
  data[0].spec.endpoints[0].ports.http = 19001;
  const newer = await update(data);
  stream.write({ type_url, response_nonce: newer.nonce });
  const repair = await send({
    type_url,
    response_nonce: removal.nonce,
    error_detail: { code: 3, message: 'rejected removal' },
  });
  assert.deepEqual(repair.removed_resources, removal.removed_resources);
  assert.equal(repair.resources?.length ?? 0, 0);
});

test('a late Delta NACK cannot revive an unsubscribed name', async (t) => {
  const { plane, open, events } = await streams(t);
  const { stream, send } = open('delta'),
    type_url = typeUrls.endpoints;
  const name = 'outbound|18080|stable|reviews.example.test';
  const first = await send({ type_url, resource_names_subscribe: [name] });
  stream.write({ type_url, resource_names_unsubscribe: [name] });
  stream.write({ type_url, response_nonce: first.nonce, error_detail: { code: 3, message: 'stale' } });
  await send({ type_url: typeUrls.clusters });
  plane.update(fixture.replace('18081', '18091'));
  assert.equal(events.filter((e) => e.typeUrl === type_url && e.kind === 'sent').length, 1);
});

test('named workload views pin each stream, reject unknown nodes, and publish atomically', async (t) => {
  const data = parseManifests(fixture);
  data[2].spec.http[0].match[0].sourceLabels = { release: 'blue' };
  const views = { blue: { labels: { release: 'blue' } }, green: { labels: { release: 'green' } } };
  const events = [];
  const plane = await startControlPlane(data, { port: 0, views, onEvent: (e) => events.push(e) });
  const client = new Client('127.0.0.1:' + plane.port, grpc.credentials.createInsecure());
  const calls = [];
  t.after(() => {
    for (const call of calls) call.cancel();
    client.close();
    plane.close();
  });
  function open(id, delta) {
    const stream = delta ? client.delta() : client.stream();
    calls.push(stream);
    stream.on('error', () => {});
    stream.write({ node: { id }, type_url: typeUrls.routes });
    return stream;
  }
  const unknown = open('other', true);
  assert.equal((await once(unknown, 'error'))[0].code, grpc.status.PERMISSION_DENIED);
  const blue = open('blue', true),
    green = open('green', false);
  const [[a], [b]] = await Promise.all([once(blue, 'data'), once(green, 'data')]);
  assert.equal(a.system_version_info, plane.viewVersions.blue);
  assert.equal(b.version_info, plane.viewVersions.green);
  assert.notEqual(plane.viewVersions.green, plane.viewVersions.blue);
  const old = { ...plane.viewVersions };
  const next = once(blue, 'data', { signal: AbortSignal.timeout(2500) });
  data[2].spec.http[0].directResponse.body.string = 'updated';
  plane.update(data);
  assert.equal((await next)[0].system_version_info, plane.viewVersions.blue);
  assert.equal(plane.viewVersions.green, old.green);
  assert.equal(events.filter((e) => e.nodeId === 'green' && e.kind === 'sent').length, 1);
  const before = plane.viewVersions;
  data[2].spec.http[0].directResponse.body.string = 'new';
  // Only the green view matches this conflicting virtual host.
  data.push({
    ...data[2],
    metadata: { name: 'collision' },
    spec: {
      hosts: data[2].spec.hosts,
      http: [{ match: [{ sourceLabels: { release: 'green' } }], directResponse: { status: 200 } }],
    },
  });
  assert.throws(() => plane.update(data), /Conflicting/);
  assert.deepEqual(plane.viewVersions, before);
  const error = once(blue, 'error');
  blue.write({ node: { id: 'green' }, type_url: typeUrls.clusters });
  assert.equal((await error)[0].code, grpc.status.INVALID_ARGUMENT);
});

test('Delta refreshes unchanged assignments on cluster changes and preserves EDS removal on DNS migration', async (t) => {
  const { plane, open } = await streams(t);
  const { stream, send } = open('delta');
  const cds = await send({});
  stream.write({ type_url: typeUrls.clusters, response_nonce: cds.nonce });
  const eds = await send({ type_url: typeUrls.endpoints });
  stream.write({ type_url: typeUrls.endpoints, response_nonce: eds.nonce });
  const items = parseManifests(fixture);
  async function update() {
    const data = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Expected an endpoint response')), 3000);
      const handler = (r) => {
        if (r.type_url !== typeUrls.endpoints) return;
        clearTimeout(timer);
        stream.off('data', handler);
        resolve(r);
      };
      stream.on('data', handler);
    });
    plane.update(items);
    return data;
  }
  items[1].spec.subsets[0].trafficPolicy = { loadBalancer: { simple: 'RANDOM' } };
  const refresh = await update();
  assert.deepEqual(
    refresh.resources.map((r) => r.name),
    ['outbound|18080|stable|reviews.example.test'],
  );
  items[0].spec.resolution = 'DNS';
  assert.equal((await update()).removed_resources.length, 3);
});

test('Delta coalesces publications at the in-flight limit and resumes with the latest assignment', async (t) => {
  const { plane, open, events } = await streams(t);
  const { send, stream } = open('delta');
  const type_url = typeUrls.endpoints;
  const first = await send({ type_url });
  const input = parseManifests(fixture);
  for (let i = 1; i < 64; i++) {
    const data = once(stream, 'data', { signal: AbortSignal.timeout(2500) });
    input[0].spec.endpoints[0].ports.http++;
    plane.update(input);
    await data;
  }
  for (let i = 0; i < 5; i++) {
    input[0].spec.endpoints[0].ports.http++;
    plane.update(input);
  }
  assert.equal(events.filter((e) => e.kind === 'sent').length, 64);
  const latest = await send({ type_url, response_nonce: first.nonce });
  assert.equal(latest.system_version_info, plane.version);
  assert.equal(latest.resources.length, 2);
  assert.equal(events.filter((e) => e.kind === 'sent').length, 65);
});
