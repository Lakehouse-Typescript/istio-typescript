import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MeshError, isMeshError } from 'istio-typescript/errors';
import { isMeshError as fromRoot } from 'istio-typescript';

test('isMeshError matches the public class', () => {
  assert.equal(fromRoot, isMeshError);
  const error = new MeshError(['Unknown host']);
  assert.ok(isMeshError(error));
  assert.equal(isMeshError(new Error(error.message)), false);
  assert.equal(isMeshError(null), false);
});
