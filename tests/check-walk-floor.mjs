import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as THREE from 'three';
import { createFloorPicker } from '../preview/walk-floor.mjs';

const rayFrom = (origin, direction = [0, -1, 0]) =>
  new THREE.Raycaster(new THREE.Vector3(...origin), new THREE.Vector3(...direction).normalize());
const tile = () => new THREE.Mesh(new THREE.BoxGeometry(2, .1, 2), new THREE.MeshBasicMaterial());

test('a level’s named slab is walkable unless the builder opts out', () => {
  const model = new THREE.Group(), level = new THREE.Group(), slab = tile();
  level.userData.levelId = 'terrace';
  slab.name = 'terrace-slab';
  model.add(level.add(slab));
  const ray = rayFrom([0, 3, 0]);
  assert.ok(createFloorPicker(model).pick(ray));
  slab.userData.walkable = false;
  assert.equal(createFloorPicker(model).pick(ray), null);
});

test('floor picks follow the rendered level, finish height, visibility and slab opening', () => {
  const model = new THREE.Group(), level = new THREE.Group();
  model.add(level);
  level.userData.walkable = true;
  level.position.set(12, 3, 8);
  const shape = new THREE.Shape().moveTo(-2, -2).lineTo(2, -2).lineTo(2, 2).lineTo(-2, 2).closePath();
  shape.holes.push(new THREE.Path().moveTo(-.5, -.5).lineTo(-.5, .5).lineTo(.5, .5).lineTo(.5, -.5).closePath());
  const slab = new THREE.Mesh(new THREE.ShapeGeometry(shape), new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
  slab.rotation.x = -Math.PI / 2;
  level.add(slab);
  const picker = createFloorPicker(model);
  assert.ok(picker.hasFloors);
  assert.ok(picker.pick(rayFrom([13, 8, 8])).distanceTo(new THREE.Vector3(13, 3, 8)) < 1e-6);
  assert.equal(picker.pick(rayFrom([12, 8, 8])), null);
  assert.equal(picker.pick(rayFrom([13, 0, 8], [0, 1, 0])), null);
  level.visible = false;
  assert.equal(picker.pick(rayFrom([13, 8, 8])), null);
});

test('furniture and railings block floor taps, while labels and faded cutaways allow them', () => {
  const model = new THREE.Group(), floor = tile();
  floor.userData.roomSurface = true;
  model.add(floor);
  const picker = createFloorPicker(model), ray = rayFrom([0, 3, 0]);
  const blocker = tile(); blocker.position.y = 1; model.add(blocker);
  assert.equal(picker.pick(ray), null);
  blocker.userData.reviewLabel = true;
  assert.ok(Math.abs(picker.pick(ray).y - .05) < 1e-6);
  blocker.userData.reviewLabel = false;
  blocker.position.y = 2;
  blocker.material.transparent = true; blocker.material.opacity = .025;
  assert.ok(picker.pick(ray));
  blocker.material.opacity = .23;
  assert.equal(picker.pick(ray), null);
  blocker.visible = false;
  assert.ok(picker.pick(ray));
  assert.equal(createFloorPicker(new THREE.Group().add(tile())).hasFloors, false);
});

test('standing clearance rejects hidden-by-cutaway walls and low overhangs, but preserves openings', () => {
  const model = new THREE.Group(), floor = tile();
  floor.userData.walkable = true;
  model.add(floor);
  const picker = createFloorPicker(model);
  const ray = rayFrom([0, 3, 0]);
  const wall = new THREE.Mesh(new THREE.BoxGeometry(.2, 3, .6),
    new THREE.MeshBasicMaterial({ transparent: true, opacity: .025 }));
  wall.position.y = 1.4; // camera and floor both lie inside this wall
  model.add(wall);
  assert.equal(picker.pick(ray), null);
  wall.position.x = .3;
  assert.ok(picker.pick(ray));
  wall.position.x = 0; wall.visible = false;
  assert.ok(picker.pick(ray), 'excluded floors and their walls consume no standing space');
  wall.visible = true; wall.material.visible = false;
  assert.ok(picker.pick(ray), 'a hidden material consumes no standing space');
  wall.material.visible = true;
  const annotation = new THREE.Group(); annotation.userData.reviewLabel = true;
  annotation.add(wall); model.add(annotation);
  assert.ok(picker.pick(ray), 'meshes within a review overlay consume no standing space');
  const table = tile(); table.position.y = .8; model.add(table);
  const underTable = rayFrom([0, .5, 2], [0, -.45, -2]);
  assert.equal(picker.pick(underTable), null);
  table.position.y = 2;
  assert.ok(picker.pick(underTable));
});

test('instances use their own face orientation, allowing treads but rejecting the sides', () => {
  const model = new THREE.Group();
  const step = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 2, 3), new THREE.MeshBasicMaterial(), 1);
  step.setMatrixAt(0, new THREE.Matrix4().makeRotationX(Math.PI / 2));
  step.userData.walkable = true;
  model.add(step);
  const picker = createFloorPicker(model);
  assert.ok(Math.abs(picker.pick(rayFrom([0, 4, 0])).y - 1.5) < 1e-6);
  assert.equal(picker.pick(rayFrom([0, 1, 4], [0, -.1, -1])), null);
});
