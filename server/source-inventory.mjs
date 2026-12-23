import {maxGeometryBytes,readGeometryDocument} from './pinned-build-scene.mjs';

// Both hosts use the same content address for a complete preview bundle.
// Never interpret an inventory path as a filesystem or bucket key before this check.
const required = ['index.html', 'viewer.css', 'viewer.js', 'scene.json'];
const hash = /^[0-9a-f]{64}$/;
async function digest(value) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(value))));
  return Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');
}
export async function verifiedInventory(outputId, files) {
  const entries = Object.entries(files ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  if (typeof outputId === 'string' && hash.test(outputId) &&
      required.every(name => Object.hasOwn(files ?? {}, name)) &&
      entries.every(([path, digest]) => (required.includes(path) || /^blobs\/[0-9a-f]{64}$/.test(path))
        && typeof digest === 'string' && hash.test(digest))) {
    if (await digest(Object.fromEntries(entries)) === outputId) return entries;
  }
  throw new Error('The build returned an invalid output inventory.');
}

// A record-only revision can point to its parent's scene. Restore compares
// the strict rebuild against those same bytes with just the records refreshed.
export async function sceneFingerprintWithRecords(blob,sceneFingerprint,records) {
  const scene=await readGeometryDocument(blob,sceneFingerprint,maxGeometryBytes);
  if (!scene?.document?.model || !Object.hasOwn(scene.document,'records')) return null;
  // Older compilers appended the validation flag after the sorted model
  // inputs on the first build. Restore its canonical input position without
  // moving compiler-generated fields (such as meshes) that follow it.
  const model=scene.document.model, keys=Object.keys(model);
  const end=keys.indexOf('placementValidationVersion')+1;
  if (end) {
    const ordered=[...keys.slice(0,end).sort(),...keys.slice(end)];
    scene.document.model=Object.fromEntries(ordered.map(key=>[key,model[key]]));
  }
  scene.document.records=records??{};
  return digest(scene.document);
}
