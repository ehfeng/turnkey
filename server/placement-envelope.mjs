import { Box3, ObjectLoader, Vector3 } from 'three';

const axes = ['x', 'y', 'z'];
// Corner bits for the two coordinates that vary on a face normal to each axis.
const varyingAxes = [6, 5, 3];
const vertexToleranceM = 0.000001;
const envelopeToleranceMm = 1;

export function loadPlacementGeometry(document) {
  const object = structuredClone(document.object);
  function strip(node) {
    for (const field of ['material', 'background', 'environment', 'animations']) delete node[field];
    node.children?.forEach(strip);
  }
  strip(object);
  return new ObjectLoader().parse({ object, geometries: document.geometries, shapes: document.shapes });
}

function mmBounds(bounds) {
  const { min, max } = bounds;
  return {
    minMm: [min.x * 1000, -max.z * 1000, min.y * 1000],
    maxMm: [max.x * 1000, -min.z * 1000, max.y * 1000],
  };
}

function sameBounds(a, b) {
  const samePoint = (point, expected) => point.every((value, axis) =>
    Math.abs(value - expected[axis]) <= envelopeToleranceMm);
  return samePoint(a.minMm, b.minMm) && samePoint(a.maxMm, b.maxMm);
}

// Source evaluation bakes primitive parameters into vertices. Recognize a
// closed cuboid by its six faces, each made of two complementary triangles.
function measureCuboid(mesh) {
  if (!mesh.isMesh || mesh.isInstancedMesh || mesh.isSkinnedMesh || mesh.isBatchedMesh) return null;
  const geometry = mesh.geometry;
  const positions = geometry.getAttribute('position');
  const { index, drawRange } = geometry;
  if (!positions || positions.itemSize !== 3 || (index?.count ?? positions.count) !== 36 ||
      drawRange.start !== 0 || drawRange.count < 36 || geometry.morphAttributes.position?.length) return null;

  const bounds = new Box3();
  const vertices = Array.from({ length: 36 }, (_, i) => {
    const vertex = new Vector3().fromBufferAttribute(positions, index ? index.getX(i) : i).applyMatrix4(mesh.matrixWorld);
    bounds.expandByPoint(vertex);
    return vertex;
  });
  if (axes.some(axis => !(bounds.max[axis] - bounds.min[axis] > vertexToleranceM * 2))) return null;

  const corners = vertices.map(vertex => {
    let corner = 0;
    for (const [i, axis] of axes.entries()) {
      if (Math.abs(vertex[axis] - bounds.max[axis]) <= vertexToleranceM) corner |= 1 << i;
      else if (!(Math.abs(vertex[axis] - bounds.min[axis]) <= vertexToleranceM)) return -1;
    }
    return corner;
  });
  const faces = Array.from({ length: 6 }, () => []);
  for (let i = 0; i < corners.length; i += 3) {
    const [a, b, c] = [corners[i], corners[i + 1], corners[i + 2]];
    if (a < 0 || b < 0 || c < 0 || a === b || a === c || b === c) return null;
    const direction = varyingAxes.indexOf((a ^ b) | (a ^ c));
    if (direction < 0) return null;
    const side = (a >> direction) & 1;
    faces[2 * direction + side].push(a ^ b ^ c);
  }
  // The two omitted corners of a face must be diagonally opposite.
  if (!faces.every((face, i) => face.length === 2 && (face[0] ^ face[1]) === varyingAxes[Math.floor(i / 2)])) return null;
  return mmBounds(bounds);
}

// The geometry-only loader intentionally strips clips. Check the original
// document as well as bindings on descendants before treating gaps as static.
function hasAnimation(node) {
  return Boolean(node.animations?.length || node.children?.some(hasAnimation));
}

// Cache geometry facts only. The declared envelope may change without a
// change in the presentation bytes, so verification must run on each build.
export function measurePlacementEnvelope(document, subdivided) {
  const object = loadPlacementGeometry(document);
  const bounds = mmBounds(new Box3().setFromObject(object, true));
  if (!subdivided || hasAnimation(document) || hasAnimation(document.object)) return {bounds};
  if (document.materials?.some(material => material.displacementMap || /ShaderMaterial$/.test(material.type))) return {bounds};
  const solids = [];
  object.traverse(node => {
    if (node.geometry) solids.push(measureCuboid(node));
  });
  return {bounds,solids};
}

export function verifyPlacementEnvelope({bounds,solids}, envelope, assetRevision, diagnostics) {
  if (!sameBounds(bounds, envelope)) {
    throw Error('Built geometry for ' + assetRevision + ' differs from its placement envelope. Measured min/max in mm: ' +
      JSON.stringify([bounds.minMm, bounds.maxMm].map(point => point.map(Math.round))));
  }
  if (!envelope.solids) return envelope;

  // Each declared solid needs its own mesh, even when two solids overlap.
  const unmatched = new Set(envelope.solids);
  const verified = solids?.length === envelope.solids.length && solids.every(box => {
    if (!box) return false;
    for (const solid of unmatched) {
      if (sameBounds(box, solid)) {
        unmatched.delete(solid);
        return true;
      }
    }
    return false;
  });
  if (verified) return { support: envelope.support, ...bounds, solids };

  const issue = {
    kind: 'unverified_placement_solids', assetRevision,
    entities: [{ component: 'catalog', group: 'assets', id: assetRevision }],
    message: 'The placement solids for ' + assetRevision + ' must match static closed cuboid meshes aligned to the asset axes. Correct the geometry or use a single placement envelope.',
  };
  if (!diagnostics) throw Object.assign(Error(issue.message), { details: issue });
  diagnostics.push(issue);
  // Let authors inspect the draft without assuming that declared gaps are free.
  return {
    support: envelope.support,
    minMm: bounds.minMm.map((value, axis) => Math.min(value, envelope.minMm[axis])),
    maxMm: bounds.maxMm.map((value, axis) => Math.max(value, envelope.maxMm[axis])),
  };
}
