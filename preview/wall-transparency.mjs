import * as THREE from 'three';
import { depthInView } from './camera-depth.mjs';
import { hasFloorOnBothSides, insideFootprint } from './wall-classification.mjs';
import { createWallIndex, sampleRoomPoints } from './wall-sightlines.mjs';
import { cutawaySpanMesh, cutawayWallFrame } from './wall-cutaway-spans.mjs';

const FADED_OPACITY = 0.025;
const RESPONSE_SECONDS = 0.09;
const VIEW_MARGIN = 0.08;
const PLANE_EPSILON = 1e-8;

function crossesWall({ outwardPlane, faces }, camera, sample) {
  // A ray can exit a recessed room on its way to a neighboring floor.
  // Only entry crossings occlude the view when the exterior is known.
  if (outwardPlane) return outwardPlane.distanceToPoint(camera) > PLANE_EPSILON &&
    outwardPlane.distanceToPoint(sample) < -PLANE_EPSILON;
  return faces.some(plane => plane.distanceToPoint(camera) * plane.distanceToPoint(sample) < 0);
}

/** Camera policy belongs here; builders supply only wall IDs, room bounds/floors and ceilings. */
export function createWallTransparency(model, {
  roomRegion, sampleObjects, wallFor, attachmentWallFor, wallClassificationFor, interiorWallFor,
  sampleSpace = () => true, willShow, shell, measuredFloorSamples = false,
  editMaterial = (object, edit) => { object.material = edit(object.material); },
} = {}) {
  model.updateWorldMatrix(true, true, true);
  const rooms = [], walls = [], barriers = [], meshWall = new Map(), materials = [], spanMeshes = [];
  const occluderSources = new Map();
  const occlusionMaterial = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
  const cameraPosition = new THREE.Vector3(), direction = new THREE.Vector3();
  const projected = new THREE.Vector3(), nearest = new THREE.Vector3();
  const frustum = new THREE.Frustum(), projection = new THREE.Matrix4();
  const raycaster = new THREE.Raycaster();
  const lastView = new THREE.Matrix4(), lastProjection = new THREE.Matrix4();
  const lastTarget = new THREE.Vector3(Infinity, Infinity, Infinity);
  const obstructing = new Set();
  let initialFades = shell?.fadedWallIds && new Set(shell.fadedWallIds);
  let lastPlan;
  let activeRoom;

  // IDs are scoped to their level, so repeated assets/rooms cannot fade another floor.
  const byOwner = new Map();
  function ownerOf(object) {
    for (let p = object; p; p = p.parent) if (p.userData.levelId || p.userData.unplaced) return p;
    return model;
  }
  function wallEntry(object, wallId) {
    const group = ownerOf(object);
    if (!byOwner.has(group)) byOwner.set(group, { group, walls: new Map(), visible: true });
    const owner = byOwner.get(group);
    const ceiling = !!object.userData.ceiling;
    const key = ceiling ? object : wallId;
    if (!owner.walls.has(key)) {
      const classification = ceiling ? undefined : wallClassificationFor?.(wallId);
      const mixed = classification?.spans.length > 1;
      const interior = classification ? classification.spans.every(span => span.interior)
        : interiorWallFor?.(wallId);
      const frame = classification && !interior ? cutawayWallFrame(classification, group) : undefined;
      const wall = { owner, wallId, ceiling, classification, mixed, frame, interior, meshes: [], occluders: [],
        faces: frame ? [frame.plane] : [], spans: [], box: new THREE.Box3() };
      owner.walls.set(key, wall);
      walls.push(wall);
    }
    return owner.walls.get(key);
  }

  // A retained wall can give its own face an authored ID. Canonical links on
  // the wall or its wrapper also bind its siblings and detached attachments.
  const structureIds = new Map(), declarations = new Map();
  model.traverse(object => {
    const { userData } = object;
    const parent = declarations.get(object.parent);
    const structure = wallFor?.(object);
    const mounted = attachmentWallFor?.(object);
    const id = structure ?? mounted ?? userData.wallId;
    const attachment = !!mounted || !!userData.itemId || userData.kind === 'opening' || parent?.attachment === true;
    const canonical = !!structure || !!mounted || !!wallClassificationFor?.(id);
    const declaration = { id, attachment, canonical };
    declarations.set(object, declaration);
    if (!attachment && id) {
      const owner = ownerOf(object);
      if (!structureIds.has(owner)) structureIds.set(owner, new Set());
      structureIds.get(owner).add(id);
    }
  });

  const bindings = new Map();
  model.traverse(object => {
    const declaration = declarations.get(object);
    const parent = bindings.get(object.parent);
    const { ceiling, interiorWall } = object.userData;
    const { attachment, canonical } = declaration;
    const structure = declaration.id && structureIds.get(ownerOf(object));
    let id = declaration.id;
    if (!ceiling && parent) {
      if (!id || parent.attachment || (parent.canonical && !canonical)) id = parent.wall.wallId;
    }
    let binding = parent;
    if (ceiling || id && (!attachment || parent || structure?.has(id))) {
      const wall = wallEntry(object, id);
      if (!wall.classification && interiorWall === true) wall.interior = true;
      binding = { wall, attachment, canonical: canonical || (parent?.canonical && id === parent.wall.wallId) };
    }
    if (binding) bindings.set(object, binding);
    const barrier = binding?.wall;
    if (barrier && object.material && object.geometry) {
      barrier.meshes.push(object);
      meshWall.set(object, barrier);
      if (!binding.attachment && barrier.interior !== true && object.isMesh) {
        // Use a double-sided proxy for exact structural hits. Detached
        // attachments share the fade but do not extend the occluding wall.
        const occluder = object.isInstancedMesh || object.isSkinnedMesh || object.morphTargetInfluences
          ? object.clone(false) : new THREE.Mesh(object.geometry);
        occluder.material = occlusionMaterial;
        occluder.matrixAutoUpdate = false;
        occluder.matrixWorld.copy(object.matrixWorld);
        occluder.layers.mask = object.layers.mask;
        barrier.occluders.push(occluder);
        occluderSources.set(occluder, object);
        if (object.isInstancedMesh || object.isSkinnedMesh) {
          barrier.box.union(new THREE.Box3().setFromObject(object));
        } else {
          if (!object.geometry.boundingBox) object.geometry.computeBoundingBox();
          barrier.box.union(object.geometry.boundingBox.clone().applyMatrix4(object.matrixWorld));
        }
      }
    }
    if (barrier && (ceiling || declaration.id && declaration.id === id && (!parent || id !== parent.wall.wallId)) &&
        !binding.attachment && !barrier.frame && barrier.interior !== true) {
      const localBox = new THREE.Box3(), transform = new THREE.Matrix4();
      const inverse = object.matrixWorld.clone().invert();
      object.traverse((child) => {
        if (!child.geometry) return;
        child.geometry.computeBoundingBox();
        localBox.union(child.geometry.boundingBox.clone().applyMatrix4(transform.multiplyMatrices(inverse, child.matrixWorld)));
      });
      if (!localBox.isEmpty()) {
        const size = localBox.getSize(new THREE.Vector3()), center = localBox.getCenter(new THREE.Vector3());
        const wallPlane = object.userData.wallPlane;
        const normal = barrier.ceiling ? new THREE.Vector3(0, 1, 0)
          : size.x > size.z ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(1, 0, 0);
        const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(
          wallPlane ? new THREE.Vector3(...wallPlane.normal).normalize() : normal,
          wallPlane ? new THREE.Vector3(...wallPlane.point) : center,
        ).applyMatrix4(object.matrixWorld);
        barrier.faces.push(plane);
        if (barrier.interior === undefined && !barrier.ceiling && Math.abs(plane.normal.y) < .1) {
          // Use the oriented structural bounds (not the wall's attached cabinets
          // or its world AABB) to locate the two sides of a legacy wall.
          const tangent = new THREE.Vector3(plane.normal.z, 0, -plane.normal.x).normalize();
          const origin = plane.projectPoint(center.applyMatrix4(object.matrixWorld), new THREE.Vector3());
          let lo = Infinity, hi = -Infinity, halfThickness = 0, minY = Infinity, maxY = -Infinity;
          for (const x of [localBox.min.x, localBox.max.x]) for (const y of [localBox.min.y, localBox.max.y]) for (const z of [localBox.min.z, localBox.max.z]) {
            const corner = new THREE.Vector3(x, y, z).applyMatrix4(object.matrixWorld);
            minY = Math.min(minY, corner.y); maxY = Math.max(maxY, corner.y);
            halfThickness = Math.max(halfThickness, Math.abs(plane.distanceToPoint(corner)));
            const along = tangent.dot(corner.sub(origin));
            lo = Math.min(lo, along); hi = Math.max(hi, along);
          }
          const point = t => [origin.x + tangent.x * t, origin.z + tangent.z * t];
          barrier.spans.push({ start: point(lo), end: point(hi), halfThickness, minY, maxY });
        }
      }
    }
    // A scoped editor may supply its measured footprint. Shared walls can
    // extend into adjoining rooms, which must not influence this cutaway.
    if ((sampleObjects && !sampleObjects.has(object)) || (roomRegion && object !== model) || !sampleSpace(object)) return;
    const region = roomRegion ?? object.userData.roomRegion;
    // Use measured floors in the shell and in views that need them at full detail.
    const measuredFloor = (shell || measuredFloorSamples) && object.isMesh && object.userData.kind === 'room';
    const walkable = object.isMesh && object.userData.walkable === true;
    if (!region && !object.userData.roomSurface && !measuredFloor && !walkable) return;
    const box = region
      ? new THREE.Box3(new THREE.Vector3(...region.min), new THREE.Vector3(...region.max)).applyMatrix4(object.matrixWorld)
      : new THREE.Box3().setFromObject(object);
    if (box.isEmpty()) return;
    const samples = sampleRoomPoints(object, box, region, raycaster);
    if (!region) for (const sample of samples) box.expandByPoint(sample);
    if (samples.length) rooms.push({ object, box, samples, region, inverse: region && object.matrixWorld.clone().invert(), center: box.getCenter(new THREE.Vector3()), visible: true });
  });
  for (const barrier of walls) {
    if (barrier.ceiling || barrier.classification) continue;
    // Structured models know all room footprints even in a scoped room view.
    // Older Three.js builders have no typed wall records; infer partitions
    // from their authored room regions / floor surfaces at the wall's height.
    barrier.interior ??= barrier.spans.some(span =>
      hasFloorOnBothSides(span.start, span.end, span.halfThickness, ([x, z]) => rooms.some(room => {
        const { box, region } = room;
        if (ownerOf(room.object) !== barrier.owner.group || box.min.y >= span.maxY || box.max.y <= span.minY ||
            x < box.min.x || x > box.max.x || z < box.min.z || z > box.max.z) return false;
        if (region) {
          const local = new THREE.Vector3(x, box.min.y, z).applyMatrix4(room.inverse);
          return local.x >= region.min[0] && local.x <= region.max[0] && local.z >= region.min[2] && local.z <= region.max[2] &&
            (!region.footprint || insideFootprint([local.x, local.z], region.footprint));
        }
        raycaster.set(new THREE.Vector3(x, box.min.y + 1, z), new THREE.Vector3(0, -1, 0));
        raycaster.far = 2;
        return raycaster.intersectObject(room.object, false).length > 0;
      })));
  }

  for (const wall of walls) {
    const spans = wall.classification?.spans ?? [{ start: 0, end: 1, interior: wall.interior }];
    // Leave the authored object as the opaque pass where possible. Its
    // raycast still covers the original geometry for point-aware picking.
    const ordered = wall.mixed ? [...spans].sort((a, b) => Number(b.interior) - Number(a.interior)) : spans;
    wall.barriers = ordered.map(span => {
      const barrier = { ...wall, span, interior: span.interior, factor: 1, outwardPlane: wall.frame?.outwardPlane(span) };
      if (wall.mixed) barrier.clippingPlanes = wall.frame.clippingPlanes(span);
      barriers.push(barrier);
      return barrier;
    });
    if (wall.mixed) {
      for (const [index, barrier] of wall.barriers.entries()) {
        if (index) barrier.meshes = wall.meshes.map(source => {
          const mesh = cutawaySpanMesh(source);
          spanMeshes.push(mesh);
          return mesh;
        });
      }
      for (const barrier of wall.barriers) prepareMaterials(barrier);
    }
  }

  const wallsAlongRay = createWallIndex(barriers);

  function visible(object) {
    for (let p = object; p; p = p.parent) if (!p.visible && !willShow?.(p)) return false;
    return true;
  }

  function score(room, camera, target) {
    if (!visible(room.object) || !frustum.intersectsBox(room.box)) return Infinity;
    projected.copy(room.center).project(camera);
    // Nearby rooms near the direction of interest win over a closet at the edge of the screen.
    const distance = room.box.distanceToPoint(cameraPosition);
    return distance * (1 + 0.2 * Math.min(2, Math.hypot(projected.x, projected.y)))
      + (target ? room.box.distanceToPoint(target) * 0.35 : 0);
  }

  function prepareMaterials(barrier) {
    if (barrier.materials) return;
    barrier.materials = [];
    const clones = new Map();
    const clone = (material) => {
      if (!clones.has(material)) {
        const copy = material.clone();
        if (barrier.clippingPlanes) copy.clippingPlanes = [...(copy.clippingPlanes ?? []), ...barrier.clippingPlanes];
        const state = { material: copy, opacity: material.opacity, transparent: material.transparent, depthWrite: material.depthWrite };
        clones.set(material, state); barrier.materials.push(state);
      }
      return clones.get(material).material;
    };
    for (const object of barrier.meshes) {
      editMaterial(object, original => {
        materials.push({ object, original });
        return Array.isArray(original) ? original.map(clone) : clone(original);
      });
    }
  }

  function applyFactor(barrier, factor) {
    if (factor === 1 && !barrier.materials) return;
    prepareMaterials(barrier);
    for (const state of barrier.materials) {
      const material = state.material;
      const transparent = factor < 1 || state.transparent;
      if (material.transparent !== transparent) { material.transparent = transparent; material.needsUpdate = true; }
      // Keep removals legible when the camera cuts through their wall.
      const visibleFactor = material.userData.demolitionHighlight ? Math.max(0.36, factor) : factor;
      material.opacity = state.opacity * visibleFactor;
      material.depthWrite = factor < 1 ? false : state.depthWrite;
    }
  }

  return {
    get activeRoom() { return activeRoom?.object; },
    fadedWallIds() {
      const ids = new Set();
      for (const barrier of barriers) {
        if (!barrier.ceiling && !barrier.mixed && barrier.factor <= FADED_OPACITY) ids.add(barrier.wallId);
      }
      return [...ids];
    },
    isCutAway(object, point) {
      const wall = meshWall.get(object);
      if (!wall) return false;
      const matching = point && wall.mixed
        ? wall.barriers.filter(barrier => wall.frame.contains(point, barrier.span)) : wall.barriers;
      return matching.length > 0 && matching.every(barrier => barrier.factor <= FADED_OPACITY);
    },
    reveal(amount) {
      for (const barrier of barriers) {
        if (barrier.factor < 1) applyFactor(barrier, THREE.MathUtils.lerp(barrier.factor, 1, amount));
      }
    },
    // Return true only while interpolation needs another frame; static views can stop rendering.
    update({ camera, target, delta = 0, plan = camera.isOrthographicCamera }) {
      camera.updateMatrixWorld();
      camera.getWorldPosition(cameraPosition);
      frustum.setFromProjectionMatrix(projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
        camera.coordinateSystem, camera.reversedDepth);
      let visibilityChanged = false;
      for (const [group, owner] of byOwner) {
        const shown = visible(group);
        owner.visibilityChanged = shown !== owner.visible;
        if (owner.visibilityChanged) visibilityChanged = true;
        owner.visible = shown;
      }
      for (const room of rooms) {
        const shown = visible(room.object);
        if (room.visible !== shown) visibilityChanged = true;
        room.visible = shown;
      }
      const moved = !lastView.equals(camera.matrixWorld) || !lastProjection.equals(camera.projectionMatrix)
        || (target && !lastTarget.equals(target)) || plan !== lastPlan || visibilityChanged;
      if (moved) {
        lastView.copy(camera.matrixWorld); lastProjection.copy(camera.projectionMatrix);
        if (target) lastTarget.copy(target);
        lastPlan = plan;
        obstructing.clear();
      }
      if (moved && !plan) {
        let best, bestScore = Infinity;
        for (const room of rooms) {
          const value = score(room, camera, target);
          if (value < bestScore) { best = room; bestScore = value; }
        }
        // Keep the current room across small movements around a shared corner.
        if (best && activeRoom && score(activeRoom, camera, target) <= bestScore * 1.12 + 0.15) best = activeRoom;
        activeRoom = best;
        // Reuse only known structural walls at the opening pose. The normal
        // view cache retains this result until the camera or visible floors change.
        let uncached;
        if (initialFades) {
          uncached = [];
          for (const barrier of barriers) {
            if (barrier.ceiling || barrier.mixed || !shell.wallIds.has(barrier.wallId)) uncached.push(barrier);
            else if (barrier.owner.visible && !barrier.interior && initialFades.has(barrier.wallId)) obstructing.add(barrier);
          }
        }
        // Clear sightlines into every room on screen. A single nearest room can leave the room
        // the user is actually inspecting behind an opaque wall, especially in a floor overview.
        for (const room of rooms) {
          if (!barriers.length || uncached?.length === 0) break;
          if (!room.visible || !frustum.intersectsBox(room.box)) continue;
          for (const sample of room.samples) {
            nearest.copy(sample).project(camera);
            // Keep a small margin so a wall clears before a cropped room moves fully into view.
            if (Math.abs(nearest.x) > 1 + VIEW_MARGIN || Math.abs(nearest.y) > 1 + VIEW_MARGIN || !depthInView(camera, nearest.z)) continue;
            direction.copy(sample).sub(cameraPosition);
            const distanceSq = direction.lengthSq();
            raycaster.far = Math.max(0, Math.sqrt(distanceSq) - 0.025);
            raycaster.set(cameraPosition, direction.normalize());
            for (const barrier of uncached ?? wallsAlongRay(raycaster.ray, distanceSq)) {
              if (barrier.interior || !barrier.owner.visible || obstructing.has(barrier) || !raycaster.ray.intersectsBox(barrier.box)) continue;
              // Cross the wall's plane as well as its geometry; furniture projecting into the interior is not a wall.
              if (!crossesWall(barrier, cameraPosition, sample)) continue;
              if (raycaster.intersectObjects(barrier.occluders, false).some(hit =>
                (!barrier.mixed || barrier.frame.contains(hit.point, barrier.span)) &&
                visible(occluderSources.get(hit.object)))) obstructing.add(barrier);
            }
          }
        }
      } else if (plan) activeRoom = undefined;
      initialFades = undefined;
      const blend = delta > 0 ? 1 - Math.exp(-Math.min(delta, 0.1) / RESPONSE_SECONDS) : 1;
      let needsFrame = false;
      for (const barrier of barriers) {
        const desired = (plan && barrier.ceiling) ? 0 : obstructing.has(barrier) ? FADED_OPACITY : 1;
        // Prepare arriving floors' wall opacity before their first visible frame.
        let factor = plan || barrier.owner.visibilityChanged ? desired : THREE.MathUtils.lerp(barrier.factor, desired, blend);
        if (Math.abs(factor - desired) < 0.002) factor = desired;
        if (factor !== barrier.factor) { barrier.factor = factor; applyFactor(barrier, factor); }
        if (factor !== desired) needsFrame = true;
      }
      return needsFrame;
    },
    dispose() {
      for (const { object, original } of materials) editMaterial(object, () => original);
      for (const barrier of barriers) for (const state of barrier.materials ?? []) state.material.dispose();
      for (const mesh of spanMeshes) mesh.removeFromParent();
      occlusionMaterial.dispose();
    },
  };
}
