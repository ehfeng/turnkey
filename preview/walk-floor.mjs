import { Box3, DoubleSide, Matrix3, Matrix4, Mesh, MeshBasicMaterial, Raycaster, Vector3 } from 'three';

export const WALK_EYE_HEIGHT = 1.6; // metres above the picked finish or tread
const SURFACE_EPSILON = 0.002;

function shown(material) {
  return material?.visible && material.colorWrite && (!material.transparent || material.opacity > 0);
}

function isFloor(object) {
  let slabName;
  for (let node = object; node; node = node.parent) {
    if (node.userData.walkable !== undefined) return node.userData.walkable;
    if (node.userData.roomSurface === true) return true;
    if (node.name.endsWith('-slab')) slabName = node.name;
    if (node.userData.levelId && slabName === node.userData.levelId + '-slab') return true;
  }
  return false;
}

// Test the actual standing column. A floor can be visible through a faded wall
// or under a table even though placing the camera there would intersect it.
function createClearanceTest() {
  const box = new Box3(), normals = new Matrix3(), normal = new Vector3();
  const probeMaterial = new MeshBasicMaterial({ side: DoubleSide }), probeMaterials = [];
  const probe = new Mesh(undefined, probeMaterial);
  const ray = new Raycaster(undefined, new Vector3(0, -1, 0)), crossings = [];
  function overlaps(point) {
    return point.x >= box.min.x && point.x <= box.max.x && point.z >= box.min.z && point.z <= box.max.z
      && box.max.y > point.y + SURFACE_EPSILON && box.min.y < point.y + WALK_EYE_HEIGHT;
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
      } else if (hit.point.y >= point.y + WALK_EYE_HEIGHT) {
        if (!above || hit.point.y < above.point.y) above = hit;
      } else return true;
    }
    return Boolean(above && below && normal.copy(above.face.normal).applyNormalMatrix(normals).y > 0
      && normal.copy(below.face.normal).applyNormalMatrix(normals).y < 0);
  }
  const world = new Matrix4();
  return function clearAt(point, meshes) {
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

/** Pick the visible upper face of an authored walking surface, in world metres. */
export function createFloorPicker(model) {
  const meshes = [], hits = [];
  const matrix = new Matrix4(), normalMatrix = new Matrix3(), normal = new Vector3();
  const clearAt = createClearanceTest();
  let hasFloors = false;
  model.traverse(object => { if (object.isMesh && isFloor(object)) hasFloors = true; });

  function collectMeshes(object) {
    if (!object.visible || object.userData.reviewLabel) return;
    if (object.isMesh && (Array.isArray(object.material) ? object.material.some(shown) : shown(object.material))) meshes.push(object);
    for (const child of object.children) collectMeshes(child);
  }

  function pick(raycaster) {
    if (!hasFloors || raycaster.ray.direction.y >= 0) return null;
    // The floor focus, cutaway and furniture editor can change visibility, transforms
    // and geometry while the same model is open. Use the current scene each time.
    model.updateWorldMatrix(true, true);
    meshes.length = hits.length = 0;
    collectMeshes(model);
    raycaster.intersectObjects(meshes, false, hits);
    for (const { object, face, point, instanceId } of hits) {
      const material = Array.isArray(object.material) ? object.material[face.materialIndex] : object.material;
      if (!material.visible || !material.colorWrite || (material.transparent && material.opacity <= 0.03)) continue;
      if (!isFloor(object)) return null;
      // A slab edge or underside does not lead to a standing position. An instance
      // may have a different orientation or scale from the mesh that contains it.
      if (instanceId !== undefined) {
        object.getMatrixAt(instanceId, matrix);
        matrix.premultiply(object.matrixWorld);
      } else matrix.copy(object.matrixWorld);
      normal.copy(face.normal).applyNormalMatrix(normalMatrix.getNormalMatrix(matrix));
      return normal.y > 0.8 && normal.dot(raycaster.ray.direction) < 0 && clearAt(point, meshes) ? point : null;
    }
    return null;
  }
  return { hasFloors, pick };
}
