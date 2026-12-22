import assert from 'node:assert/strict';
import test from 'node:test';
import { BoxGeometry, Group, Mesh, OrthographicCamera, PerspectiveCamera, Vector3 } from 'three';
import { depthInView, interiorNear } from '../preview/camera-depth.mjs';
import { createWallTransparency } from '../preview/wall-transparency.mjs';

for (const reversedDepth of [false, true]) {
  test('labels and cutaways respect both depth limits, reversed = ' + reversedDepth, () => {
    // The WebGL renderer sets this camera flag when binding a program.
    class Camera extends PerspectiveCamera {
      get reversedDepth() { return reversedDepth; }
    }
    const camera = new Camera(40, 1, 0.005, 10);
    camera.position.set(0, 1, 5);
    camera.updateMatrixWorld();
    const labelVisible = z => depthInView(camera, new Vector3(0, 1, z).project(camera).z);
    assert.equal(labelVisible(4.99), true);
    assert.equal(labelVisible(4.999), false);
    assert.equal(labelVisible(0), true);
    assert.equal(labelVisible(-6), false);
    assert.equal(labelVisible(8), false);

    const studio = new Group();
    const room = new Group();
    room.userData.roomRegion = { min:[-2,0,-4], max:[2,3,0] };
    const wall = new Mesh(new BoxGeometry(4, 3, 0.1));
    wall.position.set(0, 1.5, 0);
    wall.userData.wallId = 'street';
    studio.add(room, wall);
    const cutaway = createWallTransparency(studio);
    for (const [far, expected] of [[10, true], [4, false], [10, true]]) {
      camera.far = far;
      camera.updateProjectionMatrix();
      cutaway.update({camera});
      assert.equal(cutaway.isCutAway(wall), expected);
    }
    cutaway.dispose();
  });
}

test('ordinary depth raises the near plane only when the close foreground is clear', () => {
  const camera = new PerspectiveCamera(90, 2, 0.005, 1000);
  const room = new Mesh(new BoxGeometry(4, 3, 8));
  // A single mesh can enclose the whole room without any surface near the eye.
  assert.equal(interiorNear(camera, room, camera.near), 0.05);
  const prop = new Mesh(new BoxGeometry(0.01, 0.01, 0.01));
  prop.position.set(0.065, 0, -0.04);
  room.add(prop);
  assert.equal(interiorNear(camera, room, camera.near), camera.near);
  prop.position.z = -1;
  assert.equal(interiorNear(camera, room, camera.near), 0.05);
  assert.equal(interiorNear(camera, room, 0.4), 0.4);
  assert.equal(interiorNear(new OrthographicCamera(), room, 0.01), 0.01);
});
