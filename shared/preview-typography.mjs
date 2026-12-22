// SHA-256 of the complete, unmodified viewer.css emitted by each historical
// source compiler (server/authoring-output.mjs). Room drafts add a fixed tail.
// A customer stylesheet, a future release or a copy with extra rules must
// never be identified by matching a selector or part of the file.
const historical = new Map([
  // 3b7d89e, f748b4b, 5f70dd3
  ['9398a2a36d375394669e7f1d11bf2f5aa7f1ca4f3fbdc1e6a794c6b2a54d98bd',254],
  ['5186cce88a59863b16870dce2818623217e29e8b26cbecbedaf1bb3bb936ac3d',503],
  ['99fa51e33db11f641effdf326e7c86a7b0b8ed603e35eac63e5b0f22cd9f353e',691],
  // 99fdb21 and 39f7340 through f17872c
  ['eff904bd702196ed985224880fcc2d47650f894c627d4ce1d8b6e0f5f0432e8c',1414],
  ['0eaad4834201b633515ecfb3d58ad11845b5e494f351097df1adbc82d2eeaef7',1586],
  // 6a8df7e
  ['3fe699e5f4e9a26674fe530d99ee406f10b451da1a2a422b7a0fc2c35907bffb',6723],
  ['874802ce8fc5d37d92a8c0a3943a1ade66e3093ca53ef2581a65f76960e30baa',6918],
  // 0.25–0.27 portable compiler with inline brand variables
  ['46b66fc6a80266834475b3c48fc924a0c90cb1b2a50ae8b5d987b48b7a175f09',2408],
  ['2ab9d59702d866db312e40719881d9ba7def53629951d04d59443484b15b60f7',2603],
  // 31f3585
  ['c2a9f749d0684d70930d1e3acc84c167bf7021750921b82b08200ce988026b22',8114],
  ['5f24d0679a2b52db35450575f3403bbe34ee0c8f444d6cf3637ca10e7eea0fc1',8309],
]);
const sizes = new Set(historical.values());
const limit = Math.max(...sizes);

export function historicalPreviewStyle(digest) {
  return historical.has(digest);
}

// The public archive route may have neither a trusted manifest nor a known
// content length. Inspect only a bounded copy and leave unknown bodies intact.
async function readCandidate(body) {
  const reader=body.getReader();
  const bytes=new Uint8Array(limit);
  let size=0;
  for (;;) {
    const {value,done}=await reader.read();
    if (done) return sizes.has(size) ? bytes.subarray(0,size) : null;
    if (size+value.byteLength>limit) {
      // The untouched branch may not be consumed until this function returns.
      void reader.cancel().catch(()=>{});
      return null;
    }
    bytes.set(value,size);
    size+=value.byteLength;
  }
}

export async function previewStylesResponse(request,response,typography,expectedDigest) {
  if (typeof typography!=='string' || !typography || request.method!=='GET' || response.status!==200 ||
      !new URL(request.url).pathname.endsWith('/viewer.css') || !response.body ||
      response.headers.has('Content-Range') || !/^text\/css(?:\s*;|$)/i.test(response.headers.get('Content-Type')??''))
    return response;
  const pinned=expectedDigest!==undefined;
  if (pinned ? !historical.has(expectedDigest) : Number(response.headers.get('Content-Length'))>limit) return response;
  const bytes=await readCandidate(pinned ? response.body : response.clone().body);
  const digest=bytes && Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),
    b=>b.toString(16).padStart(2,'0')).join('');
  if (pinned && digest!==expectedDigest) return new Response(null,{status:404});
  if (!historical.has(digest)) return response;
  if (!pinned) await response.body.cancel();
  const headers=new Headers(response.headers);
  for (const name of ['Content-Length','Content-Encoding','Content-MD5','Digest','Content-Digest','Repr-Digest',
    'ETag','Last-Modified','Accept-Ranges']) headers.delete(name);
  return new Response(new Blob([bytes,'\n',typography]),{headers});
}
