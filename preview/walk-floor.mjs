import { isWalkSeat } from '../shared/walk-seat.mjs';
import { Box3, DoubleSide, Matrix3, Matrix4, Mesh, MeshBasicMaterial, Raycaster, Vector3 } from 'three';
import { indexSteps, nearStep } from './walk-bounds.mjs';

export const WALK_EYE_HEIGHT = 1.6; // metres above the picked finish or tread
const SEATED_EYE_HEIGHT = 0.75; // metres above the cushion or mattress
const SURFACE_EPSILON = 0.002;
const FLOOR_FINISH_TOLERANCE = 0.05; // metres from the level's finished floor datum
const MAX_TREAD_CHANGE = 0.25;

function shown(material) {
  return material?.visible && material.colorWrite && (!material.transparent || material.opacity > 0);
}

function hitMaterial({ object, face }) {
  return Array.isArray(object.material) ? object.material[face.materialIndex] : object.material;
}

function pickable(hit) {
  const material = hitMaterial(hit);
  return shown(material) && (!material.transparent || material.opacity > 0.03);
}

function seatRoot(object) {
  let seat;
  for (let node = object; node; node = node.parent) {
    const { kind, itemId, turnkeyPlacement, roomId, levelId, sourceFootprint, walkSeat } = node.userData;
    if (roomId && sourceFootprint === true && walkSeat === true) return node;
    if (roomId || levelId || node.userData.roomSurface || node.name.startsWith('mesh:source-room:')) break;
    if (isWalkSeat(node)) seat = node;
    if (itemId || turnkeyPlacement || kind) break;
  }
  return seat;
}

function floorSupport(object) {
  let slabName, datum;
  let shell = true;
  for (let node = object; node; node = node.parent) {
    const {walkable, roomSurface, levelId, walkFloorY, roomId, itemId, turnkeyPlacement, wallId, kind, roof, ceiling} = node.userData;
    if (walkable !== undefined) return Boolean(walkable);
    if (roomSurface === true) return true;
    if (node.name.endsWith('-slab')) slabName = node.name;
    if (levelId && slabName === levelId + '-slab') return true;
    if (roomId || itemId || turnkeyPlacement || wallId || roof || ceiling || kind === 'furniture' || kind === 'opening' || kind === 'wall') shell = false;
    if (Number.isFinite(walkFloorY)) datum ??= node;
  }
  return shell ? datum : undefined;
}

// Test the actual body column. A floor can be visible through a faded wall
// or under a table even though placing the camera there would intersect it.
function createClearanceTest() {
  let eyeY;
  const box = new Box3(), normals = new Matrix3(), normal = new Vector3();
  const probeMaterial = new MeshBasicMaterial({ side: DoubleSide }), probeMaterials = [];
  const probe = new Mesh(undefined, probeMaterial);
  const ray = new Raycaster(undefined, new Vector3(0, -1, 0)), crossings = [];
  function overlaps(point) {
    return point.x >= box.min.x && point.x <= box.max.x && point.z >= box.min.z && point.z <= box.max.z
      && box.max.y > point.y + SURFACE_EPSILON && box.min.y < eyeY;
  }
  function blocks(point, { geometry, material }, world) {
    box.copy(geometry.boundingBox).applyMatrix4(world);
    if (!overlaps(point)) return false;
    // Cast from outside the geometry so both faces are found even when the entire
    // foot-to-eye segment is inside a wall. An open plane above the head is clear.
    ray.ray.origin.set(point.x, box.max.y + 1, point.z);
    probe.geometry = geometry;
    if (Array.isArray(material)) {
      while (probeMaterials.length < material.length) probeMaterials.push(probeMaterial);
      probe.material = probeMaterials;
    } else probe.material = probeMaterial;
    probe.matrixWorld.copy(world);
    crossings.length = 0;
    probe.raycast(ray, crossings);
    normals.getNormalMatrix(world);
    let above, below;
    for (const hit of crossings) {
      if (Array.isArray(material) && !shown(material[hit.face.materialIndex])) continue;
      if (hit.point.y <= point.y + SURFACE_EPSILON) {
        if (!below || hit.point.y > below.point.y) below = hit;
      } else if (hit.point.y >= eyeY) {
        if (!above || hit.point.y < above.point.y) above = hit;
      } else return true;
    }
    return Boolean(above && below && normal.copy(above.face.normal).applyNormalMatrix(normals).y > 0
      && normal.copy(below.face.normal).applyNormalMatrix(normals).y < 0);
  }
  const world = new Matrix4();
  return function clearAt(point, meshes, eyeHeight) {
    eyeY = point.y + eyeHeight;
    for (const mesh of meshes) {
      const geometry = mesh.geometry;
      if (!geometry.boundingBox) geometry.computeBoundingBox();
      if (!mesh.isInstancedMesh) {
        if (blocks(point, mesh, mesh.matrixWorld)) return false;
        continue;
      }
      if (!mesh.boundingBox) mesh.computeBoundingBox();
      box.copy(mesh.boundingBox).applyMatrix4(mesh.matrixWorld);
      if (!overlaps(point)) continue;
      for (let i = 0; i < mesh.count; i++) {
        mesh.getMatrixAt(i, world);
        if (blocks(point, mesh, world.premultiply(mesh.matrixWorld))) return false;
      }
    }
    return true;
  };
}

/** Pick a visible destination in world metres. Entry and plan picks stay floor-only. */
export function createFloorPicker(model) {
  const meshes = [], hits = [];
  const matrix = new Matrix4(), normalMatrix = new Matrix3(), normal = new Vector3(), floorOrigin = new Vector3();
  const treadReach = MAX_TREAD_CHANGE + SURFACE_EPSILON;
  const treadRay = new Raycaster(undefined, new Vector3(0, -1, 0), 0, 2 * treadReach);
  const pathRay = new Raycaster(), stepBounds = new Box3();
  const clearAt = createClearanceTest();
  let hasFloors = false;
  model.traverse(object => { if (object.isMesh && !object.userData.cutawayPass && floorSupport(object)) hasFloors = true; });

  function collectMeshes(object, result, step) {
    if (!object.visible || object.userData.reviewLabel || object.userData.cutawayPass) return;
    if (object.isMesh && (!step || nearStep(object, step)) &&
        (Array.isArray(object.material) ? object.material.some(shown) : shown(object.material))) result.push(object);
    for (const child of object.children) collectMeshes(child, result, step);
  }

  function topNormal({ object, instanceId, face }) {
    if (instanceId !== undefined) {
      object.getMatrixAt(instanceId, matrix);
      matrix.premultiply(object.matrixWorld);
    } else matrix.copy(object.matrixWorld);
    return normal.copy(face.normal).applyNormalMatrix(normalMatrix.getNormalMatrix(matrix));
  }

  function sitOn(root, hit) {
    // A click on the front, arm or back should land on a cushion. Probe down
    // toward the centre of the same piece, keeping the clicked spot when clear.
    const bounds = new Box3().setFromObject(root);
    const center = bounds.getCenter(new Vector3());
    const down = new Raycaster(undefined, new Vector3(0, -1, 0));
    const parts = [];
    collectMeshes(root, parts);
    let envelope;
    for (const fraction of [0, 0.35, 0.7, 1]) {
      down.ray.origin.lerpVectors(hit.point, center, fraction);
      down.ray.origin.y = bounds.max.y + 0.01;
      const surface = down.intersectObjects(parts, false).find(pickable);
      if (!surface || topNormal(surface).y < 0.7) continue;
      const { point } = surface;
      const height = point.y - bounds.min.y;
      if (height > 0.75) {
        // A box proxy includes the backrest. Estimate a 45 cm cushion if
        // there is no lower surface and the camera will clear the box.
        if (parts.length === 1 && height < 1.1) envelope ??= { point, eyeHeight: 0.45 + SEATED_EYE_HEIGHT - height };
        continue;
      }
      return clearAt(point, meshes, SEATED_EYE_HEIGHT) ? { point, eyeHeight: SEATED_EYE_HEIGHT } : null;
    }
    return envelope && clearAt(envelope.point, meshes, envelope.eyeHeight) ? envelope : null;
  }

  function liveMeshes(start, end) {
    // The floor focus, cutaway and furniture editor can change visibility, transforms
    // and geometry while the same model is open. Use the current scene each time.
    model.updateWorldMatrix(true, true);
    if (start) stepBounds.makeEmpty().expandByPoint(start).expandByPoint(end).expandByScalar(SURFACE_EPSILON);
    meshes.length = 0;
    collectMeshes(model, meshes, start ? stepBounds : undefined);
    return meshes;
  }

  function pickDestination(raycaster, { allowSeats = false, isCutAway } = {}) {
    if (!hasFloors || raycaster.ray.direction.y >= 0) return null;
    return destination(raycaster, liveMeshes(), allowSeats, isCutAway);
  }

  function destination(raycaster, candidates, allowSeats = false, isCutAway) {
    hits.length = 0;
    raycaster.intersectObjects(candidates, false, hits);
    const hit = hits.find(entry => pickable(entry) && !isCutAway?.(entry.object, entry.point));
    if (!hit) return null;
    const { object, point } = hit;
    if (allowSeats) {
      const seat = seatRoot(object);
      if (seat) return sitOn(seat, hit);
    }
    const support = floorSupport(object);
    if (!support) return null;
    // A slab edge or underside does not lead to a standing position.
    const up = topNormal(hit);
    if (up.y <= 0.8 || up.dot(raycaster.ray.direction) >= 0) return null;
    if (support !== true) {
      // Hosted geometry can omit builder names. Use the actual shell hit near
      // finished-floor height so a hole or an occluding object stays unpickable.
      floorOrigin.set(0, support.userData.walkFloorY, 0).applyMatrix4(support.matrixWorld);
      if (Math.abs(point.y - floorOrigin.y) > FLOOR_FINISH_TOLERANCE) return null;
    }
    return clearAt(point, candidates, WALK_EYE_HEIGHT) ? { point, eyeHeight: WALK_EYE_HEIGHT } : null;
  }

  function pathBlocked(candidates) {
    hits.length = 0;
    pathRay.intersectObjects(candidates, false, hits);
    return hits.some(hit => shown(hitMaterial(hit)));
  }

  // All substeps run synchronously. Keep the index local to the caller's
  // movement loop so no subsequent input can reuse an old scene snapshot.
  function prepareWalk(start, direction, stride, count) {
    const end = start.clone().addScaledVector(direction, stride * count);
    const cells = indexSteps(liveMeshes(start, end), start, direction, stride, count, SURFACE_EPSILON);
    let i = 0;
    return (from, proposed) => walkPosition(from, proposed, cells[i++]);
  }

  function walkPosition(from, proposed, candidates) {
    if (!hasFloors) return null;
    candidates ??= liveMeshes(from, proposed);
    const feetY = from.y - WALK_EYE_HEIGHT;
    treadRay.ray.origin.set(proposed.x, feetY + treadReach, proposed.z);
    const point = destination(treadRay, candidates)?.point;
    if (!point) return null;

    // A thin partition can fit between two clear standing points. Check the
    // short path from both sides so a single-sided mesh blocks either direction.
    const pathY = Math.max(feetY, point.y) + WALK_EYE_HEIGHT / 2;
    const { origin, direction } = pathRay.ray;
    origin.set(from.x, pathY, from.z);
    direction.set(point.x - from.x, 0, point.z - from.z);
    pathRay.far = direction.length();
    if (pathRay.far) {
      direction.divideScalar(pathRay.far);
      if (pathBlocked(candidates)) return null;
      origin.set(point.x, pathY, point.z);
      direction.negate();
      if (pathBlocked(candidates)) return null;
    }

    point.y += WALK_EYE_HEIGHT;
    return point;
  }

  return { hasFloors, pickDestination, pick: ray => pickDestination(ray)?.point ?? null, walkPosition, prepareWalk };
}
