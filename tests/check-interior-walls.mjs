import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { createWallTransparency } from '../preview/wall-transparency.mjs';
import { modelInteriorWalls } from '../preview/wall-classification.mjs';

const polygon = (x0, z0, x1, z1) => [[x0,z0],[x1,z0],[x1,z1],[x0,z1]];
const model = {
  rooms: [
    { id: 'workshop', levelId: 'mezzanine', polygonMm: polygon(-2000,-4000,2000,0) },
    { id: 'reading-nook', levelId: 'mezzanine', polygonMm: polygon(-2000,0,2000,4000) },
    { id: 'greenhouse', levelId: 'roof-deck', polygonMm: polygon(2000,-4000,6000,4000) },
    { id: 'unmeasured', levelId: 'mezzanine' },
  ],
  walls: [
    { id: 'divider', roomIds: ['workshop','reading-nook'], startMm: [-2000,0], endMm: [2000,0], thicknessMm: 120 },
    { id: 'facade', roomIds: ['workshop','reading-nook'], startMm: [2000,-4000], endMm: [2000,4000], thicknessMm: 200 },
    { id: 'stub', roomIds: ['workshop'], startMm: [0,-3000], endMm: [0,-1000], thicknessMm: 100 },
    { id: 'uncertain', roomIds: ['reading-nook','unmeasured'], startMm: [2000,0], endMm: [2000,4000], thicknessMm: 100 },
    { id: 'unmapped', levelId: 'mezzanine', roomIds: [], startMm: [6000,2000], endMm: [6500,2000], thicknessMm: 100 },
  ],
};
test('typed partitions stay opaque without mistaking a multi-room facade or rooms on another level for interior walls', () => {
  assert.deepEqual([...modelInteriorWalls(model)].sort(), ['divider','stub','uncertain','unmapped']);
});

function scene({ traced = false, scoped = false, rotated = false } = {}) {
  const root = new THREE.Group();
  const level = new THREE.Group();
  level.userData.levelId = 'mezzanine';
  if (rotated) {
    level.rotation.y = .6;
    level.position.set(3, 2, -5);
  }
  root.add(level);
  const plaster = new THREE.MeshStandardMaterial();
  function floor(id, z) {
    if (traced) {
      const floor = new THREE.Mesh(new THREE.PlaneGeometry(4,4),new THREE.MeshStandardMaterial({side:THREE.DoubleSide}));
      floor.rotation.x = -Math.PI/2;
      floor.position.z = z;
      floor.userData.roomSurface = true;
      level.add(floor);
    } else {
      const room = new THREE.Group();
      room.userData = {roomId:id,roomRegion:{min:[-2,0,z-2],max:[2,3,z+2],footprint:polygon(-2,z-2,2,z+2)}};
      level.add(room);
    }
  }
  floor('workshop', -2);
  if (!scoped) floor('reading-nook', 2);
  function wall(id, z, glass = false) {
    const wall = new THREE.Group();
    wall.position.set(0,1.5,z);
    wall.userData.wallId = id;
    const material = glass ? [plaster, new THREE.MeshStandardMaterial({transparent:true,opacity:.4})] : plaster;
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(4,3,.12),material);
    wall.add(mesh);level.add(wall);
    return mesh;
  }
  const divider = wall('divider',0,true), front = wall('front',4), rear = wall('rear',-4);
  const attachment = new THREE.Mesh(new THREE.BoxGeometry(.1,.2,.1),plaster);
  attachment.position.set(0,1.5,.12);
  attachment.userData = { wallId:'divider', itemId:'sconce' };
  level.add(attachment);
  root.updateWorldMatrix(true,true);
  return {root,level,divider,front,rear,attachment,plaster};
}

for (const options of [{}, {traced:true}, {rotated:true}, {scoped:true}]) {
  test('3D cutaway preserves divider and wall attachment, but reveals the exterior ('+JSON.stringify(options)+')', () => {
    const {root,level,divider,front,rear,attachment,plaster} = scene(options);
    const protectedIds = modelInteriorWalls(model);
    const cutaway = createWallTransparency(root, options.scoped ? {
      interiorWallFor: id => model.walls.some(w => w.id === id) ? protectedIds.has(id) : undefined,
    } : {});
    const camera = new THREE.PerspectiveCamera(45,1,.01,100);
    for (const z of [12,-12]) {
      const target = level.localToWorld(new THREE.Vector3(0,1,0));
      camera.position.copy(level.localToWorld(new THREE.Vector3(0,4,z)));
      camera.lookAt(target);
      cutaway.update({camera,target});
      assert.equal(cutaway.isCutAway(divider),false);
      assert.equal(cutaway.isCutAway(attachment),false);
      assert.equal(divider.material[0],plaster);
      assert.equal(divider.material[1].opacity,.4,'authored glass is unchanged');
      assert.equal(attachment.material,plaster);
      const near = z > 0 ? front : rear;
      assert.equal(cutaway.isCutAway(near),true);
      assert.equal(near.material.opacity,.025);
    }
    cutaway.dispose();
    assert.equal(front.material,plaster);
    assert.equal(rear.material,plaster);
  });
}
