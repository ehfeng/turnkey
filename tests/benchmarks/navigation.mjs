// node tests/benchmarks/navigation.mjs [baseline checkout with npm dependencies]
// Isolate CPU work between input and rendering. No GPU or project is needed.
import assert from 'node:assert/strict';
import { cpus } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

async function target(root) {
  const load = file => import(pathToFileURL(join(root, file)));
  const THREE = await load('node_modules/three/build/three.module.js');
  const { createFloorPicker } = await load('preview/walk-floor.mjs');
  const { createWallTransparency } = await load('preview/wall-transparency.mjs');
  return { THREE, createFloorPicker, createWallTransparency };
}

function orbit({ THREE, createWallTransparency }, side) {
  const root = new THREE.Group(), camera = new THREE.PerspectiveCamera(44, 1.4, .01, 500);
  const center = new THREE.Vector3(0, 2, 0);
  const plaster = new THREE.MeshStandardMaterial(), walls = [];
  const width = 4 * side, length = new THREE.BoxGeometry(4, 3, .12);
  const lid = new THREE.BoxGeometry(4, .12, 4);
  for (let floor = 0; floor < 2; floor++) {
    const level = new THREE.Group();
    level.userData.levelId = 'deck-' + floor;
    level.position.set(-width/2, floor * 3, -width/2);
    root.add(level);
    function barrier(x, z, { rotated = false, ceiling = false, interior = false } = {}) {
      const mesh = new THREE.Mesh(ceiling ? lid : length, plaster);
      mesh.userData = { wallId: 'face-' + walls.length, ceiling, interiorWall: interior };
      mesh.position.set(x, ceiling ? 3 : 1.5, z);
      if (rotated) mesh.rotation.y = Math.PI/2;
      level.add(mesh);
      walls.push(mesh);
    }
    for (let i = 0; i < side; i++) for (let j = 0; j < side; j++) {
      const x = 4*i, z = 4*j, room = new THREE.Group();
      room.name = [floor, i, j].join('-');
      room.userData.roomRegion = { min: [x,0,z], max: [x+4,3,z+4] };
      level.add(room);
      barrier(x+2, z, { interior: j > 0 });
      barrier(x, z+2, { rotated: true, interior: i > 0 });
      if (j === side-1) barrier(x+2, z+4);
      if (i === side-1) barrier(x+4, z+2, { rotated: true });
      barrier(x+2, z+2, { ceiling: true });
    }
  }
  const cutaway = createWallTransparency(root, { interiorWallFor: () => false });
  return {
    prepare(i) {
      const angle = i * Math.PI / 37;
      camera.position.set(2*width*Math.cos(angle), 5+width*.55, 2*width*Math.sin(angle));
      camera.lookAt(center);
      root.children[1].visible = i%12 < 9;
    },
    run() { cutaway.update({ camera, target: center, delta: 1/60 }); },
    output() {
      return [cutaway.activeRoom?.name, cutaway.fadedWallIds(), walls.map(mesh => mesh.material.opacity)];
    },
    dispose() { cutaway.dispose(); },
  };
}

function walk({ THREE, createFloorPicker }, count, steps = 1) {
  const root = new THREE.Group(), material = new THREE.MeshBasicMaterial();
  const floor = new THREE.Mesh(new THREE.BoxGeometry(80, .1, 80), material);
  floor.userData.walkable = true;
  floor.position.y = -.05;
  root.add(floor);
  const block = new THREE.BoxGeometry(.4, .8, .4);
  for (let i = 0; i < count; i++) {
    const item = new THREE.Mesh(block, material);
    item.position.set((i%64)-32, .4, (i%2 ? -1 : 1) * (1+Math.floor(i/64)));
    item.rotation.y = i*.05;
    root.add(item);
  }
  const partition = new THREE.Mesh(new THREE.PlaneGeometry(1, 2), material);
  partition.rotation.y = Math.PI/2;
  root.add(partition);
  const picker = createFloorPicker(root);
  const from = new THREE.Vector3(), to = new THREE.Vector3(), direction = new THREE.Vector3();
  let position;
  return {
    prepare(i) {
      const x = i%2 ? -.025 : .025;
      partition.position.set(0, 1, i%5 === 0 ? 0 : 3);
      from.set(x*(2*steps-1), 1.6, Math.sin(i)*.3);
      direction.set(-Math.sign(x), 0, 0);
    },
    run() {
      const probe = steps > 1 && picker.prepareWalk
        ? picker.prepareWalk(from, direction, .05, steps) : picker.walkPosition;
      position = from;
      for (let i = 0; i < steps && position; i++) {
        to.copy(position).addScaledVector(direction, .05);
        position = probe(position, to);
      }
    },
    output(i) {
      assert.equal(position === null, i%5 === 0, 'thin divider blocks either approach');
      return position?.toArray();
    },
  };
}

const current = await target(fileURLToPath(new URL('../../', import.meta.url)));
const versions = process.argv[2] ? [await target(resolve(process.argv[2])), current] : [current];
const results = { node: process.version, cpu: cpus()[0].model };
function measure(name, create, size) {
  const fixtures = versions.map(version => create(version, size));
  const samples = fixtures.map(() => []);
  for (let i = 0; i < 90; i++) {
    const outputs = [];
    for (const fixture of i%2 ? fixtures : fixtures.toReversed()) {
      fixture.prepare(i);
      const start = performance.now();
      fixture.run();
      const elapsed = performance.now() - start;
      if (i >= 16) samples[fixtures.indexOf(fixture)].push(elapsed);
      outputs.push(fixture.output(i));
    }
    if (outputs.length === 2) assert.deepEqual(outputs[0], outputs[1], name + ', step ' + i);
  }
  for (const fixture of fixtures) fixture.dispose?.();
  const summary = samples.map(values => {
    values.sort((a,b) => a-b);
    const quantile = p => Number(values[Math.floor(p * values.length)].toFixed(4));
    return { medianMs: quantile(.5), p95Ms: quantile(.95) };
  });
  results[name] = versions.length === 1 ? summary[0] : { before: summary[0], after: summary[1] };
}
for (const side of [1, 4, 6]) measure('cutaway ' + 2*side*side + ' rooms', orbit, side);
for (const n of [32, 512, 2048]) measure('step ' + n + ' obstacles', walk, n);
for (const n of [512, 2048]) measure('two steps ' + n + ' obstacles', (v, n) => walk(v, n, 2), n);
console.log(JSON.stringify(results, null, 2));
