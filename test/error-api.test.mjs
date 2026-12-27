import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MeshError } from 'istio-typescript';
import { MeshError as CatalogError } from 'istio-typescript/errors';

test('the error entry point preserves MeshError identity', () => {
  assert.equal(CatalogError, MeshError);
});
