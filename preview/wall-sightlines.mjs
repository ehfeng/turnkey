import { Box3, Raycaster, Triangle, Vector3 } from 'three';
import { insideFootprint } from './wall-classification.mjs';

const SAMPLE_POSITIONS = [0.05, 0.25, 0.5, 0.75, 0.95];
const DOWN = new Vector3(0, -1, 0);

function samplePerimeter(footprint, add) {
  const area = footprint.reduce((sum, [x, z], i) => {
    const [nextX, nextZ] = footprint[(i + 1) % footprint.length];
    return sum + x * nextZ - nextX * z;
  }, 0);
  const winding = Math.sign(area);
  for (let i = 0; i < footprint.length; i++) {
    const [x, z] = footprint[i], [endX, endZ] = footprint[(i + 1) % footprint.length];
    const dx = endX - x, dz = endZ - z, length = Math.hypot(dx, dz);
    if (!length) continue;
    const count = Math.min(8, Math.ceil(length / 1.5));
    for (let j = 0; j < count; j++) {
      const t = (j + 0.5) / count, alongX = x + dx * t, alongZ = z + dz * t;
      const nx = -winding * dz / length, nz = winding * dx / length;
      if (!add(alongX + nx * .09, alongZ + nz * .09)) add(alongX + nx * .02, alongZ + nz * .02);
    }
  }
}

function sampleSurfaceTriangles(object, add) {
  const { geometry, matrixWorld } = object;
  const vertices = geometry?.getAttribute('position');
  if (!vertices || object.isInstancedMesh) return;
  const indices = geometry.index;
  const count = Math.floor((indices?.count ?? vertices.count) / 3);
  const stride = Math.ceil(count / 128);
  const triangle = new Triangle(), center = new Vector3(), normal = new Vector3();
  const read = (out, i) => out.fromBufferAttribute(vertices, indices ? indices.getX(i) : i).applyMatrix4(matrixWorld);
  for (let i = 0; i < count; i += stride) {
    read(triangle.a, i * 3);
    read(triangle.b, i * 3 + 1);
    read(triangle.c, i * 3 + 2);
    if (triangle.getNormal(normal).y <= .5) continue;
    triangle.getMidpoint(center);
    add(center.x, center.z, center.y);
    for (const vertex of [triangle.a, triangle.b, triangle.c]) {
      vertex.lerp(center, .08);
      add(vertex.x, vertex.z, vertex.y);
    }
  }
}

/** Interior targets in world coordinates, including narrow reaches of a floor and raised treads. */
export function sampleRoomPoints(object, box, region, raycaster = new Raycaster()) {
  const min = region?.min ?? box.min.toArray(), max = region?.max ?? box.max.toArray();
  const heights = [.15, region ? Math.min(1.1, (max[1] - min[1]) * .7) : .7];
  const samples = [], seen = new Set(), origin = new Vector3();
  function add(x, z, surfaceY) {
    const key = Math.round(x / .2) + ':' + Math.round(z / .2);
    if (seen.has(key)) return true;
    let floorY = surfaceY ?? min[1];
    if (region?.footprint && !insideFootprint([x, z], region.footprint)) return false;
    if (!region && surfaceY === undefined) {
      raycaster.set(origin.set(x, box.max.y + .02, z), DOWN);
      raycaster.far = box.max.y - box.min.y + .04;
      const floor = raycaster.intersectObject(object, false)[0];
      if (!floor) return false;
      floorY = floor.point.y;
    }
    seen.add(key);
    for (const height of heights) {
      const sample = new Vector3(x, floorY + height, z);
      samples.push(region ? sample.applyMatrix4(object.matrixWorld) : sample);
    }
    return true;
  }
  for (const u of SAMPLE_POSITIONS) for (const v of SAMPLE_POSITIONS) {
    add(min[0] + (max[0] - min[0]) * u, min[2] + (max[2] - min[2]) * v);
  }
  if (region?.footprint) samplePerimeter(region.footprint, add);
  if (!region && object.isMesh) sampleSurfaceTriangles(object, (x, z, y) => {
    if (samples.length < 128) add(x, z, y);
  });
  return samples;
}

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
