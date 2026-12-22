async function digest(bytes) {
  const hash = await crypto.subtle.digest('SHA-256',bytes);
  return Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('');
}

const sha256=/^[0-9a-f]{64}$/;
export const maxGeometryBytes=8*1024*1024;

// Do not buffer an arbitrary response if storage returns more than declared.
async function readExactBytes(body, size) {
  if (body instanceof Uint8Array) return body.byteLength===size ? body : null;
  if (body instanceof ArrayBuffer) return body.byteLength===size ? new Uint8Array(body) : null;
  const reader=body?.getReader?.();
  if (!reader) return null;
  const bytes=new Uint8Array(size);
  let offset=0;
  try {
    for (;;) {
      const {value,done}=await reader.read();
      if (done) return offset===size ? bytes : null;
      if (!(value instanceof Uint8Array) || value.byteLength>size-offset) {
        await reader.cancel();
        return null;
      }
      bytes.set(value,offset);
      offset+=value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}

// Storage hooks return a known-size body. Only verified JSON reaches callers.
export async function readGeometryDocument(blob, hash, limit) {
  const size=blob?.size??blob?.byteLength;
  if (!sha256.test(hash) || !Number.isSafeInteger(size) || size<1 || size>limit) return null;
  const bytes=await readExactBytes(blob.body,size);
  if (!bytes || await digest(bytes)!==hash) return null;
  let document;
  try { document=JSON.parse(new TextDecoder().decode(bytes)); }
  catch {return null;}
  return {document,byteLength:size};
}

// Both the local and hosted authoring services address output IDs by the digest
// of the serialized files map. The scene and every included blob have their own
// content digest in that manifest.
export async function readPinnedBuildScene(outputId, geometryAssets) {
  if (!sha256.test(outputId) || !geometryAssets?.readBuildFile) return null;
  const manifestLimit=512*1024;
  const manifest=await geometryAssets.readBuildFile(outputId,'manifest.json',null,manifestLimit);
  if (!Number.isSafeInteger(manifest?.size) || manifest.size<1 || manifest.size>manifestLimit) return null;
  const bytes=await readExactBytes(manifest.body,manifest.size);
  if (!bytes) return null;
  let files;
  try { ({files}=JSON.parse(new TextDecoder().decode(bytes))); }
  catch {return null;}
  if (!files || !sha256.test(files['scene.json']) || await digest(new TextEncoder().encode(JSON.stringify(files)))!==outputId) return null;
  const limit=maxGeometryBytes-manifest.size;
  const blob=await geometryAssets.readBuildFile(outputId,'scene.json',files['scene.json'],limit);
  const scene=await readGeometryDocument(blob,files['scene.json'],limit);
  if (!scene?.document?.model) return null;
  return {state:scene.document,files,byteLength:scene.byteLength+manifest.size};
}
