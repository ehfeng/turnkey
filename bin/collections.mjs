import {createHash} from 'node:crypto';
import {access,mkdir,mkdtemp,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {parseArgs} from 'node:util';
import {directoryCollectionStore,transferCollections} from '../server/project-collections.mjs';

function cloudStore(account,bucket) {
  const token=process.env.CLOUDFLARE_API_TOKEN;
  if (!/^[a-f0-9]{32}$/.test(account) || !/^[a-z0-9-]{3,63}$/.test(bucket) || !token)
    throw Error('Supply --account, --bucket and a scoped CLOUDFLARE_API_TOKEN.');
  const base='https://api.cloudflare.com/client/v4/accounts/'+account+'/r2/buckets/'+bucket;
  async function request(path,options={}) {
    for(let attempt=0;;attempt++){
      let response;
      try {
        response=await fetch(base+path,{...options,redirect:'error',signal:AbortSignal.timeout(120000),
          headers:{Authorization:'Bearer '+token,...options.headers}});
      }catch(error){if(attempt>=4)throw error;}
      if (response && (attempt>=4 || (response.status!==429 && response.status<500))) return response;
      await response?.body?.cancel();
      await delay(500*2**attempt);
    }
  }
  const objectUrl=key=>'/objects/'+key.split('/').map(encodeURIComponent).join('/');
  return {
    async assertPrivate() {
      for(const key of ['managed','custom']) {
        const r=await request('/domains/'+key);
        if (!r.ok) throw Error('Cannot verify private project bucket: HTTP '+r.status);
        const {result}=await r.json();
        if(key==='managed'?result?.enabled!==false:!Array.isArray(result?.domains)||result.domains.length)
          throw Error('Choose a private project bucket with no public domains.');
      }
    },
    async get(key) {
      const r=await request(objectUrl(key));
      if(r.status===404){await r.body?.cancel();return null;}
      if(!r.ok)throw Error('Collection download failed: HTTP '+r.status);
      return Buffer.from(await r.arrayBuffer());
    },
    async put(key,bytes) {
      const r=await request(objectUrl(key),{method:'PUT',headers:{'if-none-match':'*','Content-Type':'application/octet-stream'},body:bytes});
      if(!r.ok && r.status!==412)throw Error('Immutable collection upload failed: HTTP '+r.status);
      await r.body?.cancel();
    },
  };
}
export async function collections(args) {
  const {positionals,values}=parseArgs({args,allowPositionals:true,options:{
    directory:{type:'string'},'project-id':{type:'string'},review:{type:'string',multiple:true},materials:{type:'string',multiple:true},
    store:{type:'string'},account:{type:'string'},bucket:{type:'string'},
  }});
  const [mode]=positionals;
  if (positionals.length!==1 || !['export','verify','restore'].includes(mode) || !values.directory)
    throw Error('Usage: turnkey collections export|verify|restore --directory PATH [--store PATH | --account ID --bucket NAME]');
  const dir=resolve(values.directory);
  function backing() {
    if (values.store && !values.account && !values.bucket) return directoryCollectionStore(resolve(values.store));
    if (values.store) throw Error('Choose one project store.');
    return cloudStore(values.account,values.bucket);
  }
  const checksum=value=>createHash('sha256').update(value).digest('hex');
  if(mode==='export'){
    if(!values['project-id'])throw Error('Supply --project-id.');
    const refs=['review','materials'].flatMap(kind=>(values[kind]??[]).map(sha256=>({project:values['project-id'],kind,sha256})));
    if(!refs.length)throw Error('Supply --review and/or --materials with the exact revision’s inventory digest.');
    try{await access(dir);throw Error('Collection backup destination exists.');}catch(e){if(e.code!=='ENOENT')throw e;}
    await mkdir(dirname(dir),{recursive:true,mode:0o700});
    const temp=await mkdtemp(join(dirname(dir),'.turnkey-collection-backup-'));
    try{
      const summary=await transferCollections(refs,backing(),directoryCollectionStore(temp));
      const manifest=JSON.stringify({schemaVersion:1,refs,summary});
      await writeFile(join(temp,'collections.json'),manifest,{mode:0o600,flag:'wx'});
      await rename(temp,dir);
      return {...summary,manifestSha256:checksum(manifest)};
    }finally{await rm(temp,{recursive:true,force:true});}
  }
  const manifest=await readFile(join(dir,'collections.json'));
  const doc=JSON.parse(manifest);
  if(doc.schemaVersion!==1 || !Array.isArray(doc.refs) || !doc.refs.length)throw Error('Invalid collection backup.');
  const source=directoryCollectionStore(dir);
  const summary=await transferCollections(doc.refs,source);
  if(Object.entries(summary).some(([key,value])=>doc.summary?.[key]!==value))throw Error('Collection backup summary differs.');
  if(mode==='restore'){
    const destination=backing();
    if(destination.assertPrivate)await destination.assertPrivate();
    await transferCollections(doc.refs,source,destination);
  }
  return {...summary,manifestSha256:checksum(manifest)};
}
