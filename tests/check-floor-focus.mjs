import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { createFloorFocus } from '../preview/floor-focus.mjs';
import { createWallTransparency } from '../preview/wall-transparency.mjs';
import { roomViewBounds } from '../preview/project-stage.mjs';

function fixture(reducedMotion) {
  const root = new THREE.Group();
  const material = new THREE.MeshStandardMaterial({ color: 0x756855, transparent: true, opacity: 0.6 });
  const geometry = new THREE.BoxGeometry(8, 0.15, 12);
  const floors = ['lower', 'main', 'upper'].map((id, i) => {
    const group = new THREE.Group();
    group.userData.levelId = id;
    group.userData.elevationMm = (i - 1) * 3000;
    group.position.y = group.userData.elevationMm / 1000;
    const slab = new THREE.Mesh(geometry, material);
    slab.name = id + '-slab';
    const room = new THREE.Group();
    const mesh = new THREE.Mesh(geometry, [material, material]);
    const light = new THREE.PointLight(0xffffff, 14);
    room.add(mesh, light);
    group.add(slab, room);
    root.add(group);
    return { id, group, slab, mesh, light };
  });
  let redraws = 0;
  const controller = createFloorFocus({ THREE, root, invalidate: () => redraws++, reducedMotion });
  return { root, material, floors, controller, redraws: () => redraws };
}

test('a retained room cuts camera-facing walls and ceiling while preserving the authored glass and finishes', () => {
  const room = new THREE.Group();
  const plaster = new THREE.MeshStandardMaterial({ color: '#e9dac2' });
  const glass = new THREE.MeshPhysicalMaterial({ opacity: 0.42, transparent: true, depthWrite: false });
  const walls = [-2, 2].map((z, i) => {
    const group = new THREE.Group();
    group.userData.entityId = 'boundary-' + i;
    group.position.set(0, 1.5, z);
    const wall = new THREE.Mesh(new THREE.BoxGeometry(4, 3, 0.12), [plaster, glass, plaster, glass, plaster, glass]);
    group.add(wall);
    room.add(group);
    return wall;
  });
  const ceiling = new THREE.Mesh(new THREE.BoxGeometry(4, 0.1, 4), plaster);
  ceiling.userData.ceiling = true;
  ceiling.position.y = 3;
  room.add(ceiling);
  const mounted=new THREE.Group(),authoredFace=new THREE.Group();
  mounted.userData={kind:'furniture',itemId:'lamp',wallId:'shared-survey-wall'};
  authoredFace.userData={itemId:'lamp',wallId:'boundary-1'};
  const fixture=new THREE.Mesh(new THREE.BoxGeometry(.1,.2,.15),plaster);
  authoredFace.add(fixture);mounted.add(authoredFace);room.add(mounted);
  const region = { min: [-2, 0, -2], max: [2, 3, 2], footprint: [[-2,-2],[2,-2],[2,2],[-2,2]] };
  const cutaway = createWallTransparency(room, { roomRegion: region, wallFor: node => node.userData.entityId });
  const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 100);
  const target = new THREE.Vector3(0, 1, 0);
  function orbit(y, z) {
    camera.position.set(0,y,z);
    camera.lookAt(target);
    cutaway.update({camera,target});
  }
  orbit(4, 8);
  assert(cutaway.isCutAway(walls[1]));
  assert(cutaway.isCutAway(fixture));
  assert.equal(walls[0].material[1].opacity, 0.42);
  orbit(4, -8);
  assert(cutaway.isCutAway(walls[0]));
  assert.equal(walls[1].material[0].opacity, 1);
  assert.equal(walls[1].material[1].opacity, 0.42);
  assert.equal(walls[1].material[1].depthWrite, false);
  orbit(9, 0.1);
  assert(cutaway.isCutAway(ceiling));
  orbit(1, 0.5);
  assert.equal(ceiling.material.opacity, 1);
  assert.equal(plaster.opacity, 1);
  assert.equal(glass.opacity, 0.42);
  cutaway.dispose();
  for (const wall of walls) {
    assert.equal(wall.material[0], plaster);
    assert.equal(wall.material[1], glass);
  }
  assert.equal(ceiling.material, plaster);
});

test('fit includes the scoped roof at its frozen scene transform and excludes the neighboring wall span', () => {
  const root = new THREE.Group();
  const roof = new THREE.Mesh(new THREE.BoxGeometry(4, 0.2, 4));
  roof.matrixAutoUpdate = false;
  roof.matrix.makeTranslation(12, 8, -22);
  const capture = new THREE.Group().add(roof);
  capture.userData = { kind: 'mesh', entityId: 'pitched-roof' };
  const sharedWall = new THREE.Mesh(new THREE.BoxGeometry(1, 3, 30));
  sharedWall.userData = { kind: 'wall', entityId: 'party-wall' };
  root.add(capture, sharedWall);
  const room = {id:'studio', levelId:'upper', polygonMm:[[10000,20000],[14000,20000],[14000,24000],[10000,24000]]};
  const model = { rooms:[room], levels:[{id:'upper',elevationMm:3000}], walls:[{id:'party-wall',roomIds:['studio','loft'],heightMm:3000}] };
  const {bounds,region} = roomViewBounds(root, model, room.id, [{roomId:room.id,meshId:'pitched-roof'}]);
  assert.deepEqual(bounds.min.toArray(), [10, 3, -24]);
  assert.deepEqual([bounds.max.x, bounds.max.z], [14, -20]);
  assert(Math.abs(bounds.max.y - 8.1) < 1e-6);
  assert.equal(region.min[1],3);
});

test('a traced room leaves its high lintel visible until its author supplies elevated cutaway samples', () => {
  const root = new THREE.Group(), capture = new THREE.Group();
  capture.userData = {kind:'mesh',entityId:'trace'};
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(4,4),new THREE.MeshBasicMaterial({side:THREE.DoubleSide}));
  floor.rotation.x = -Math.PI/2;
  floor.userData.roomSurface = true;
  capture.add(floor);
  const lintel = new THREE.Mesh(new THREE.BoxGeometry(4,0.22,0.1),new THREE.MeshStandardMaterial());
  lintel.position.set(0,1.18,2);
  lintel.userData.wallId = 'gallery-lintel';
  const volume = {min:[-2,0,-2],max:[2,3,2]};
  const neighboring = new THREE.Group();
  neighboring.userData = {roomId:'other-room',roomRegion:volume};
  root.add(capture,lintel,neighboring);
  const room = {id:'gallery',levelId:'upper',polygonMm:[[-2000,-2000],[2000,-2000],[2000,2000],[-2000,2000]]};
  const model = {rooms:[room],levels:[{id:'upper',elevationMm:0}],walls:[],meshes:[{id:'trace',roomId:room.id}]};
  const camera = new THREE.PerspectiveCamera(45,1,0.01,100);
  camera.position.set(0,1.4,8);
  const target = new THREE.Vector3(0,0.5,0);
  camera.lookAt(target);
  function check(expected, faded) {
    const {sampleObjects,region} = roomViewBounds(root,model,room.id);
    assert.deepEqual([...sampleObjects],[expected]);
    const cutaway = createWallTransparency(root,{roomRegion:region,sampleObjects});
    cutaway.update({camera,target});
    assert.equal(cutaway.isCutAway(lintel),faded);
    cutaway.dispose();
  }
  check(floor,false);
  capture.userData.roomRegion = volume;
  check(capture,true);
});

test('hover brightens the selected floor, ghosts its neighbors and preserves picking and original materials', () => {
  const { root, material, floors, controller, redraws } = fixture();
  const [lower, main, upper] = floors;
  const originalColors = [material.color.clone(), material.emissive.clone()];
  const originalArray = main.mesh.material;
  const originalBounds = new THREE.Box3().setFromObject(root);
  controller.hover('main');
  const highlighted = main.slab.material;
  assert(highlighted.color.r > material.color.r && highlighted.emissive.g > material.emissive.g);
  assert.equal(highlighted.opacity, material.opacity);
  assert.equal(controller.hoveredId, 'main');
  for (const neighbor of [lower, upper]) {
    const muted = neighbor.slab.material;
    assert(muted.opacity > 0 && muted.opacity < material.opacity / 4);
    assert.equal(muted.depthWrite, false);
    assert.equal(muted.userData.floorHoverSourceOpacity, material.opacity);
    assert(muted.color.equals(material.color));
  }
  assert.equal(main.mesh.material[0], highlighted, 'meshes on a floor share presentation material copies');
  assert.notEqual(lower.slab.material, highlighted);
  assert(material.color.equals(originalColors[0]) && material.emissive.equals(originalColors[1]));
  const outline = main.group.getObjectByName('hovered-floor-outline');
  assert(outline?.userData.floorFocusOverlay);
  assert(new THREE.Box3().setFromObject(root).equals(originalBounds));
  assert.deepEqual(new THREE.Raycaster().intersectObject(outline), []);
  const wakeups = redraws();
  controller.hover('main');
  assert.equal(redraws(), wakeups);
  assert.equal(controller.update(1 / 60), false);
  controller.hover('upper');
  assert.equal(main.slab.material, highlighted, 'switching floors reuses the current copies');
  assert(highlighted.color.equals(material.color) && highlighted.emissive.equals(material.emissive));
  assert(highlighted.opacity < material.opacity / 4);
  assert.equal(upper.slab.material.opacity, material.opacity);
  assert(upper.slab.material.color.r > material.color.r);
  assert.equal(outline.parent, null);
  let disposals = 0;
  highlighted.addEventListener('dispose', () => disposals++);
  controller.hover(null);
  assert.equal(disposals, 1);
  assert.equal(controller.hoveredId, null);
  assert.equal(main.mesh.material, originalArray);
  assert(floors.every(floor => floor.slab.material === material));
  controller.hover('lower');
  controller.dispose();
  assert(floors.every(floor => floor.slab.material === material));
  assert(material.color.equals(originalColors[0]) && material.emissive.equals(originalColors[1]));
});

test('hover preserves materials and visibility set by the wall cutaway', () => {
  const { root, material, floors, controller } = fixture();
  const [lower, main] = floors;
  main.slab.userData.ceiling = true;
  const cutaway = createWallTransparency(root);
  cutaway.update({ camera: new THREE.OrthographicCamera(), plan: true });
  const cutawayMaterial = main.slab.material;
  assert.notEqual(cutawayMaterial, material);
  assert.equal(cutawayMaterial.opacity, 0);
  controller.hover('lower');
  assert.equal(main.slab.material.opacity, 0, 'ghosting must retain cut-away surfaces');
  controller.hover('main');
  assert.equal(main.slab.material.opacity, 0, 'highlighting must retain cut-away surfaces');
  controller.hover(null);
  assert.equal(main.slab.material, cutawayMaterial);
  controller.hover('main');
  controller.focus('lower');
  assert.equal(controller.hoveredId, null);
  assert.equal(main.slab.material, cutawayMaterial, 'beginning isolation must clear hover copies');
  cutaway.dispose();
  controller.update(0.15);
  controller.dispose();
  assert.equal(main.slab.material, material);
  assert.equal(lower.slab.material, material);
});

test('floor focus separates and fades other levels, reverses mid-motion, and restores shared materials', () => {
  const { material, floors, controller } = fixture();
  const [lower, main, upper] = floors;
  const original = lower.mesh.material;
  controller.focus('main');
  assert(controller.transitioning);
  controller.update(0.18);
  assert(lower.group.position.y < -3);
  assert(upper.group.position.y > 3);
  assert.equal(main.group.position.y, 0);
  assert.equal(main.slab.material, material);
  assert.notEqual(lower.slab.material, upper.slab.material);
  assert.equal(lower.mesh.material[0], lower.slab.material);
  assert(lower.slab.material.opacity > 0 && lower.slab.material.opacity < material.opacity * 0.25,
    'departing floors should have lost most of their opacity by 180 ms');
  assert(upper.group.position.y - 3 < 0.2, 'vertical drift should still be subtle as the floor fades');
  assert(lower.light.intensity < main.light.intensity);
  let disposals = 0;
  lower.slab.material.addEventListener('dispose', () => disposals++);
  const offset = lower.group.position.y;
  const opacity = lower.slab.material.opacity;
  controller.focus(null);
  assert.equal(lower.group.position.y, offset);
  assert.equal(lower.slab.material.opacity, opacity);
  controller.update(0.1);
  assert(lower.group.position.y > offset);
  assert(lower.slab.material.opacity > opacity);
  assert.equal(controller.update(1), false);
  assert.equal(disposals, 1);
  assert.equal(lower.mesh.material, original);
  assert.equal(lower.slab.material, material);
  assert.equal(lower.light.intensity, 14);

  controller.focus('upper');
  controller.update(1);
  assert.deepEqual(floors.map(floor => floor.group.visible), [false, false, true]);
  assert.deepEqual(floors.map(floor => floor.group.position.y), [-3, 0, 3]);
  controller.focus(null);
  controller.update(0.16);
  assert(main.group.visible);
  assert(main.group.position.y < 0);
  assert(main.slab.material.opacity < material.opacity * 0.10, 'returning floors are faint early in their travel');
  controller.dispose();
  assert.equal(controller.update(1), false);
  assert.deepEqual(floors.map(floor => floor.group.visible), [true, true, true]);
  assert(floors.every(floor => floor.slab.material === material));
  assert.deepEqual(floors.map(floor => floor.group.position.y), [-3, 0, 3]);
});

test('selecting a hovered floor continues from the opacity already on screen', () => {
  const { controller, material, floors: [lower, main, upper] } = fixture();
  controller.hover('main');
  const hoverOpacity = upper.slab.material.opacity;
  // The viewer clears pointer feedback before rebuilding the wall cutaway controller.
  const fromHover = controller.hoveredId;
  controller.hover(null);
  controller.focus('main', { fromHover });
  assert.equal(upper.slab.material.opacity, hoverOpacity);
  assert.equal(lower.slab.material.opacity, hoverOpacity);
  assert.equal(main.slab.material, material);
  controller.update(0.1);
  assert(upper.slab.material.opacity < hoverOpacity / 2);
  controller.update(1);
  assert.deepEqual([lower, main, upper].map(floor => floor.group.visible), [false, true, false]);
});

test('floor focus hides roofs and ceilings and restores their authored visibility', () => {
  const root = new THREE.Group();
  const concourse = new THREE.Group();
  concourse.userData.levelId = 'concourse';
  const studio = new THREE.Group();
  studio.userData.levelId = 'studio';
  const roof = new THREE.Group().add(new THREE.Mesh());
  roof.userData.roof = true;
  const ceiling = new THREE.Mesh();
  ceiling.userData.ceiling = true;
  const namedRoof = new THREE.Mesh();
  namedRoof.name = 'Pitched-Roof';
  const hiddenRoof = new THREE.Mesh();
  hiddenRoof.userData.roof = true;
  hiddenRoof.visible = false;
  const storage = new THREE.Mesh();
  storage.name = 'fireproof-storage';
  concourse.add(roof);
  studio.add(new THREE.Group().add(ceiling, namedRoof, hiddenRoof, storage));
  root.add(concourse, studio);
  const controller = createFloorFocus({ THREE, root, invalidate() {} });

  controller.hover('studio');
  assert(roof.visible && ceiling.visible && namedRoof.visible && storage.visible);
  controller.focus('studio', { immediate: true });
  assert(!ceiling.visible && !namedRoof.visible && !hiddenRoof.visible && storage.visible);

  controller.focus('concourse', { immediate: true });
  assert(!roof.visible && ceiling.visible && namedRoof.visible && !hiddenRoof.visible);
  controller.focus(null, { immediate: true });
  assert(roof.visible && ceiling.visible && namedRoof.visible && !hiddenRoof.visible);

  controller.focus('studio', { immediate: true });
  controller.dispose();
  assert(roof.visible && ceiling.visible && namedRoof.visible && !hiddenRoof.visible);
});

test('reduced motion and immediate navigation settle without an intermediate frame', () => {
  for (const reduced of [false, true]) {
    const { controller, floors } = fixture(() => reduced);
    controller.focus('main', { immediate: !reduced });
    assert.equal(controller.focusedId, 'main');
    assert.equal(controller.transitioning, false);
    assert.equal(controller.update(0), false);
    assert.deepEqual(floors.map(floor => floor.group.visible), [false, true, false]);
    controller.focus(null, { immediate: !reduced });
    assert(floors.every(floor => floor.group.visible));
  }
});

test('cutaway changes under a fading floor restore the original shared materials on return', () => {
  const {root,floors,material,controller}=fixture();
  const [,main]=floors,original=main.mesh.material;
  main.mesh.userData.ceiling=true;
  controller.focus('lower');
  controller.update(.1);
  const cutaway=createWallTransparency(root,{editMaterial:controller.editMaterial,willShow:controller.willShow});
  const camera=new THREE.OrthographicCamera();

  cutaway.update({camera,plan:true});
  controller.update(.02);
  assert(main.mesh.material.every(m=>m.opacity===0),'the fading floor keeps its ceiling cut away');
  assert(main.slab.material.opacity>0 && main.slab.material.opacity<material.opacity);
  cutaway.reveal(.5);
  controller.update(.04);
  for(const surface of main.mesh.material)assert(Math.abs(surface.opacity-main.slab.material.opacity*.5)<1e-9,
    'partially revealed surfaces compose their cutaway with the current floor fade');

  cutaway.dispose();
  controller.update(.02);
  assert(main.mesh.material.every(m=>m.opacity===main.slab.material.opacity),'removing cutaway reveals the existing floor opacity');
  assert.equal(material.opacity,.6,'the shared authored material is intact');
  controller.update(1);
  controller.focus(null);
  assert.equal(main.group.visible,false);
  assert.equal(controller.willShow(main.group),true,'sightlines include an arriving floor before it is drawn');
  controller.update(1);
  assert.equal(controller.willShow(main.group),false);
  assert.equal(main.mesh.material,original);
  assert.equal(main.slab.material,material);
  controller.dispose();
});
