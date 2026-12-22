import { BackSide, Box3, DoubleSide, Matrix4, Ray, Triangle, Vector3 } from 'three';

// Coordinates in metres. Absorb float32 and placement roundoff, not actual gaps.
// This is an advisory check of static architectural surfaces. Bound work even
// for imported models containing millions of triangles or repeated instances.
const EPS = 1e-5, CLEARANCE = 0.2;
const MAX_TRIANGLES = 500_000, MAX_FACES = 60_000, MAX_PAIRS = 2_000_000, MAX_OVERLAPS = 30_000;
const MAX_VISIBILITY_CHECKS = 8_000_000;

function opaque(material) {
  return material?.visible && material.depthTest && material.depthWrite && material.colorWrite &&
    !material.transparent && material.opacity === 1 && !material.wireframe &&
    !material.transmission && !material.alphaTest && !material.alphaHash;
}

// Deprioritize plain matching paint, but still report duplicates if there is
// room. Textured or vertex-colored finishes can differ even at the same tint.
function paintKey(mesh, material) {
  if (mesh.instanceColor || material.vertexColors || material.userData?.surfaceMapped ||
      !['MeshBasicMaterial', 'MeshStandardMaterial', 'MeshLambertMaterial', 'MeshPhongMaterial'].includes(material.type) ||
      Object.values(material).some(value => value?.isTexture)) return null;
  return [material.type, material.color.getHex(), material.emissive?.getHex(), material.emissiveIntensity,
    material.metalness, material.roughness, material.specular?.getHex(), material.shininess, material.flatShading,
    mesh.receiveShadow].join('/');
}

function label(mesh, index) {
  for (let node = mesh; node; node = node.parent) {
    const name = node.name || node.userData.featureId || node.userData.entityId || node.userData.wallId || node.userData.roomId;
    if (typeof name === 'string' && name.trim()) return name.trim().slice(0, 120);
  }
  return 'Mesh ' + index;
}

function surfaces(root, minAreaM2) {
  root.updateWorldMatrix(true, true, true);
  const meshes = [], faces = [];
  root.traverseVisible(mesh => {
    if (!mesh.isMesh || !mesh.layers.isEnabled(0) || mesh.isSkinnedMesh || mesh.isBatchedMesh || mesh.morphTargetInfluences?.some(v => v !== 0)) return;
    const {index, attributes, drawRange} = mesh.geometry;
    if (!attributes.position) return;
    const count = Math.min(index?.count ?? attributes.position.count, drawRange.count);
    if (count >= 3) meshes.push({mesh, count});
  });
  // Check simple shell meshes before highly tessellated decorative assets.
  meshes.sort((a, b) => a.count - b.count);
  let remaining = MAX_TRIANGLES, id = 0;
  const matrix = new Matrix4(), a = new Vector3(), b = new Vector3(), c = new Vector3();
  const normal = new Vector3(), edge = new Vector3();
  for (const {mesh, count} of meshes) {
    const {index, attributes: {position}, drawRange, groups} = mesh.geometry;
    const ranges = Array.isArray(mesh.material) ? groups : [{start: 0, count: Infinity}];
    const instances = mesh.isInstancedMesh ? Math.min(mesh.count, mesh.instanceMatrix.count) : 1;
    const read = (v, i) => v.fromBufferAttribute(position, index ? index.getX(i) : i).applyMatrix4(matrix);
    for (let i = 0; i < instances; i++) {
      if ((remaining -= count / 3) < 0) return faces;
      if (mesh.isInstancedMesh) {
        mesh.getMatrixAt(i, matrix);
        matrix.premultiply(mesh.matrixWorld);
      } else matrix.copy(mesh.matrixWorld);
      const mirrored = matrix.determinant() < 0;
      const owner = {id: ++id, name: label(mesh, id) + (mesh.isInstancedMesh ? ' [' + i + ']' : '')};
      for (const group of ranges) {
        const material = Array.isArray(mesh.material) ? mesh.material[group.materialIndex] : mesh.material;
        if (!opaque(material)) continue;
        const paint = paintKey(mesh, material);
        const end = Math.min(group.start + group.count, drawRange.start + drawRange.count, index?.count ?? position.count);
        for (let j = Math.max(0, group.start, drawRange.start); j + 2 < end; j += 3) {
          read(a, j); read(b, j + 1); read(c, j + 2);
          normal.subVectors(b, a).cross(edge.subVectors(c, a));
          const size = normal.length();
          // Filter small decorative triangles while allowing tessellated finishes.
          if (!(size > Math.min(0.0002, minAreaM2 / 50)) || !Number.isFinite(size)) continue;
          normal.divideScalar(size);
          if (mirrored !== (material.side === BackSide)) normal.negate();
          if (!owner.first) owner.first = normal.clone();
          else if (Math.abs(owner.first.dot(normal)) < 1 - 1e-9) owner.solid = true;
          owner.size = Math.max(owner.size || 0, size);
          const points = [a.clone(), b.clone(), c.clone()];
          faces.push({points, owner, material, paint, normal: normal.clone(), bounds: new Box3().setFromPoints(points).expandByScalar(EPS),
            distance: normal.dot(a)});
          if (faces.length >= MAX_FACES) return faces;
        }
      }
    }
  }
  return faces;
}

// Clip one triangle by the other's three inward half-planes in world space.
// The result is convex, so the mean of its vertices lies inside the overlap.
function intersection(a, b) {
  let polygon = a.points;
  const normal = Triangle.getNormal(...b.points, new Vector3()), inward = new Vector3();
  for (let i = 0; i < 3; i++) {
    const start = b.points[i];
    inward.subVectors(b.points[(i + 1) % 3], start).cross(normal).negate();
    const edge = inward.dot(start), clipped = [];
    let prev = polygon.at(-1), d = inward.dot(prev) - edge;
    for (const point of polygon) {
      const next = inward.dot(point) - edge;
      if ((next < 0) !== (d < 0)) clipped.push(prev.clone().lerp(point, d / (d - next)));
      if (next >= 0) clipped.push(point);
      prev = point; d = next;
    }
    if (clipped.length < 3) return;
    polygon = clipped;
  }
  const center = new Vector3();
  for (const point of polygon) center.add(point);
  center.divideScalar(polygon.length);
  let area = 0;
  for (let i = 2; i < polygon.length; i++) area += new Triangle(polygon[0], polygon[i - 1], polygon[i]).getArea();
  if (area > 1e-9) return {center, area, polygon};
}

function overlap(a, b) {
  const ma = a.material, mb = b.material;
  if ((ma.polygonOffset ? ma.polygonOffsetUnits : 0) !== (mb.polygonOffset ? mb.polygonOffsetUnits : 0) ||
      (ma.polygonOffset ? ma.polygonOffsetFactor : 0) !== (mb.polygonOffset ? mb.polygonOffsetFactor : 0)) return;
  const dot = a.normal.dot(b.normal);
  if (Math.abs(dot) < 1 - 1e-9) return;
  // Opposing solid faces usually indicate a construction joint. A flat
  // double-sided finish can also be drawn from the back of its winding.
  if (dot < 0) {
    if ((a.owner.solid || ma.side !== DoubleSide) && (b.owner.solid || mb.side !== DoubleSide)) return;
    if ((a.owner.solid && ma.side === DoubleSide) || (b.owner.solid && mb.side === DoubleSide)) return;
  }
  if (b.points.some(v => Math.abs(a.normal.dot(v) - a.distance) > EPS) ||
      a.points.some(v => Math.abs(b.normal.dot(v) - b.distance) > EPS)) return;
  return intersection(a, b);
}

// Bound small runs of nearby triangles so we can reject them together.
function appendFace(groups, face) {
  let tail = groups.at(-1);
  if (!tail || tail.faces.length === 16) {
    tail = {bounds: new Box3(), faces: []};
    groups.push(tail);
  }
  tail.bounds.union(face.bounds);
  tail.faces.push(face);
}

function addOverlap(pairs, clip, a, b) {
  // Different sides of one solid may have different finishes and visibility.
  // Keep their samples and areas separate, then report one plane per owner pair.
  const id = Math.min(a.owner.id, b.owner.id) + '/' + Math.max(a.owner.id, b.owner.id);
  const matching = a.paint !== null && a.paint === b.paint;
  const plane = [a.normal.x, a.normal.y, a.normal.z, a.distance].map(n => Math.round(n * 1e4)).join('/');
  const key = id + '/' + plane + '/' + matching;
  let pair = pairs.get(key);
  if (!pair) {
    pair = {id, matching, area: 0, samples: []};
    pairs.set(key, pair);
  }
  pair.area += clip.area;
  const {samples} = pair;
  if (samples.length < 4 || clip.area > samples.at(-1).area) {
    samples.push({...clip, a, b});
    samples.sort((u, v) => v.area - u.area);
    if (samples.length > 4) samples.pop();
  }
}

function collect(faces) {
  // Nearby plane distances are a broad phase only. Include adjacent buckets
  // so transformed copies on opposite sides of a rounding boundary still meet.
  // Group by draw owner to avoid comparing a tessellated panel with itself.
  const buckets = new Map(), pairs = new Map();
  let tests = 0, overlaps = 0;
  faces.sort((a, b) => b.owner.size - a.owner.size);
  const keyOf = face => Math.round(Math.abs(face.distance) * 100);
  // Process all faces from one draw before including them as candidates.
  let pending = 0;
  for (const a of faces) {
    while (faces[pending].owner !== a.owner) {
      const face = faces[pending++], key = keyOf(face);
      if (!buckets.has(key)) buckets.set(key, []);
      appendFace(buckets.get(key), face);
    }
    const key = keyOf(a);
    for (const k of [key - 1, key, key + 1]) {
      const bucket = buckets.get(k);
      if (!bucket) continue;
      for (const group of bucket) {
        if (++tests > MAX_PAIRS) return pairs;
        if (!a.bounds.intersectsBox(group.bounds)) continue;
        for (const b of group.faces) {
          if (++tests > MAX_PAIRS) return pairs;
          if (!a.bounds.intersectsBox(b.bounds)) continue;
          const clip = overlap(a, b);
          if (!clip) continue;
          if (++overlaps > MAX_OVERLAPS) return pairs;
          addOverlap(pairs, clip, a, b);
        }
      }
    }
  }
  return pairs;
}

function exposed(center, {a, b}, faces) {
  // A hidden join behind a finish is harmless. Check for clear space just
  // outside the common face, respecting which side can be seen on each draw.
  const direction = a.material.side === DoubleSide && !a.owner.solid ? b.normal : a.normal;
  const ray = new Ray(center.clone(), direction.clone()), hit = new Vector3();
  function clear() {
    ray.origin.copy(center).addScaledVector(ray.direction, -2 * EPS);
    for (const face of faces) {
      if (face === a || face === b || !ray.intersectsBox(face.bounds)) continue;
      if (ray.intersectTriangle(...face.points, false, hit)) {
        const distance = hit.distanceTo(center);
        if (distance > EPS && distance <= CLEARANCE) return false;
        // An opposing solid starting at that same point blocks the view,
        // e.g. the top of a wall under the edge of a ceiling panel.
        if (distance <= EPS && face.owner.solid && face.normal.dot(ray.direction) < -0.99999) return false;
      }
    }
    return true;
  }
  if (clear()) return true;
  if (a.owner.solid || b.owner.solid || a.material.side !== DoubleSide || b.material.side !== DoubleSide) return false;
  ray.direction.negate();
  return clear();
}

function exposedPoint(samples, faces) {
  for (const sample of samples) if (exposed(sample.center, sample, faces)) return sample.center;
  // Structural cover can obscure the middle but leave a long strip at the edge.
  for (const sample of samples) {
    const {polygon, center} = sample;
    for (let i = 0; i < polygon.length; i++) {
      const probe = polygon[i].clone().lerp(polygon[(i + 1) % polygon.length], 0.5).lerp(center, 0.05);
      if (exposed(probe, sample, faces)) return probe;
    }
  }
}

/** Inspect an assembled scene in metres. Returns warnings, never changes the authored geometry or materials. */
export function findSurfaceOverlaps(root, {maxWarnings = 20, minAreaM2 = 0.01} = {}) {
  if (maxWarnings <= 0) return [];
  const faces = surfaces(root, minAreaM2);
  const index = [];
  for (const face of faces) appendFace(index, face);
  const pairs = [...collect(faces).values()].filter(pair => pair.area >= minAreaM2);
  pairs.sort((a, b) => a.matching - b.matching || b.area - a.area);
  const warnings = [], reported = new Set();
  let remaining = MAX_VISIBILITY_CHECKS;
  for (const pair of pairs) {
    if (warnings.length >= Math.min(100, maxWarnings) || remaining <= 0) break;
    if (reported.has(pair.id)) continue;
    const {a, b} = pair.samples[0];
    const region = new Box3();
    for (const {polygon} of pair.samples) for (const point of polygon) region.expandByPoint(point);
    region.expandByScalar(CLEARANCE);
    const nearby = [];
    remaining -= index.length;
    for (const group of index) {
      if (!group.bounds.intersectsBox(region)) continue;
      remaining -= group.faces.length;
      for (const face of group.faces) if (face.bounds.intersectsBox(region)) nearby.push(face);
    }
    const center = exposedPoint(pair.samples, nearby);
    if (!center) continue;
    reported.add(pair.id);
    const owners = [b.owner, a.owner].sort((u, v) => u.id - v.id).map(o => o.name + (a.owner.name === b.owner.name ? ' #' + o.id : ''));
    const pointM = center.toArray().map(x => Number(x.toFixed(4)));
    const areaM2 = Number(pair.area.toPrecision(4));
    const message = '“' + owners.join('” and “') + '” overlap on the same plane (' + areaM2 + ' m² near [' +
      pointM.join(', ') + '] m). They may flicker when the camera moves.';
    warnings.push({kind: 'coplanar_overlap', owners, pointM, areaM2, message});
  }
  return warnings;
}
