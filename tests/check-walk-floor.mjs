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

test('an unmarked level shell is walkable at its local datum and keeps real floor openings', () => {
  const model = new THREE.Group(), level = new THREE.Group(), shell = new THREE.Group();
  level.userData = { levelId: 'atrium-deck', walkFloorY: .13 };
  level.position.set(12, 3.4, 8);
  const shape = new THREE.Shape().moveTo(-2, -2).lineTo(2, -2).lineTo(2, 2).lineTo(-2, 2).closePath();
  shape.holes.push(new THREE.Path().moveTo(-.5, -.5).lineTo(-.5, .5).lineTo(.5, .5).lineTo(.5, -.5).closePath());
  const surface = new THREE.Mesh(new THREE.ShapeGeometry(shape), new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
  surface.rotation.x = -Math.PI / 2;
  surface.position.y = .14;
  model.add(level.add(shell.add(surface)));

  const picker = createFloorPicker(model);
  const ray = rayFrom([13, 7, 8]);
  assert.ok(picker.hasFloors);
  assert.ok(picker.pick(ray)?.distanceTo(new THREE.Vector3(13, 3.54, 8)) < 1e-6);
  assert.equal(picker.pick(rayFrom([12, 7, 8])), null, 'the opening has no floor to select');
  assert.equal(picker.pick(rayFrom([13, 3, 8], [0, 1, 0])), null, 'the underside is not walkable');
  const step = picker.walkPosition(new THREE.Vector3(13, 5.14, 8), new THREE.Vector3(13.04, 5.14, 8));
  assert.ok(step?.distanceTo(new THREE.Vector3(13.04, 5.14, 8)) < 1e-6);

  shell.visible = false;
  assert.equal(picker.pick(ray), null);
  shell.visible = true;
  surface.position.y += .6;
  assert.equal(picker.pick(ray), null, 'a high ledge is not the level floor');
  surface.position.y = .14;
  surface.rotation.x = -Math.PI / 6;
  assert.equal(picker.pick(ray), null, 'a steep face is not floor even at the datum');
});

test('inferred floor stays blocked by nearby furniture, wall geometry and explicit opt-outs', () => {
  const level = new THREE.Group(), threshold = tile(), detail = new THREE.Group();
  level.userData = { levelId: 'mezzanine', walkFloorY: 0 };
  threshold.position.y = -.05;
  const blocker = new THREE.Mesh(new THREE.BoxGeometry(.6, .02, .6), new THREE.MeshBasicMaterial());
  blocker.position.y = .01;
  level.add(threshold, detail.add(blocker));
  const ray = rayFrom([0, 2, 0]);
  const picker = createFloorPicker(level);
  for (const data of [{ itemId: 'low-table' }, { turnkeyPlacement: { id: 'floor-cabinet' } },
    { roomId: 'mezzanine-shop' }, { kind: 'wall' }, { kind: 'opening' }, { kind: 'furniture' }, { walkable: false }]) {
    detail.userData = data;
    assert.equal(picker.pick(ray), null, JSON.stringify(data));
  }
  detail.visible = false;
  assert.ok(picker.pick(ray), 'the threshold is selectable when clear');
  threshold.userData.walkable = false;
  assert.equal(picker.pick(ray), null, 'an explicitly excluded floor stays excluded');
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
  assert.ok(picker.pickDestination(ray, { isCutAway: (object, point) => object === blocker && point.x <= 0 }));
  assert.equal(picker.pickDestination(ray, { isCutAway: (object, point) => object === blocker && point.x > 0 }), null);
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

test('keyboard steps follow nearby treads and stop at floor edges', () => {
  const room = new THREE.Group(), floor = tile(), tread = tile(), lowerFloor = tile();
  floor.userData.roomSurface = true;
  tread.userData.walkable = lowerFloor.userData.walkable = true;
  floor.position.y = -.05;
  tread.scale.x = .25;
  tread.position.set(1.22, .17, 0);
  lowerFloor.position.set(-1, -3.05, 0);
  room.add(floor, tread, lowerFloor);
  const { walkPosition } = createFloorPicker(room);
  const start = new THREE.Vector3(.95, 1.6, 0);
  const proposed = new THREE.Vector3(1, 1.6, 0);
  const raised = walkPosition(start, proposed);
  assert.ok(raised.distanceTo(new THREE.Vector3(1, 1.82, 0)) < 1e-6);
  assert.ok(walkPosition(raised, start).distanceTo(start) < 1e-6);
  assert.equal(proposed.y, 1.6);

  // Even a walkable floor directly below the edge cannot catch a walking step.
  assert.equal(walkPosition(new THREE.Vector3(-.98, 1.6, 0), new THREE.Vector3(-1.03, 1.6, 0)), null);
  tread.position.y = .28;
  assert.equal(walkPosition(start, proposed), null);
});

test('keyboard steps stop at an obstruction between clear endpoints', () => {
  const room = new THREE.Group(), floor = tile();
  floor.userData.roomSurface = true;
  floor.position.y = -.05;
  const partition = new THREE.Mesh(new THREE.PlaneGeometry(1, 2),
    new THREE.MeshBasicMaterial({ transparent: true, opacity: .025 }));
  partition.rotation.y = Math.PI / 2;
  partition.position.y = 1;
  room.add(floor, partition);
  const { walkPosition } = createFloorPicker(room);
  const left = new THREE.Vector3(-.02, 1.6, 0), right = new THREE.Vector3(.02, 1.6, 0);
  assert.equal(walkPosition(left, right), null);
  assert.equal(walkPosition(right, left), null);
  partition.visible = false;
  assert.ok(walkPosition(left, right).distanceTo(right) < 1e-6);
});

test('step candidates track door motion, replacement geometry and off-path pointer picks', () => {
  const room = new THREE.Group(), floor = tile(), hinge = new THREE.Group();
  floor.userData.walkable = true;
  floor.position.y = -.05;
  const door = new THREE.Mesh(new THREE.BoxGeometry(.01, 2, 1), new THREE.MeshBasicMaterial());
  door.geometry.computeBoundingBox();
  hinge.position.set(0, 1, -.5);
  hinge.scale.set(-1, 1, 1);
  door.position.z = .5;
  room.add(floor, hinge.add(door));
  const picker = createFloorPicker(room);
  const left = new THREE.Vector3(-.025, 1.6, 0), right = new THREE.Vector3(.025, 1.6, 0);
  const step = () => picker.walkPosition(left, right);
  for (let i = 0; i < 3; i++) {
    hinge.rotation.y = Math.PI / 2;
    assert.ok(step());
    assert.equal(picker.pick(rayFrom([.4, 3, -.5])), null, 'the open leaf still occludes a click');
    hinge.rotation.y = 0;
    assert.equal(step(), null);
  }
  door.geometry = new THREE.BoxGeometry(.01, 2, .4).translate(0, 0, .3);
  assert.ok(step());
  door.geometry = new THREE.BoxGeometry(.01, 2, 1);
  assert.equal(step(), null, 'a new geometry without bounds still blocks');
  room.remove(hinge);
  assert.ok(step());
});

test('a shifted instance blocks a step even when the base geometry is far away', () => {
  const room = new THREE.Group(), floor = tile();
  floor.userData.walkable = true;
  floor.position.y = -.05;
  const blocker = new THREE.InstancedMesh(new THREE.BoxGeometry(.01, 2, 1), new THREE.MeshBasicMaterial(), 1);
  blocker.geometry.computeBoundingBox();
  blocker.position.set(6, 1, 0);
  blocker.setMatrixAt(0, new THREE.Matrix4().makeTranslation(-6, 0, 0));
  room.add(floor, blocker);
  const { walkPosition } = createFloorPicker(room);
  const left = new THREE.Vector3(-.025, 1.6, 0), right = new THREE.Vector3(.025, 1.6, 0);
  assert.equal(walkPosition(left, right), null);
  blocker.visible = false;
  assert.ok(walkPosition(left, right));
});

test('movement cells agree with live probes across a tread and a moving thin partition', () => {
  const room = new THREE.Group(), floor = tile(), tread = tile();
  floor.userData.walkable = tread.userData.walkable = true;
  floor.position.y = -.05;
  tread.position.set(1, .17, 0);
  const partition = new THREE.Mesh(new THREE.PlaneGeometry(1, 2), new THREE.MeshBasicMaterial());
  partition.rotation.y = Math.PI / 2;
  room.add(floor, tread, partition);
  const picker = createFloorPicker(room);
  const direction = new THREE.Vector3(1, 0, 0);
  const start = new THREE.Vector3(-.025, 1.6, 0);
  for (const x of [.05, 2, -.01, 2]) {
    partition.position.set(x, 1, 0);
    const probe = picker.prepareWalk(start, direction, .05, 2);
    let from = start;
    for (let i = 0; i < 2; i++) {
      const to = from.clone().addScaledVector(direction, .05);
      const hit = probe(from, to);
      assert.deepEqual(hit, picker.walkPosition(from, to));
      if (!hit) break;
      assert.ok(Math.abs(hit.y - 1.82) < 1e-6);
      from = hit;
    }
    if (x === 2) assert.ok(from.x > .05);
    else assert.ok(from.x < x);
  }
});

const inside = { allowSeats: true };
function furnishedRoom() {
  const room = new THREE.Group(), floor = tile(), item = new THREE.Group();
  room.name = 'guest-bed';
  room.userData.roomId = 'guest-bed';
  floor.userData.roomSurface = true;
  floor.position.y = -.05;
  const cushion = new THREE.Mesh(new THREE.BoxGeometry(1.8, .45, .9), new THREE.MeshBasicMaterial());
  cushion.position.y = .225;
  room.add(floor, item.add(cushion));
  return { room, item, cushion, picker: createFloorPicker(room) };
}

test('only a walkthrough can sit, and only on recognized furniture', () => {
  const { item, picker } = furnishedRoom();
  const ray = rayFrom([.2, 2, .1]);
  for (const name of ['Bedside table', 'Bedroom', 'sofa-table', 'chair', '']) {
    item.name = name;
    assert.equal(picker.pickDestination(ray, inside), null);
  }
  item.name = 'asset-23';
  for (const info of [{ itemId: 'king_bed' }, { furnitureName: 'Blue couch' }, { designAssetRevision: 'cornerSofa' },
    { turnkeyPlacement: { id: 'loveseat-2' } }]) {
    item.userData = info;
    assert.equal(picker.pick(ray), null);
    const { point, eyeHeight } = picker.pickDestination(ray, inside);
    assert.ok(point.distanceTo(new THREE.Vector3(.2, .45, .1)) < 1e-6);
    assert.equal(eyeHeight, .75);
  }
  item.visible = false;
  assert.equal(picker.pickDestination(ray, inside).eyeHeight, 1.6);
});

test('a rotated sofa back leads to the cushion on its level and a box proxy uses a seated estimate', () => {
  const { room, item, picker, cushion } = furnishedRoom();
  room.position.set(1, 3, -2);
  item.rotation.y = Math.PI / 2;
  item.name = 'sofa';
  const back = new THREE.Mesh(new THREE.BoxGeometry(1.8, .9, .2), new THREE.MeshBasicMaterial());
  back.position.set(0, .45, -.35);
  item.add(back);
  const ray = rayFrom([.65, 5, -2]);
  const { point, eyeHeight } = picker.pickDestination(ray, inside);
  assert.ok(point.x > .75 && point.x < 1.45);
  assert.ok(Math.abs(point.y + eyeHeight - 4.2) < 1e-6);
  item.remove(back);
  cushion.scale.y = 2;
  cushion.position.y = .45;
  const proxy = picker.pickDestination(ray, inside);
  assert.ok(Math.abs(proxy.point.y + proxy.eyeHeight - 4.2) < 1e-6);
});

test('the visible seat needs seated clearance and cannot be picked through other meshes', () => {
  const { room, item, picker } = furnishedRoom();
  item.name = 'bed';
  const ray = rayFrom([0, 1.6, 2], [0, -1.15, -2]);
  const blocker = tile();
  blocker.scale.set(.2, 1, .2);
  room.add(blocker);
  blocker.position.set(0, 1.4, 0);
  assert.ok(picker.pickDestination(ray, inside));
  blocker.position.y = 1.1;
  assert.equal(picker.pickDestination(ray, inside), null);
  blocker.position.set(0, 1.025, 1);
  assert.equal(picker.pickDestination(ray, inside), null);
});
