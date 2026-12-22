import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BackSide, BoxGeometry, BufferGeometry, DoubleSide, Float32BufferAttribute, Group,
  InstancedMesh, Matrix4, Mesh, MeshStandardMaterial, PlaneGeometry, Texture,
} from 'three';
import { findSurfaceOverlaps } from '../lib/surface-overlaps.mjs';

function panel(name, geometry = new PlaneGeometry(), options) {
  const mesh = new Mesh(geometry, new MeshStandardMaterial(options));
  mesh.name = name;
  return mesh;
}

test('a ceiling finish and a partly overlapping solid give one actionable warning in world metres', () => {
  const studio = new Group(), bay = new Group();
  bay.userData.featureId = 'vault finish';
  const face = panel('', new PlaneGeometry(3, 2, 3, 2), {color: 0x80a0ff, side: DoubleSide});
  const cap = panel('roof cap', new BoxGeometry(2, 2, 0.2));
  cap.position.set(1.5, 0, -0.1);
  studio.add(bay, cap);
  bay.add(face);
  studio.rotation.x = Math.PI / 2;
  studio.position.set(1, 3, 2);
  const issues = findSurfaceOverlaps(studio);
  assert.deepEqual(JSON.parse(JSON.stringify(issues)), issues);
  assert.equal(issues.length, 1);
  const [{kind, message, areaM2, pointM: [x, y, z]}] = issues;
  assert.equal(kind, 'coplanar_overlap');
  assert.match(message, /vault finish/);
  assert.match(message, /roof cap/);
  assert.match(message, /2 m²/);
  assert.equal(areaM2, 2);
  assert.ok(x > 1.5 && x < 2.5 && z > 1 && z < 3);
  assert.equal(y, 3);
  assert.equal(face.material.polygonOffset, false);
  assert.deepEqual(findSurfaceOverlaps(studio), issues);
});

test('tilted, mirrored and nonuniform transforms retain their true surface area', () => {
  const room = new Group(), frame = new Group();
  frame.rotation.set(0.51, -0.9, 1.2);
  frame.position.set(-3, 5, 2);
  frame.scale.set(2, 3, 1);
  room.add(frame);
  const a = panel('wall'), b = panel('tapestry', new PlaneGeometry().toNonIndexed());
  b.scale.x = -1;
  frame.add(a, b);
  assert.equal(findSurfaceOverlaps(room)[0].areaM2, 6);
  b.position.z = 0.0005;
  assert.deepEqual(findSurfaceOverlaps(room), []);
  b.position.z = 0;
  b.rotation.x = 0.001;
  assert.deepEqual(findSurfaceOverlaps(room), []);
});

test('instancing distinguishes owner placements and ignores distant copies', () => {
  const panes = new InstancedMesh(new PlaneGeometry(), new MeshStandardMaterial({color: 0x123456}), 3);
  panes.name = 'tile';
  panes.setMatrixAt(0, new Matrix4().makeTranslation(12, 0, 0));
  panes.setMatrixAt(1, new Matrix4().makeTranslation(0.25, 0, 0));
  panes.setMatrixAt(2, new Matrix4().makeTranslation(30, 0, 0));
  const wall = panel('backing');
  const [warning] = findSurfaceOverlaps(new Group().add(panes, wall));
  assert.equal(warning.areaM2, 0.75);
  assert.deepEqual(warning.owners, ['tile [1]', 'backing']);
});

test('overlapping bounds, shared edges, opposite faces and touching solids are harmless', () => {
  const triangle = new BufferGeometry();
  triangle.setAttribute('position', new Float32BufferAttribute([0,0,0, 1,0,0, 0,1,0], 3));
  const a = panel('A', triangle), b = panel('B', triangle);
  const group = new Group().add(a, b);
  b.rotation.z = Math.PI;
  b.position.set(1.1, 1, 0);
  assert.deepEqual(findSurfaceOverlaps(group), []);
  b.position.x = 1;
  assert.deepEqual(findSurfaceOverlaps(group), []);
  b.rotation.set(0, 0, 0);
  b.position.set(0, 0, 0);
  b.material.side = BackSide;
  assert.deepEqual(findSurfaceOverlaps(group), []);
  a.geometry = b.geometry = new BoxGeometry();
  a.material.side = b.material.side = DoubleSide;
  b.position.x = 1;
  assert.deepEqual(findSurfaceOverlaps(group), []);
});

test('visibility, depth priority, material groups and draw ranges match the rendered geometry', () => {
  const panelGroup = new Group(), backing = panel('backing'), face = panel('paint');
  const room = new Group().add(backing, panelGroup.add(face));
  panelGroup.visible = false;
  assert.deepEqual(findSurfaceOverlaps(room), []);
  panelGroup.visible = true;
  face.layers.set(1);
  assert.deepEqual(findSurfaceOverlaps(room), []);
  face.layers.set(0);
  for (const options of [{visible:false}, {transparent:true}, {opacity:0.4}, {depthTest:false},
    {depthWrite:false}, {colorWrite:false}, {wireframe:true}, {polygonOffset:true,polygonOffsetUnits:-4}]) {
    face.material = new MeshStandardMaterial(options);
    assert.deepEqual(findSurfaceOverlaps(room), []);
  }
  backing.material = face.material.clone();
  assert.equal(findSurfaceOverlaps(room).length, 1);
  face.material = [backing.material.clone(), new MeshStandardMaterial({visible:false})];
  face.geometry.addGroup(0, 3, 0);
  face.geometry.addGroup(3, 3, 1);
  assert.equal(findSurfaceOverlaps(room)[0].areaM2, 0.5);
  face.geometry.setDrawRange(3, 3);
  assert.deepEqual(findSurfaceOverlaps(room), []);
});

test('opaque cover hides a seam, while a partial cover leaves an exposed strip', () => {
  const front = panel('trim');
  front.position.z = 0.02;
  const room = new Group().add(panel('paint'), panel('base'), front);
  assert.deepEqual(findSurfaceOverlaps(room), []);
  front.position.x = 0.07;
  const [issue] = findSurfaceOverlaps(room);
  assert.ok(issue.pointM[0] < -0.43);
});

test('a wall ending against the ceiling hides the part of the overlap inside the wall', () => {
  const room = new Group();
  const wall = panel('wall', new BoxGeometry(1, 1, 2));
  const band = panel('band', new BoxGeometry(1, 1, 0.2));
  const ceiling = panel('ceiling', new PlaneGeometry(2, 2), {side: DoubleSide});
  wall.position.z = 1;
  band.position.z = -0.1;
  room.add(ceiling, wall, band);
  assert.deepEqual(findSurfaceOverlaps(room), []);
  band.position.x = 0.05;
  const issue = findSurfaceOverlaps(room).find(warning => warning.owners.includes('band'));
  assert.ok(issue.pointM[0] > 0.5);
});

test('results are ordered by area with a deterministic threshold and cap', () => {
  const room = new Group();
  for (let i = 1; i <= 25; i++) {
    const a = panel('panel' + i), b = panel('lining' + i);
    a.position.z = b.position.z = i;
    a.scale.x = b.scale.x = i / 100;
    room.add(a, b);
  }
  assert.equal(findSurfaceOverlaps(room).length, 20);
  const issues = findSurfaceOverlaps(room, {maxWarnings: 2});
  assert.deepEqual(issues.map(w => w.areaM2), [0.25, 0.24]);
  assert.equal(findSurfaceOverlaps(room, {minAreaM2: 0.225}).length, 3);
});

test('a double-sided finish draws from its reverse side over a solid backing', () => {
  const face = panel('wash', new PlaneGeometry(), {side: DoubleSide});
  const wall = panel('stud wall', new BoxGeometry());
  wall.position.z = 0.5;
  const room = new Group().add(face, wall);
  assert.equal(findSurfaceOverlaps(room)[0].areaM2, 1);
});

test('a shared material and similar names still identify two distinct owners', () => {
  const face = panel('cladding');
  const copy = face.clone();
  copy.geometry = new PlaneGeometry(1, 1, 40, 40);
  const [issue] = findSurfaceOverlaps(new Group().add(face, copy));
  assert.equal(issue.areaM2, 1);
  assert.notEqual(issue.owners[0], issue.owners[1]);
  assert.ok(issue.owners.every(owner => issue.message.includes(owner)));
});

test('different finishes precede larger matching paint even with a shared tint', () => {
  const room = new Group();
  for (const [i, options] of [{}, {color: 0x563b27}, {roughness: 0.2}, {map: new Texture()}].entries()) {
    const base = panel('support'), face = panel('face ' + i, new PlaneGeometry(), options);
    base.position.x = face.position.x = i * 2;
    face.scale.x = 1 - i / 5;
    room.add(base, face);
  }
  const issues = findSurfaceOverlaps(room);
  assert.deepEqual(issues.map(w => w.areaM2), [0.8, 0.6, 0.4, 1]);
  assert.deepEqual(findSurfaceOverlaps(room, {maxWarnings: 3}), issues.slice(0, 3));
});

test('more than a hundred covered conflicts cannot crowd out an exposed seam', () => {
  const room = new Group(), covers = new Group();
  for (let i = 0; i < 120; i++) {
    const a = panel('slab'), b = panel('lining', undefined, {color: 0x442211}), cover = panel('cover');
    a.position.z = b.position.z = i + 1;
    cover.position.z = a.position.z + 0.02;
    room.add(a, b);
    covers.add(cover);
  }
  room.add(covers, panel('partition'), panel('mural', new PlaneGeometry(0.5, 1), {color: 0x0055dd}));
  const issues = findSurfaceOverlaps(room);
  assert.deepEqual(issues.map(w => w.owners), [['partition', 'mural']]);
  covers.visible = false;
  assert.equal(findSurfaceOverlaps(room, {maxWarnings: 500}).length, 100);
});

test('a pair of solids reports one exposed plane, excluding covered sides from the area', () => {
  const geometry = new BoxGeometry(2, 3, 0.5);
  const room = new Group().add(panel('cabinet', geometry), panel('lining', geometry, {color: 0x336699}));
  assert.deepEqual(findSurfaceOverlaps(room).map(w => w.areaM2), [6]);
  for (const z of [-0.27, 0.27]) {
    const cover = panel('cover', new PlaneGeometry(2, 3));
    cover.position.z = z;
    room.add(cover);
  }
  const issues = findSurfaceOverlaps(room);
  assert.deepEqual(issues.map(w => w.areaM2), [1.5]);
  assert.equal(Math.abs(issues[0].pointM[0]), 1);
});
