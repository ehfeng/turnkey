import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { createHouseModelScene } from 'turnkey/house-model';
import { publicGeometry, publicProjection } from '../hosted/worker-projection.mjs';
import { createFloorPicker } from '../preview/walk-floor.mjs';

function furniture() {
  const cushion = new THREE.Mesh(new THREE.BoxGeometry(1, .5, .8), new THREE.MeshBasicMaterial());
  cushion.position.y = .25;
  return new THREE.Group().add(cushion);
}

function checkSeat(root, x, z) {
  const picker = createFloorPicker(root);
  const ray = new THREE.Raycaster(new THREE.Vector3(x, 2, z), new THREE.Vector3(0, -1, 0));
  assert.equal(picker.pick(ray), null, 'furniture cannot start a walkthrough');
  const destination = picker.pickDestination(ray, { allowSeats: true });
  assert.ok(destination);
  assert.equal(destination.point.y + destination.eyeHeight, 1.25);
}

test('published geometry retains a sitting target without exposing the builder name or placement', () => {
  for (const source of ['name', 'placement']) {
    const item = furniture();
    if (source === 'name') item.name = 'private-guest-bed';
    else item.userData.turnkeyPlacement = { id: 'private-corner-sofa', roomId: 'studio', support: 'floor', notes: 'private' };
    item.updateMatrixWorld();
    const projected = publicGeometry(JSON.parse(JSON.stringify(item.toJSON())));
    assert.deepEqual(projected.object.userData, {
      walkSeat: true, sourceFootprint: true, ...(source === 'placement' && { roomId: 'studio', sourceDeclared: true }),
    });
    assert.doesNotMatch(JSON.stringify(projected), /private|turnkeyPlacement/);
    const floor = new THREE.Mesh(new THREE.BoxGeometry(3, .1, 3), new THREE.MeshBasicMaterial());
    floor.position.y = -.05;
    floor.userData.walkable = true;
    checkSeat(new THREE.Group().add(floor, new THREE.ObjectLoader().parse(projected)), 0, 0);
  }
});

test('published furniture can use private instance and catalog labels without revealing them', () => {
  const assets = [
    { id: 'private-a', name: 'Private couch' },
    { id: 'private-b' },
    { id: 'private-c', name: 'Private sofa table' },
  ].map(asset => ({ ...asset, sha256: 'f'.repeat(64) }));
  const instances = assets.map((asset, i) => ({
    id: 'i' + i, roomId: 'den', assetRevision: asset.id, xMm: 1000 + 2000 * i, yMm: 1200, zMm: 0, yawDeg: 0,
  }));
  instances[1].name = 'Private bed';
  const { scene } = publicProjection({
    model: {
      schemaVersion: 1, levels: [{ id: 'deck', name: 'Deck', elevationMm: 0 }],
      rooms: [{ id: 'den', name: 'Den', levelId: 'deck', polygonMm: [[0,0],[6000,0],[6000,3000],[0,3000]] }],
    },
    design: { schemaVersion: 1, geometryRevision: 'fixture', instances }, catalog: { assets },
  });
  assert.doesNotMatch(JSON.stringify(scene), /private/i);
  assert.deepEqual(scene.design.instances.map(row => row.walkSeat === true), [true, true, false]);
  const viewer = createHouseModelScene({ THREE, resolveAsset: furniture });
  const root = viewer.update(scene.model, { design: scene.design, catalog: scene.catalog });
  root.getObjectByName('room:den').userData.walkable = true;
  checkSeat(root, 1, -1.2);
  checkSeat(root, 3, -1.2);
  const table = new THREE.Raycaster(new THREE.Vector3(5, 2, -1.2), new THREE.Vector3(0, -1, 0));
  assert.equal(createFloorPicker(root).pickDestination(table, { allowSeats: true }), null);
  viewer.dispose();
});
