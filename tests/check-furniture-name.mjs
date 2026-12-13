import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { placeFromRow } from 'turnkey/furniture';
import { createHouseModelScene } from 'turnkey/house-model';

test('schedule and editor placements keep a furniture label separate from asset names and IDs', () => {
  const object = new THREE.Group();
  object.name = 'authored-root';
  const row = { item_id: 'placed-82', x_mm: 400, y_mm: 600 };
  const entry = { name: 'Twin bed' };
  placeFromRow(object, row, entry);
  assert.equal(object.userData.furnitureName, entry.name);
  placeFromRow(object, { ...row, name: 'Guest bed' }, entry);
  assert.equal(object.userData.furnitureName, 'Guest bed');
  assert.equal(object.userData.itemId, row.item_id);
  assert.equal(object.name, 'authored-root');
});

test('native furniture labels follow catalog and instance edits without changing the shared asset', () => {
  const source = new THREE.Group();
  const scene = createHouseModelScene({ THREE, resolveAsset: () => source });
  const model = { schemaVersion: 1, levels: [{ id: 'deck', name: 'Deck', elevationMm: 1500 }],
    rooms: [{ id: 'den', name: 'Den', levelId: 'deck', polygonMm: [[0,0],[3400,0],[3400,3200],[0,3200]] }],
    walls: [], openings: [] };
  const asset = { id: 'a1', name: 'Blue couch' };
  const instance = { id: 'i2', roomId: 'den', assetRevision: asset.id, xMm: 1200, yMm: 1400, zMm: 0, yawDeg: 90 };
  const update = () => scene.update(model, {
    catalog: { assets: [asset] }, design: { instances: [instance] },
  }).getObjectByName('furniture:i2');
  const placed = update();
  assert.equal(placed.userData.furnitureName, asset.name);
  assert.equal(placed.userData.designAssetRevision, asset.id);
  instance.name = 'Window sofa';
  assert.equal(update(), placed);
  assert.equal(placed.userData.furnitureName, instance.name);
  delete instance.name;
  delete asset.name;
  assert.equal(update().userData.furnitureName, undefined);
  assert.equal(source.userData.furnitureName, undefined);
  scene.dispose();
});
