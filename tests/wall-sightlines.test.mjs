import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { createWallTransparency } from '../preview/wall-transparency.mjs';
import { modelWallClassifications } from '../preview/wall-classification.mjs';
import { sampleRoomPoints } from '../preview/wall-sightlines.mjs';

// Compare a full indexed model with small independent cutaways. The exact
// visibility of each barrier is independent of the other barriers.
function fixture(start, end) {
  const root = new THREE.Group(), panels = [];
  const levels = ['courtyard', 'terrace'].map((levelId, i) => {
    const level = new THREE.Group();
    level.userData.levelId = levelId;
    level.position.y = 3*i;
    level.rotation.y = .27*i;
    const room = new THREE.Group();
    room.userData.roomRegion = {min:[-4,0,-4], max:[4,3,4]};
    root.add(level.add(room));
    return level;
  });
  const glass = new THREE.MeshBasicMaterial({ transparent:true, opacity:.7 });
  for (let i = start; i < end; i++) {
    const angle = (i%16) * Math.PI/8;
    const panel = new THREE.Mesh(new THREE.BoxGeometry(2, 3, .1), glass);
    panel.position.set(4.6*Math.sin(angle), 1.5, 4.6*Math.cos(angle));
    panel.rotation.y = angle;
    panel.userData.wallId = 'panel-' + (i%16);
    levels[Math.floor(i/16)].add(panel);
    panels.push(panel);
  }
  const cutaway = createWallTransparency(root, {
    interiorWallFor: () => false,
    shell: { wallIds:new Set(['panel-0', 'panel-1']), fadedWallIds:['panel-1'] },
  });
  return { levels, cutaway, panels };
}

test('indexed wall fades match small groups through orbit, projection and level changes', t => {
  const whole = fixture(0, 32);
  const parts = Array.from({length:4}, (_, i) => fixture(i*8, (i+1)*8));
  t.after(() => { for (const item of [whole, ...parts]) item.cutaway.dispose(); });
  const camera = new THREE.PerspectiveCamera(55, 1, .01, 300), target = new THREE.Vector3(0, 2, 0);
  function render({levels,cutaway,panels}, i) {
    levels[1].visible = i%6 !== 2;
    cutaway.update({ camera, target, delta:i%3 ? 1/60 : 0, plan:i===12 });
    return panels.map(mesh => mesh.material.opacity);
  }
  let changed = false;
  for (let i = 0; i < 28; i++) {
    const radius = i%5 === 0 ? 4.8 : 12;
    camera.position.set(radius*Math.sin(i), i%7, radius*Math.cos(i));
    camera.aspect = i%2 ? 1.5 : 1;
    camera.updateProjectionMatrix();
    camera.lookAt(target);
    const result = render(whole, i);
    assert.deepEqual(result, parts.flatMap(part => render(part, i)), 'pose ' + i);
    changed ||= result.some(value => value < .7);
  }
  assert.ok(changed);
});

const recessedFootprint = [[-4,-4],[4,-4],[4,0],[.99,0],[.99,3],[.87,3],[.87,0],[-4,0]];

test('sightlines enter narrow concave recesses in measured polygons and traced meshes', () => {
  const region = { min: [-4,0,-4], max: [4,3,3], footprint: recessedFootprint };
  const shape = new THREE.Shape(recessedFootprint.map(([x,z]) => new THREE.Vector2(x,-z)));
  const floor = new THREE.Mesh(new THREE.ShapeGeometry(shape),new THREE.MeshBasicMaterial({side:THREE.DoubleSide}));
  floor.rotation.x = -Math.PI / 2;
  floor.updateWorldMatrix(true, true);
  const inRecess = point => point.x > .87 && point.x < .99 && point.z > 2;
  const box = new THREE.Box3().setFromObject(floor);
  assert.ok(sampleRoomPoints(floor, box).some(inRecess));
  const room = new THREE.Group();
  assert.ok(sampleRoomPoints(room, box, region).some(inRecess));
  assert.equal(sampleRoomPoints(room, box, region).some(point => point.z > .01 && (point.x < .87 || point.x > .99)), false);
  floor.geometry.dispose();
  floor.material.dispose();
});

test('a recessed facade fades even when the main room sightlines miss it', () => {
  const room = new THREE.Group();
  room.userData.roomRegion = { min: [-4,0,-4], max: [4,3,3], footprint: recessedFootprint };
  const wall = new THREE.Mesh(new THREE.BoxGeometry(.12, 3, .08), new THREE.MeshBasicMaterial());
  wall.userData.wallId = 'recess';
  wall.position.set(.93, 1.5, 3.06);
  room.add(wall);
  const cutaway = createWallTransparency(room, { interiorWallFor: () => false });
  const camera = new THREE.PerspectiveCamera(30, 1, .01, 100);
  const target = new THREE.Vector3(.93, 1.1, 1.5);
  camera.position.set(.93, 1.1, 6);
  camera.lookAt(target);
  cutaway.update({ camera, target });
  assert.equal(wall.material.opacity, .025);
  cutaway.dispose();
  wall.geometry.dispose();
  wall.material.dispose();
});

test('raised stair treads provide sightlines within each visible floor', () => {
  const root = new THREE.Group();
  function landing(id, x, y) {
    const level = new THREE.Group();
    level.userData.levelId = id;
    level.position.set(x, y, 0);
    root.add(level);
    const tread = new THREE.Mesh(new THREE.BoxGeometry(2, 1.8, .9), new THREE.MeshBasicMaterial());
    tread.position.y = .9;
    tread.userData.walkable = true;
    const wall = new THREE.Mesh(new THREE.BoxGeometry(2, .8, .12), new THREE.MeshBasicMaterial());
    wall.position.set(0, 2.2, .51);
    wall.userData.wallId = 'stair-enclosure';
    level.add(tread, wall);
    return { level, wall };
  }
  const lower = landing('studio', -1.4, 0), upper = landing('library', 1.4, 2);
  const cutaway = createWallTransparency(root, { interiorWallFor: () => false });
  const camera = new THREE.PerspectiveCamera(55, 1.5, .01, 100);
  const target = new THREE.Vector3(0, 3.2, 0);
  camera.position.set(0, 3.2, 12);
  camera.lookAt(target);
  cutaway.update({ camera, target });
  for (const { wall } of [lower, upper]) assert.equal(wall.material.opacity, .025);
  for (const [shown, hidden] of [[lower, upper], [upper, lower]]) {
    shown.level.visible = true;
    hidden.level.visible = false;
    cutaway.update({ camera, target });
    assert.equal(shown.wall.material.opacity, .025);
    assert.equal(hidden.wall.material.opacity, 1);
  }
  cutaway.dispose();
  root.traverse(object => {
    object.geometry?.dispose();
    object.material?.dispose();
  });
});

test('sightlines to projecting neighbors do not cut through the back of a recessed facade', t => {
  for (const reversed of [false, true]) {
    const level = new THREE.Group();
    const levelId = 'garden-level';
    level.userData.levelId = levelId;
    level.position.set(3, 2, -5);
    level.rotation.y = .37;
    function room(id, south, north, east) {
      const floor = new THREE.Group();
      floor.name = id;
      floor.userData.roomRegion = { min: [0, 0, -north], max: [east, 3, -south] };
      level.add(floor);
      return { id, levelId, polygonMm: [[0,south],[east,south],[east,north],[0,north]]
        .map(point => point.map(m => m * 1000)) };
    }
    const rooms = [room('kitchen', -2, 2, 4), room('study', 2, 6, 5.3), room('den', -6, -2, 5.3)];
    function wall(id, x) {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(.12, 3, 4), new THREE.MeshBasicMaterial());
      mesh.position.set(x, 1.5, 0);
      mesh.userData.wallId = id;
      level.add(mesh);
      const y = reversed ? 2000 : -2000;
      return { id, levelId, roomIds: ['kitchen'], thicknessMm: 120, startMm: [x*1000, y], endMm: [x*1000, -y] };
    }
    const walls = [wall('west', 0), wall('east', 4)];
    const shelf = new THREE.Mesh(new THREE.BoxGeometry(.3, .05, 2), new THREE.MeshBasicMaterial());
    shelf.position.set(3.8, 1.6, 0);
    shelf.userData = { wallId: 'east', itemId: 'shelf' };
    level.add(shelf);
    const classifications = modelWallClassifications({ rooms, walls });
    const cutaway = createWallTransparency(level, { wallClassificationFor: id => classifications.get(id) });
    t.after(() => {
      cutaway.dispose();
      level.traverse(object => { object.geometry?.dispose(); object.material?.dispose(); });
    });
    const camera = new THREE.PerspectiveCamera(45, 1.8, .01, 100);
    const target = level.localToWorld(new THREE.Vector3(2, 1.4, 0));
    function lookFrom(x) {
      camera.position.copy(level.localToWorld(new THREE.Vector3(x, 1.4, 0)));
      camera.lookAt(target);
      cutaway.update({ camera, target });
      return cutaway.fadedWallIds();
    }
    for (const [study, den] of [[false,false], [true,false], [false,true], [true,true]]) {
      level.getObjectByName('study').visible = study;
      level.getObjectByName('den').visible = den;
      assert.deepEqual(lookFrom(-6), ['west'], JSON.stringify({ study, den, reversed }));
      assert.equal(shelf.material.opacity, 1);
    }
    assert.deepEqual(lookFrom(10), ['east']);
    assert.equal(shelf.material.opacity, .025);
    assert.deepEqual(lookFrom(3.99), []);
    assert.equal(shelf.material.opacity, 1);
  }
});

test('mixed spans admit opposite entry directions and keep the two-way fallback local', () => {
  const root = new THREE.Group();
  root.userData.roomRegion = { min: [-4,0,-2], max: [4,3,2] };
  const wall = new THREE.Mesh(new THREE.BoxGeometry(8, 3, .12));
  wall.position.y = 1.5;
  wall.userData.wallId = 'crosswall';
  root.add(wall);
  const classification = {
    startMm: [-4000,0], endMm: [4000,0],
    spans: [
      { start: 0, end: .25, interior: false, exteriorSide: -1 },
      { start: .25, end: .5, interior: true },
      { start: .5, end: .75, interior: false, exteriorSide: 1 },
      { start: .75, end: 1, interior: false },
    ],
  };
  const cutaway = createWallTransparency(root, {
    wallClassificationFor: id => id === 'crosswall' ? classification : undefined,
  });
  const camera = new THREE.PerspectiveCamera(50, 1.8, .01, 100);
  function fadedSpans(z) {
    camera.position.set(0, 1.5, z);
    camera.lookAt(0, 1.5, 0);
    cutaway.update({ camera });
    return [-3,-1,1,3].map(x => cutaway.isCutAway(wall, new THREE.Vector3(x, 1.5, 0)));
  }
  assert.deepEqual(fadedSpans(8), [true, false, false, true]);
  assert.deepEqual(fadedSpans(-8), [false, false, true, true]);
  cutaway.dispose();
  wall.material.dispose();
  wall.geometry.dispose();
});
