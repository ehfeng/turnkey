// This method is reachable through a trusted Worker-to-Worker binding. The
// project store subsequently validates the registered digest before publication.
export async function retainProjectInventory(retained, {kind,sha256,bytes}) {
  if (!['materials','review'].includes(kind) || typeof sha256!=='string' || !/^[a-f0-9]{64}$/.test(sha256) ||
      !(bytes instanceof Uint8Array) || bytes.length===0 || bytes.length>8*1024*1024) throw Error('Invalid project inventory.');
  const doc=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  if (doc?.schemaVersion!==1) throw Error('Unsupported project inventory.');
  if (kind==='review') {
    if (!doc.files || typeof doc.files!=='object' || !Object.hasOwn(doc.files,'review.json')) throw Error('Missing review descriptor.');
  } else if (!doc.revisions || !doc.objects || !doc.branches || !doc.defaultRevision) {
    throw Error('Missing materials history.');
  }
  const manifest={sha256,byteLength:bytes.byteLength,mimeType:'application/json'};
  await retained.put(manifest,bytes);
  return manifest;
}
