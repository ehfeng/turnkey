// R2Bucket.list https://developers.cloudflare.com/r2/api/workers/workers-api-reference/#list
// Bound scans of old projects. Only a complete page sequence establishes absence.
// For small sets, unsupported stores or partial scans keep the direct HEAD path.
export async function objectSizes(bucket,prefix,hashes) {
  const wanted=new Set(hashes);
  if(wanted.size<12 || !bucket.list) return;
  const found=new Map();
  let cursor;
  try {
    for(let page=0;page<3;page++) {
      const result=await bucket.list({prefix,limit:1000,...(cursor?{cursor}:{})});
      for(const {key,size} of result.objects) {
        if(!key.startsWith(prefix)) continue;
        const hash=key.slice(prefix.length);
        if(!wanted.has(hash)) continue;
        if(!Number.isSafeInteger(size) || size<0) return;
        found.set(hash,size);
      }
      if(result.truncated===false || found.size===wanted.size) return found;
      if(result.truncated!==true || !result.cursor || result.cursor===cursor) return;
      cursor=result.cursor;
    }
  } catch { /* The individual lookups below remain authoritative. */ }
}
