import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { createHouseModelScene } from '../lib/house-model.mjs';
import { modelInteriorWalls } from '../preview/wall-classification.mjs';
import { createWallTransparency } from '../preview/wall-transparency.mjs';

function fixture(t) {
  const wall = (id, y) => ({
    id, roomIds: ['atelier'], startMm: [0, y], endMm: [4000, y], heightMm: 2700, thicknessMm: 120,
  });
  const model = {
    schemaVersion: 1, levels: [{id:'terrace', name:'Terrace', elevationMm:2000}],
    rooms: [{id:'atelier', name:'Atelier', levelId:'terrace', polygonMm:[[0,0],[4000,0],[4000,4000],[0,4000]]}],
    walls: [wall('court', 0), wall('partition', 2000), wall('garden', 4000)], openings: [],
  };
  const scene = createHouseModelScene({ THREE });
  t.after(() => scene.dispose());
  const root = scene.update(model);
  const wallIds = new Set(model.walls.map(w => w.id));
  const interior = modelInteriorWalls(model);
  const target = new THREE.Vector3(2, 3, -2);
  const camera = new THREE.PerspectiveCamera(40, 1, .01, 100);
  function draw(cutaway, z = 6) {
    camera.position.set(2, 5, z);
    camera.lookAt(target);
    cutaway.update({ camera, target });
    return cutaway.fadedWallIds();
  }
  function create(options) {
    return createWallTransparency(root, {
      wallFor: node => node.userData.kind === 'wall' ? node.userData.entityId : undefined,
      interiorWallFor: id => wallIds.has(id) ? interior.has(id) : undefined,
      ...options,
    });
  }
  return { root, camera, create, draw, wallIds };
}

test('an authored view uses generated room floors while detailed surfaces load', t => {
  const { root, create, draw, wallIds } = fixture(t);
  const front = root.getObjectByName('wall:court').children[0];
  const original = front.material;
  const shell = create({shell:{wallIds}});
  assert.deepEqual(draw(shell), ['court']);
  assert.ok(shell.isCutAway(front));
  assert.deepEqual(draw(shell, -10), ['garden']);
  shell.dispose();
  assert.equal(front.material, original);
  const final = create();
  assert.deepEqual(draw(final), []);
  assert.equal(front.material, original);
  final.dispose();
});

test('a measured-only view keeps using generated room floors after loading', t => {
  const { create, draw } = fixture(t);
  const cutaway = create({measuredFloorSamples:true});
  assert.deepEqual(draw(cutaway), ['court']);
  assert.deepEqual(draw(cutaway, -10), ['garden']);
  cutaway.dispose();
});

test('a detailed cutaway seeds the partial view until the camera moves, including repeat draws', t => {
  const { root, create, draw, wallIds } = fixture(t);
  const front = root.getObjectByName('wall:court');
  const final = create({roomRegion:{min:[0,2,-4], max:[4,4.7,0]}});
  const fadedWallIds = draw(final);
  assert.deepEqual(fadedWallIds, ['court']);
  final.dispose();

  // Model a measured wall that does not span the same opening as its detailed mesh.
  front.position.x += 6;
  const shell = create({shell:{wallIds, fadedWallIds}});
  assert.deepEqual(draw(shell), ['court']);
  assert.ok(shell.isCutAway(front.children[0]));
  assert.deepEqual(draw(shell), ['court']);
  assert.deepEqual(draw(shell, -10), ['garden']);
  assert.deepEqual(draw(shell), [], 'returning to the original pose now follows the measured geometry');
  shell.dispose();
});

test('an empty cached result keeps structural walls opaque until the projection changes', t => {
  const { root, create, draw, camera, wallIds } = fixture(t);
  const trim = root.getObjectByName('wall:court').clone();
  trim.userData = {wallId:'authored-face'};
  root.add(trim);
  const shell = create({shell:{wallIds, fadedWallIds:[]}});
  assert.deepEqual(draw(shell), ['authored-face'], 'unrelated authored faces keep their own sightlines');
  assert.deepEqual(draw(shell), ['authored-face']);
  camera.aspect = 1.5;
  camera.updateProjectionMatrix();
  assert.deepEqual(draw(shell).sort(), ['authored-face', 'court']);
  shell.dispose();
});

test('floor isolation invalidates the opening pose and never fades protected partitions', t => {
  const { root, create, draw, wallIds } = fixture(t);
  root.userData.levelId = 'terrace';
  const shell = create({shell:{wallIds, fadedWallIds:['partition', 'garden']}});
  assert.deepEqual(draw(shell), ['garden']);
  root.visible = false;
  assert.deepEqual(draw(shell), []);
  root.visible = true;
  assert.deepEqual(draw(shell), ['court']);
  shell.dispose();
});
