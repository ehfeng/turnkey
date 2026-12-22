import { createHash } from 'node:crypto';
import { ObjectLoader, Vector3 } from 'three';

// Migration can retain the exact accepted shape of a legacy fixture whose
// support has not been established. A later edit must establish that support
// before moving or reshaping it. Material edits do not affect the measurement.
function measurements(document, pending, batch) {
  const view = new DataView(batch.buffer);
  const point = new Vector3();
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
      const packed = positions.itemSize===3 && !positions.normalized && !positions.isInterleavedBufferAttribute &&
        positions.array instanceof Float32Array ? positions.array : null;
      signature.update(JSON.stringify([child.visible,count]));
      // Keep index order, including repeated vertices, and the original
      // little-endian doubles. Flush the tail before the next mesh header.
      let offset=0;
      for (let i=0; i<count; i++) {
        const index = indices ? indices.getX(i) : i;
        if (packed) point.fromArray(packed,index*3);
        else point.fromBufferAttribute(positions,index);
        const {x,y,z} = point.applyMatrix4(child.matrixWorld);
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) throw Error('Invalid vertex for retained placement ' + id);
        view.setFloat64(offset, Math.round(x*1e6) || 0, true);
        view.setFloat64(offset+8, Math.round(y*1e6) || 0, true);
        view.setFloat64(offset+16, Math.round(z*1e6) || 0, true);
        offset+=24;
        if (offset===batch.length) {
          signature.update(batch);
          offset=0;
        }
      }
      if (offset) signature.update(batch.subarray(0,offset));
    });
    if(meshes && node.userData.turnkeyRemovedPlacement===id) throw Error('Remove all geometry before marking retained placement '+id+' as removed.');
    result.set(id,{signature:signature.digest('hex'),tag:node.userData.turnkeyPlacement,
      removed:!meshes && node.userData.turnkeyRemovedPlacement===id});
  });
  return result;
}

export function validatePendingPlacements(retained, document) {
  const pending = new Map(retained.pendingPlacements.map(row => [row.itemId,row]));
  const batch = new Uint8Array(1024 * 24);
  const prior = measurements(retained.document,pending,batch);
  const next = measurements(document,pending,batch);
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
