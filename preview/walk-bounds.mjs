import { Box3, Mesh } from 'three';

// Only a keyboard step has a known short path. Project the local box onto
// the two horizontal world axes, keeping all heights for treads and clearance.
// Read the live transform so moving doors and furniture need no invalidation.
export function nearStep(mesh, step) {
  const bounds = mesh.geometry?.boundingBox;
  // Cold meshes, instances, custom picking and deforming geometry keep their
  // existing raycast path. Their local geometry may not bound the object.
  if (!bounds || mesh.raycast !== Mesh.prototype.raycast || mesh.morphTargetInfluences) return true;
  const { min, max } = bounds, m = mesh.matrixWorld.elements;
  if (m[3] || m[7] || m[11] || m[15] !== 1) return true;
  return overlapsAxis(m[0], m[4], m[8], m[12], min, max, step.min.x, step.max.x)
    && overlapsAxis(m[2], m[6], m[10], m[14], min, max, step.min.z, step.max.z);
}

// The extrema of an affine transform occur at box corners. Choose each
// corner by the sign of its contribution, including reflected transforms.
function overlapsAxis(a, b, c, offset, min, max, start, end) {
  const x1 = a * min.x, x2 = a * max.x, y1 = b * min.y, y2 = b * max.y, z1 = c * min.z, z2 = c * max.z;
  return !(Math.min(x1, x2) + Math.min(y1, y2) + Math.min(z1, z2) + offset > end
    || Math.max(x1, x2) + Math.max(y1, y2) + Math.max(z1, z2) + offset < start);
}

// Only build cells for the short path the current keyboard tick will visit.
// Indexing the rest of the house would cost more than a second traversal.
export function indexSteps(meshes, start, direction, stride, count, margin) {
  const point = start.clone(), box = new Box3(), cells = [];
  for (let i = 0; i < count; i++) {
    box.makeEmpty().expandByPoint(point);
    point.addScaledVector(direction, stride);
    box.expandByPoint(point).expandByScalar(margin);
    cells.push(meshes.filter(mesh => nearStep(mesh, box)));
  }
  return cells;
}
