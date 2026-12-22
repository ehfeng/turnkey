import { Box3, Vector3 } from 'three';

// The cutaway owns these bounds and its raycast meshes for the same lifetime.
// Index the authored positions, even while a floor is animating away from them.
// An overestimate here only costs a few extra exact wall tests.
export function createWallIndex(barriers) {
  const walls = barriers.filter(wall => !wall.interior && wall.occluders.length);
  // A short list is cheaper to scan. Never let an invalid box poison the
  // bounds of an entire branch containing other, usable walls.
  const bounded = ({ box }) => !box.isEmpty() && Number.isFinite(box.min.distanceToSquared(box.max));
  if (walls.length < 16 || !walls.every(bounded)) return () => walls;

  function build(items) {
    const box = new Box3();
    for (const wall of items) box.union(wall.box);
    if (items.length <= 4) return { box, items };
    const { x, y, z } = box.getSize(new Vector3());
    const axis = x >= y && x >= z ? 'x' : y >= z ? 'y' : 'z';
    const center = wall => wall.box.min[axis] + wall.box.max[axis];
    items.sort((a, b) => center(a) - center(b));
    const middle = items.length >> 1;
    return { box, left: build(items.slice(0, middle)), right: build(items.slice(middle)) };
  }

  const root = build(walls), hits = [], entry = new Vector3();
  function visit(node, ray, distanceSq) {
    if (!ray.intersectBox(node.box, entry)) return;
    // A ray starting inside returns the exit point, which may be past the room.
    if (entry.distanceToSquared(ray.origin) > distanceSq && !node.box.containsPoint(ray.origin)) return;
    if (node.items) {
      for (const wall of node.items) hits.push(wall);
    } else {
      visit(node.left, ray, distanceSq);
      visit(node.right, ray, distanceSq);
    }
  }
  return (ray, distanceSq) => {
    hits.length = 0;
    visit(root, ray, distanceSq);
    return hits;
  };
}
