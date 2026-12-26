import {verifiedInventory} from './source-inventory.mjs';

// Only the coordinator can select an output, after authorizing the exact
// working copy. Never accept viewer URLs, project code or files from a client.
export function retainedRenderer({bucket, prefix, runtimeDigest, repositoryId, call, transferBatch, ownerDigest}) {
  return async function renderStill({outputId, cacheOwner, roomId, orbitDeg}) {
    if (typeof outputId !== 'string' || !/^[a-f0-9]{64}$/.test(outputId) || !cacheOwner || !runtimeDigest) return null;
    const [object, owner] = await Promise.all([
      bucket.get(prefix + 'manifests/' + outputId), ownerDigest(cacheOwner)
    ]);
    if (!object) return null;
    const {files} = await object.json();
    const entries = await verifiedInventory(outputId, files);
    const request = {repositoryId, runtimeDigest, outputId, cacheOwner:owner, roomId, orbitDeg};
    async function render(extra) {
      const response = await call('render', {...request, ...extra});
      if (response.status === 404) return null; // Older private compute service.
      const result = await response.json();
      if (result.runtimeDigest !== runtimeDigest || result.outputId !== outputId) throw Error('Mismatched render output.');
      return result;
    }
    const digests = new Set(entries.map(([, digest]) => digest));
    let transferredFiles = 0;
    let result = await render();
    if (result === null) return null;
    if (result.status === 'missing') {
      // A cold process can restore an immutable bundle with the existing
      // verified upload path. No Git token, builder or editor state required.
      const jobId = crypto.randomUUID(), path = 'jobs/' + jobId;
      const start = await call(path, {repositoryId, renderOutputId:outputId, cacheOwner:request.cacheOwner,
        runtimeDigest, renderFiles:files});
      try {
        // Older servers omit missingAssets and receive the entire bundle.
        const receipt = start.body && await start.json();
        let uploads = digests;
        if (receipt?.missingAssets !== undefined) {
          const requested = new Set(digests);
          if (receipt.id !== jobId || receipt.renderOutputId !== outputId || receipt.runtimeDigest !== runtimeDigest ||
              !Array.isArray(receipt.missingAssets) || receipt.missingAssets.some(hash => !requested.delete(hash)))
            throw Error('Invalid render asset inventory.');
          uploads = receipt.missingAssets;
        }
        let missing = false;
        await transferBatch(uploads, async digest => {
          const file = await bucket.get(prefix + 'files/' + digest);
          if (!file) { missing = true; return; }
          await (await call(path + '/assets/' + digest, file.body, 'PUT')).body?.cancel();
          transferredFiles++;
        });
        if (missing) return null;
        result = await render(receipt?.missingAssets === undefined ? {jobId, files} : {jobId});
        if (result === null) return null;
      } finally {
        await call(path, null, 'DELETE').catch(() => {});
      }
    }
    if (result?.status !== 'ready' || !result.still) throw Error('Unable to render retained scene.');
    return {...result.still, profile:{...result.profile, transferredFiles, reusedFiles:digests.size - transferredFiles}};
  };
}
