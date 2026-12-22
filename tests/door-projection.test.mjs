import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { buildInlineSlidingDoor, inlineSlidingDoorHit, setInlineSlidingDoorPosition } from 'turnkey/doors';
import { createHouseModelScene } from 'turnkey/house-model';
import { publicGeometry, publicProjection } from '../hosted/worker-projection.mjs';

test('a projected closet renders on the selected wall face without private opening fields', () => {
  const opening = { id:'wardrobe', kind:'door', wallId:'rear', offsetMm:500, widthMm:1800,
    heightMm:2100, sillMm:0, doorType:'inline-sliding', faceSide:'left' };
  const { scene } = publicProjection({
    model: {
      schemaVersion:1,
      levels:[{ id:'loft', name:'Loft', elevationMm:0 }],
      rooms:[{ id:'studio', name:'Studio', levelId:'loft', polygonMm:[[0,0],[3000,0],[3000,3200],[0,3200]] }],
      walls:[{ id:'rear', roomIds:['studio'], startMm:[0,0], endMm:[3000,0], heightMm:2500, thicknessMm:140 }],
      openings:[{ ...opening, notes:'private' }],
    },
    design:{ schemaVersion:1, geometryRevision:'fixture', instances:[] },
  });
  assert.deepEqual(scene.model.openings, [opening]);
  const viewer = createHouseModelScene({ THREE });
  const door = viewer.update(scene.model, {roomId:'studio'}).getObjectByName('opening:wardrobe');
  assert.ok(door.getWorldDirection(new THREE.Vector3()).z < 0);
  viewer.dispose();
});

test('projected builder doors remain interactive while private metadata is removed', () => {
  const dimensions = { widthMm:1800, heightMm:2100, clearanceMm:7, thicknessMm:22 };
  const original = buildInlineSlidingDoor({ THREE, ...dimensions });
  setInlineSlidingDoorPosition(original, -0.5);
  original.userData.inlineSlidingDoor.notes = { source:'private' };
  original.children[0].userData.notes = 'private';
  const projected = publicGeometry(JSON.parse(JSON.stringify(original.toJSON())));
  assert.deepEqual(projected.object.userData, { inlineSlidingDoor:{...dimensions, position:-0.5} });
  assert.deepEqual(projected.object.children.map(leaf=>leaf.userData), [{ inlineSlidingLeaf:-1 }, { inlineSlidingLeaf:1 }]);
  const door = new THREE.ObjectLoader().parse(projected);
  const hit = inlineSlidingDoorHit(door.children[1].children[0]);
  assert.equal(hit.group, door);
  assert.equal(hit.side, 1);
  setInlineSlidingDoorPosition(door, hit.side);
  assert.equal(door.children[1].position.z, 0.029);
});

test('projection drops malformed door hints and non-door style metadata', () => {
  const hints = { widthMm:1800, heightMm:2100, clearanceMm:8, thicknessMm:20, position:0 };
  for (const bad of [{position:2}, {position:null}, {heightMm:-1}, {widthMm:Infinity}, {clearanceMm:0}, {thicknessMm:{notes:'private'}}]) {
    const group = new THREE.Group();
    group.userData = { inlineSlidingDoor:{...hints, ...bad}, inlineSlidingLeaf:'private' };
    assert.deepEqual(publicGeometry(group.toJSON()).object.userData, {});
  }
  const openings = [
    {kind:'window',doorType:'inline-sliding',faceSide:'left'},
    {kind:'door',doorType:{notes:'private'},faceSide:'left'},
    {kind:'door',doorType:'inline-sliding',faceSide:{notes:'private'}},
  ];
  const { scene } = publicProjection({model:{openings}, design:{instances:[]}});
  assert.deepEqual(scene.model.openings, [{kind:'window'}, {kind:'door'}, {kind:'door',doorType:'inline-sliding'}]);
});
