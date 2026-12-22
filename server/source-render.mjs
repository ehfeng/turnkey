// Private to a single compute process and runtime. Keep recently compiled
// bundles available after the temporary Git checkout and job are removed.
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {captureSourceStill} from './authoring-still.mjs';
import {verifiedInventory} from './source-inventory.mjs';

const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export function createSceneRenderer({maxBytes = 128 * 1024 * 1024, maxEntries = 4} = {}) {
  const scenes = new Map();
  let total = 0;
  const key = ({repositoryId, cacheOwner, outputId}) => JSON.stringify([repositoryId, cacheOwner, outputId]);

  function remember(identity, files) {
    if (!validHash(identity.cacheOwner) || !validHash(identity.outputId)) return;
    const id = key(identity);
    if (scenes.has(id)) return;
    let size = 0;
    for (const bytes of files.values()) size += bytes.byteLength;
    if (!maxEntries || size > maxBytes) return;
    while (scenes.size >= maxEntries || total + size > maxBytes) {
      const oldest = scenes.keys().next().value;
      total -= scenes.get(oldest).size;
      scenes.delete(oldest);
    }
    scenes.set(id, {files, size});
    total += size;
  }

  async function render(request, job) {
    const {outputId, cacheOwner, roomId, orbitDeg} = request;
    if (!validHash(outputId) || !validHash(cacheOwner) ||
        (roomId !== undefined && (typeof roomId !== 'string' || !roomId)) ||
        (orbitDeg !== undefined && (!roomId || !Number.isFinite(orbitDeg) || Math.abs(orbitDeg) > 360))) {
      throw Object.assign(Error('Invalid render request.'), {status:400});
    }
    const cached = scenes.get(key(request));
    let files = cached?.files;
    if (!files) {
      if (!job) return {status:'missing'};
      const entries = await verifiedInventory(outputId, request.files);
      files = new Map();
      for (const [path, digest] of entries) {
        const bytes = await readFile(join(job.directory, 'blobs', digest));
        if (createHash('sha256').update(bytes).digest('hex') !== digest) throw Error('Invalid retained scene file.');
        files.set(path, bytes);
      }
      remember(request, files);
    }
    // A cold restore can launch a blank browser while its verified bytes
    // arrive. A cache hit without a job still gets its own fresh browser.
    const capture = job?.still?.capture ?? captureSourceStill;
    const start = performance.now();
    const still = await capture(files, roomId, orbitDeg);
    return {status:'ready', still, profile:{warm:!!cached, stillMs:Math.round(performance.now() - start)}};
  }
  return {remember, render};
}
