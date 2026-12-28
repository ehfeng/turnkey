// R2Bucket.list https://developers.cloudflare.com/r2/api/workers/workers-api-reference/#list
// A complete inventory can prove absence. A bounded output scan can only
// prove presence. Keep those return contracts separate at the call sites.
export function objectSizes(bucket,prefix,hashes) {
  return scan(bucket,prefix,hashes,{minFiles:12,maxPages:3},false);
}

export function listedOutputSizes(bucket,prefix,hashes,limits) {
  return scan(bucket,prefix,hashes,limits,true);
}

async function scan(bucket,prefix,hashes,{minFiles,maxPages},positiveOnly) {
  const wanted=new Set(hashes);
  const found=new Map();
  if(wanted.size<minFiles || !bucket.list) return positiveOnly ? found : undefined;
  let cursor;
  try {
    for(let page=0;page<maxPages;page++) {
      const result=await bucket.list({prefix,limit:1000,...(cursor?{cursor}:{})});
      for(const {key,size} of result.objects) {
        if(!key.startsWith(prefix)) continue;
        const hash=key.slice(prefix.length);
        if(!wanted.has(hash)) continue;
        if(!Number.isSafeInteger(size) || size<=0) {
          if(positiveOnly) continue;
          if(size!==0) return;
        }
        found.set(hash,size);
      }
      if(result.truncated===false || found.size===wanted.size) return found;
      if(result.truncated!==true || typeof result.cursor!=='string' || !result.cursor || result.cursor===cursor) break;
      cursor=result.cursor;
    }
  } catch { /* The individual lookups below remain authoritative. */ }
  if(positiveOnly) return found;
}
