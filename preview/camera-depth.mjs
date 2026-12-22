import { Box3, Triangle, Vector3 } from 'three';

// EXT_clip_control uses [0, 1]. A point behind a reversed camera can have
// negative depth close to zero and still fall inside the old [-1, 1] test.
export function depthInView(camera, z) {
  return z >= (camera.reversedDepth ? 0 : -1) && z <= 1;
}

// A 5 mm near plane can lose several millimetres across a room on ordinary
// depth buffers. Before moving it out to 5 cm, protect the entire close-up
// frustum, including its corners and any foreground object away from target.
export function interiorNear(camera, root, near) {
  const proposed = 0.05;
  if (near >= proposed || !root || !camera.isPerspectiveCamera) return near;
  const halfHeight = Math.tan(camera.fov * Math.PI / 360) / camera.zoom;
  const radius = proposed * Math.hypot(1, halfHeight, halfHeight * camera.aspect);
  const close = new Box3().setFromCenterAndSize(camera.position, new Vector3().setScalar(2 * radius));
  const box = new Box3(), triangle = new Triangle();
  let remaining = 2048;
  function intersects(mesh) {
    const geometry = mesh.geometry;
    const bounds = mesh.boundingBox === undefined ? geometry : mesh;
    if (!bounds.boundingBox) bounds.computeBoundingBox();
    if (!box.copy(bounds.boundingBox).applyMatrix4(mesh.matrixWorld).intersectsBox(close)) return false;
    // Merged floors and walls often have one box enclosing the entire room.
    // Refine only small static batches. Fall back to the original near plane
    // for complex geometry instead of an unbounded scan on every frame.
    const { index, attributes: { position } } = geometry;
    if (!position || mesh.isInstancedMesh || mesh.isBatchedMesh || mesh.isSkinnedMesh || mesh.morphTargetInfluences) return true;
    const count = index?.count ?? position.count;
    if ((remaining -= count / 3) < 0) return true;
    const read = (point, i) => point.fromBufferAttribute(position, index ? index.getX(i) : i).applyMatrix4(mesh.matrixWorld);
    for (let i = 0; i + 2 < count; i += 3) {
      read(triangle.a, i);
      read(triangle.b, i + 1);
      read(triangle.c, i + 2);
      if (close.intersectsTriangle(triangle)) return true;
    }
    return false;
  }
  function occupied(node) {
    return node.visible && ((node.isMesh && intersects(node)) || node.children.some(occupied));
  }
  root.updateWorldMatrix(true, true);
  return occupied(root) ? near : proposed;
}
