import {createHash} from 'node:crypto';
import {link,lstat,mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const hashPattern = /^[a-f0-9]{64}$/;
const nonnegative = value => Number.isSafeInteger(value) && value >= 0;
const evidenceKinds = new Map([['turnkey:house-review','review'],['turnkey:project-materials','materials']]);

export function collectionRoots(project, records) {
  return (records?.evidence ?? []).filter(row=>evidenceKinds.has(row.id)).map(row=>({
    project,kind:evidenceKinds.get(row.id),sha256:row.sha256,
  }));
}

export function directoryCollectionStore(root) {
  return {
    async get(key) {
      const path=join(root,key);
      try {
        if (!(await lstat(path)).isFile()) throw Error('Expected a regular collection object.');
        return await readFile(path);
      } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    },
    async put(key,bytes) {
      const path=join(root,key);
      await mkdir(dirname(path),{recursive:true,mode:0o700});
      const temp=await mkdtemp(join(dirname(path),'.import-'));
      try {
        const input=join(temp,'content');
        await writeFile(input,bytes,{mode:0o600});
        // Exclusive publish keeps concurrent restores and existing objects intact.
        try {await link(input,path);} catch (e) {if (e.code!=='EEXIST') throw e;}
      } finally {await rm(temp,{recursive:true,force:true});}
    },
  };
}

function requireHash(id) {
  if (typeof id!=='string' || !hashPattern.test(id)) throw Error('Invalid collection SHA-256.');
  return id;
}
function collectionObjects(kind,index) {
  const children=new Map();
  if (index.schemaVersion!==1) throw Error('Unknown project collection schema.');
  if (kind==='review') {
    if (!index.files?.['review.json']) throw Error('Missing review descriptor.');
    for (const {sha256,byteLength} of Object.values(index.files)) {
      requireHash(sha256);
      if (!nonnegative(byteLength) || (children.has(sha256) && children.get(sha256).length!==byteLength))
        throw Error('Invalid review file length.');
      children.set(sha256,{length:byteLength});
    }
    return children;
  }
  if (!index.objects || !Object.hasOwn(index.revisions??{},index.defaultRevision)) throw Error('Invalid private project material inventory.');
  for(const {tree} of Object.values(index.revisions)) {
    if (!Object.hasOwn(index.objects,requireHash(tree))) throw Error('Missing project material directory.');
  }
  for (const [id,{pack,offset,byteLength}] of Object.entries(index.objects)) {
    requireHash(id); requireHash(pack);
    if (!nonnegative(offset)||!nonnegative(byteLength)||!Number.isSafeInteger(offset+byteLength)) throw Error('Invalid private project material range.');
    if (!children.has(pack)) children.set(pack,{members:[]});
    children.get(pack).members.push({id,offset,byteLength});
  }
  return children;
}
function verifyMembers(bytes,description) {
  if (description.length!==undefined && bytes.length!==description.length) throw Error('Review file length differs from its inventory.');
  for (const {id,offset,byteLength} of description.members??[]) {
    if (offset+byteLength>bytes.length || digest(bytes.subarray(offset,offset+byteLength))!==id)
      throw Error('Private project material differs from its indexed range.');
  }
}

// Both export and restore traverse only the immutable roots observed in a project
// revision or database snapshot. Neither operation enumerates the backing bucket.
export async function transferCollections(roots,source,destination) {
  const seen=new Set(),rootsSeen=new Set();
  let objectCount=0,byteCount=0;
  async function checked(store,key,id) {
    const bytes=await store.get(key);
    if (!bytes) throw Error('Missing project collection object '+key);
    if (digest(bytes)!==id) throw Error('Project collection object digest differs: '+key);
    return bytes;
  }
  async function copy(key,id,bytes) {
    if (seen.has(key)) return;
    if (destination) {
      const existing=await destination.get(key);
      if (existing) {
        if (digest(existing)!==id) throw Error('Existing project collection object digest differs: '+key);
      } else {
        await destination.put(key,bytes);
        await checked(destination,key,id);
      }
    }
    seen.add(key);objectCount++;byteCount+=bytes.length;
  }
  for (const {project,kind,sha256} of roots) {
    if (typeof project!=='string'||!project||project==='.'||project==='..'||/[\\/\u0000-\u001f]/.test(project)||
        !['review','materials'].includes(kind)) throw Error('Invalid project collection reference.');
    const prefix='turnkey-projects/'+encodeURIComponent(project)+'/'+kind+'/files/';
    const rootKey=prefix+requireHash(sha256);
    if (rootsSeen.has(rootKey)) continue;
    const bytes=await checked(source,rootKey,sha256);
    const children=collectionObjects(kind,JSON.parse(bytes));
    const entries=children.entries();
    const group=await Promise.allSettled(Array.from({length:4},async()=>{
      for (const [id,description] of entries) {
        const key=prefix+id;
        const child=await checked(source,key,id);
        verifyMembers(child,description);
        await copy(key,id,child);
      }
    }));
    const failure=group.find(result=>result.status==='rejected');
    if (failure) throw failure.reason;
    await copy(rootKey,sha256,bytes);
    rootsSeen.add(rootKey);
  }
  return {inventories:rootsSeen.size,objects:objectCount,bytes:byteCount};
}
