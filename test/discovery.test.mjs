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
