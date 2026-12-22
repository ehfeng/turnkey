import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { createWallTransparency } from '../preview/wall-transparency.mjs';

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
