import * as THREE from 'three';
import { getHeapStatistics } from 'node:v8';
import { createHouseModelScene } from '../lib/house-model.mjs';
import { findSurfaceOverlaps } from '../lib/surface-overlaps.mjs';

// Rebuild only what affects surface visibility. Never load images, shaders
// or animations from the authored document during a geometry check.
function surfaceObject({ object, geometries, shapes, materials = [] }) {
  function strip(node) {
    const { background, environment, animations, children, ...rest } = node;
    if (children) rest.children = children.map(strip);
    return rest;
  }
  return new THREE.ObjectLoader().parse({
    object: strip(object), geometries, shapes,
    materials: materials.map(source => {
      // Retain enough information to distinguish plain paint. A marker for a
      // textured or custom material is sufficient, regardless of its contents.
      const plain = ['MeshBasicMaterial', 'MeshStandardMaterial', 'MeshLambertMaterial', 'MeshPhongMaterial'].includes(source.type);
      const material = { type: plain ? source.type : 'MeshBasicMaterial', uuid: source.uuid };
      if (!plain || source.vertexColors || Object.keys(source).some(key => key === 'map' || key.endsWith('Map'))) {
        material.userData = { surfaceMapped: true };
      }
      for (const key of ['metalness', 'roughness', 'emissive', 'emissiveIntensity', 'specular', 'shininess']) {
        if (Number.isFinite(source[key])) material[key] = source[key];
      }
      if (source.flatShading === true) material.flatShading = true;
      for (const key of ['color', 'side', 'visible', 'transparent', 'opacity', 'alphaTest', 'alphaHash',
        'wireframe', 'depthTest', 'depthWrite', 'colorWrite', 'polygonOffset', 'polygonOffsetFactor', 'polygonOffsetUnits']) {
        if (source[key] !== undefined) material[key] = source[key];
      }
      if (source.transmission > 0) material.transparent = true;
      return material;
    }),
  });
}

// Use the viewer's transforms, replacement rules and typed shell. A warning
// must never change the saved scene or act as a placement failure.
export function reviewSurfaces(preview, resolveHash, readDocument, deadlineAt = Infinity) {
  // Leave room in the compiler worker for the triangle pass and final output.
  // A busy worker can try again on a later build. Never cache a partial scan.
  function checkBudget() {
    if (deadlineAt - Date.now() < 3000 || getHeapStatistics().total_available_size < 128 * 1024 * 1024) {
      throw Error('Insufficient surface review budget');
    }
  }
  const objects = new Map();
  const scene = createHouseModelScene({ THREE, resolveAsset(ref) {
    const hash = resolveHash(ref);
    if (!objects.has(hash)) {
      checkBudget();
      objects.set(hash, surfaceObject(readDocument(hash)));
    }
    return objects.get(hash);
  } });
  try {
    checkBudget();
    scene.update(preview.model, { ...preview, draftDiagnostics: [] });
    checkBudget();
    return findSurfaceOverlaps(scene.root);
  } catch {
    return undefined;
  } finally {
    scene.dispose();
  }
}
