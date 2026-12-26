// Private to a single compute process and runtime. Keep recently compiled
// bundles available after the temporary Git checkout and job are removed.
import {createHash} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {captureSourceStill} from './authoring-still.mjs';
import {verifiedInventory} from './source-inventory.mjs';
import {transferBatch} from './source-transfer.mjs';

const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export function createSceneRenderer({maxBytes = 128 * 1024 * 1024, maxEntries = 4} = {}) {
  const scenes = new Map();
  let total = 0;
  const key = ({repositoryId, cacheOwner, outputId}) => JSON.stringify([repositoryId, cacheOwner, outputId]);

  function remember(identity, files, inventory) {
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
    scenes.set(id, {files, size, inventory, repositoryId:identity.repositoryId, cacheOwner:identity.cacheOwner});
    total += size;
  }

  // A new output can share most of its bytes with earlier previews. Snapshot
  // hits into the private job directory so eviction cannot invalidate a receipt
  // or leave an unbounded number of old scenes pinned by pending jobs.
  async function restore({repositoryId, cacheOwner, renderOutputId}, inventory, directory) {
    const entries = await verifiedInventory(renderOutputId, inventory);
    const missing = new Set(entries.map(([, digest]) => digest)), hits = new Map();
    for (const scene of scenes.values()) {
      if (scene.repositoryId !== repositoryId || scene.cacheOwner !== cacheOwner) continue;
      for (const [name, digest] of Object.entries(scene.inventory)) {
        if (missing.delete(digest)) hits.set(digest, scene.files.get(name));
      }
    }
    await transferBatch(hits, ([digest, bytes]) => writeFile(join(directory, digest), bytes, {flag:'wx',mode:0o600}));
    return {missing, entries};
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
      const entries = job.renderEntries ?? await verifiedInventory(outputId, request.files);
      files = new Map();
      for (const [path, digest] of entries) {
        const bytes = await readFile(join(job.directory, 'blobs', digest));
        if (createHash('sha256').update(bytes).digest('hex') !== digest) throw Error('Invalid retained scene file.');
        files.set(path, bytes);
      }
      remember(request, files, Object.fromEntries(entries));
    }
    // A cold restore can launch a blank browser while its verified bytes
    // arrive. A cache hit without a job still gets its own fresh browser.
    const capture = job?.still?.capture ?? captureSourceStill;
    const start = performance.now();
    const still = await capture(files, roomId, orbitDeg);
    return {status:'ready', still, profile:{warm:!!cached, stillMs:Math.round(performance.now() - start)}};
  }
  return {remember, restore, render};
}
