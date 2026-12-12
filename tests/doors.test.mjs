import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { buildInlineSlidingDoor, inlineSlidingDoorHit, setInlineSlidingDoorPosition } from '../lib/doors.mjs';

const options = { THREE, widthMm: 1600, heightMm: 2200 };
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} should be near ${b}`);
const bounds = object => new THREE.Box3().setFromObject(object);

test('flush leaves fit within the specified opening with recessed pulls', () => {
  const material = new THREE.MeshStandardMaterial({ color: 0x834226 });
  const door = buildInlineSlidingDoor({ ...options, material });
  const [left, right] = door.children.map(bounds);
  near(left.min.x, -0.797);
  near(right.max.x, 0.797);
  near(right.min.x - left.max.x, 0.003);
  for (const panel of [left, right]) {
    near(panel.min.y, 0.003);
    near(panel.max.y, 2.197);
    near(panel.min.z, -0.01);
    near(panel.max.z, 0.01);
  }
  for (const side of [-1, 1]) {
    const hit = x => new THREE.Raycaster(new THREE.Vector3(x * side, 1.05, 1), new THREE.Vector3(0, 0, -1)).intersectObject(door)[0];
    assert.equal(hit(0.4).object.material, material);
    const pull = hit(0.732);
    assert.ok(pull.point.z < hit(0.4).point.z);
    assert.equal(pull.object.name, 'recessed-pull');
    assert.deepEqual(inlineSlidingDoorHit(pull.object), { group: door, side });
  }
  assert.equal(inlineSlidingDoorHit(new THREE.Group()), null);
});

test('either leaf clears its neighbour before sliding and seats last when closing', () => {
  const door = buildInlineSlidingDoor({ ...options, thicknessMm: 32, clearanceMm: 6 });
  for (const side of [-1, 1]) {
    const moving = door.children.find(leaf => leaf.userData.inlineSlidingLeaf === side);
    const other = door.children.find(leaf => leaf !== moving);
    const start = moving.position.clone();
    const fixed = other.position.clone();
    for (const t of [0, 0.125, 0.25, 0.625, 1, 0.625, 0.25, 0.125, 0]) {
      setInlineSlidingDoorPosition(door, side * t);
      assert.deepEqual(other.position, fixed);
      assert.equal(moving.position.y, start.y);
      assert.ok(!bounds(moving).intersectsBox(bounds(other)));
      if (t <= 0.25) {
        near(moving.position.x, start.x);
        near(moving.position.z, 0.038 * t / 0.25);
      } else {
        near(bounds(moving).min.z - bounds(other).max.z, 0.006);
        near(moving.position.x, t === 1 ? fixed.x : 0);
      }
    }
    assert.deepEqual(moving.position, start);
  }
});

test('signed travel survives a scene round trip and stays local to each instance', () => {
  const original = buildInlineSlidingDoor(options);
  setInlineSlidingDoorPosition(original, -0.7);
  const loaded = new THREE.ObjectLoader().parse(JSON.parse(JSON.stringify(original.toJSON())));
  const clone = loaded.clone();
  clone.position.set(3, 2, 1);
  clone.rotation.y = Math.PI / 2;
  const { group, side } = inlineSlidingDoorHit(clone.getObjectByName('recessed-pull'));
  assert.equal(group, clone);
  assert.equal(side, -1);
  assert.equal(group.userData.inlineSlidingDoor.position, -0.7);
  setInlineSlidingDoorPosition(group, 1);
  assert.equal(loaded.userData.inlineSlidingDoor.position, -0.7);
  near(loaded.children[0].position.z, 0.028);
  near(group.children[0].position.z, 0);
  near(group.children[1].getWorldPosition(new THREE.Vector3()).x, 3.028);
});

test('invalid dimensions and positions cannot corrupt a door', () => {
  for (const bad of [{ widthMm: 0 }, { heightMm: Infinity }, { thicknessMm: NaN }, { clearanceMm: -1 }]) {
    assert.throws(() => buildInlineSlidingDoor({ ...options, ...bad }), RangeError);
  }
  const door = buildInlineSlidingDoor(options);
  for (const value of [NaN, -2, 1.1]) {
    assert.throws(() => setInlineSlidingDoorPosition(door, value), RangeError);
  }
  assert.equal(door.userData.inlineSlidingDoor.position, 0);
  door.userData.inlineSlidingDoor = { position: 0 };
  assert.equal(inlineSlidingDoorHit(door.getObjectByName('recessed-pull')), null);
});
