import { createHash } from 'node:crypto';
import { ObjectLoader, Vector3 } from 'three';

// Migration can retain the exact accepted shape of a legacy fixture whose
// support has not been established. A later edit must establish that support
// before moving or reshaping it. Material edits do not affect the measurement.
function measurements(document, pending) {
  const object = structuredClone(document.object);
  function strip(node) {
    for (const field of ['material','background','environment','animations']) delete node[field];
    node.children?.forEach(strip);
  }
  strip(object);
  const root = new ObjectLoader().parse({object,geometries:document.geometries,shapes:document.shapes});
  root.updateMatrixWorld(true);
  const result = new Map();
  root.traverse(node => {
    const id = node.userData.itemId;
    if (!pending.has(id)) return;
    if (result.has(id)) throw Error('Ambiguous retained placement ' + id);
    const signature = createHash('sha256');
    let meshes=0;
    for (let parent = node; parent; parent = parent.parent) signature.update(parent.visible ? '1' : '0');
    node.traverse(child => {
      if (!child.isMesh) return;
      meshes++;
      if (child.isInstancedMesh || child.isSkinnedMesh || child.morphTargetInfluences?.some(Boolean)) {
        throw Error('Supply static measured geometry for retained placement ' + id);
      }
      const positions = child.geometry.getAttribute('position');
      if (!positions) throw Error('Missing vertices for retained placement ' + id);
      const indices = child.geometry.getIndex();
      const count = indices?.count ?? positions.count;
      const point = new Vector3();
      const bytes = Buffer.alloc(24);
      signature.update(JSON.stringify([child.visible,count]));
      for (let i=0; i<count; i++) {
        point.fromBufferAttribute(positions, indices ? indices.getX(i) : i).applyMatrix4(child.matrixWorld);
        for (const [axis,value] of point.toArray().entries()) {
          if (!Number.isFinite(value)) throw Error('Invalid vertex for retained placement ' + id);
          bytes.writeDoubleLE(Math.round(value * 1e6) || 0, axis*8);
        }
        signature.update(bytes);
      }
    });
    if(meshes && node.userData.turnkeyRemovedPlacement===id) throw Error('Remove all geometry before marking retained placement '+id+' as removed.');
    result.set(id,{signature:signature.digest('hex'),tag:node.userData.turnkeyPlacement,
      removed:!meshes && node.userData.turnkeyRemovedPlacement===id});
  });
  return result;
}

export function validatePendingPlacements(retained, document) {
  const pending = new Map(retained.pendingPlacements.map(row => [row.itemId,row]));
  const prior = measurements(retained.document,pending);
  const next = measurements(document,pending);
  for (const [id,row] of pending) {
    const before = prior.get(id), after = next.get(id);
    if (!before || !after) throw Error('Keep the mapped identity of retained placement ' + id + ' when editing its captured part.');
    if (after.removed) continue;
    if (before.signature === after.signature && !retained.poseChanged) continue;
    if (after.tag?.id !== id || (row.roomId && after.tag.roomId && row.roomId !== after.tag.roomId)) {
      throw Error('Declare measured floor or wall support with turnkeyPlacement for ' + id + ' before changing its captured shape or position.');
    }
    // measuredProceduralPlacements checks the declared support against the
    // actual result, including collisions with the other declared fixtures.
  }
}
