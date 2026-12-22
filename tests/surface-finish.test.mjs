import assert from 'node:assert/strict';
import test from 'node:test';
import { Mesh, MeshStandardMaterial, ObjectLoader, PlaneGeometry, Texture } from 'three';
import { surfaceFinish } from 'turnkey/surface-finish';

test('surfaceFinish isolates the finish from shared materials and preserves texture and depth settings', () => {
  const paint = new MeshStandardMaterial({color: '#b9d8ee', map: new Texture(), roughness: 0.73});
  const finish = surfaceFinish(paint);
  assert.notEqual(finish, paint);
  assert.equal(paint.polygonOffset, false);
  assert.equal(paint.polygonOffsetFactor, 0);
  assert.equal(paint.polygonOffsetUnits, 0);
  assert.equal(finish.map, paint.map);
  assert.ok(finish.color.equals(paint.color));
  assert.equal(finish.roughness, paint.roughness);
  assert.equal(finish.depthTest, true);
  assert.equal(finish.depthWrite, true);
  assert.equal(finish.transparent, false);
  assert.throws(() => surfaceFinish([paint]), /one Three.js material/);
});

test('a captured finish keeps its depth priority through preview loading and cutaway material cloning', () => {
  const panel = new Mesh(new PlaneGeometry(), surfaceFinish(new MeshStandardMaterial()));
  const loaded = new ObjectLoader().parse(JSON.parse(JSON.stringify(panel.toJSON())));
  const copy = loaded.material.clone();
  assert.equal(copy.polygonOffset, true);
  assert.ok(copy.polygonOffsetFactor < 0);
  assert.ok(copy.polygonOffsetUnits < 0);
});
