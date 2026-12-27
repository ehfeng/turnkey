import { projectError } from '../shared/project.mjs';
import { withoutProjectExtensions } from '../shared/project-extensions.mjs';
import {sourceOid,sourcePath} from './source-paths.mjs';
import {transferBatch} from './source-transfer.mjs';

// The operator maps project IDs to private repos. No caller-controlled repo URL,
// Artifacts handle, or Git credential crosses the project API.
export function createArtifactsSourceRepository({artifacts, name, id, initialCommit, entrypoints=[], git}) {
  if (!artifacts || !name || !id || !sourceOid(initialCommit) || typeof git !== 'function') throw new TypeError('Configure an Artifacts binding, exact repository and trusted Git worker.');
  const use=async fn=>{
    const repo=await artifacts.get(name);
    try {
      const info=await repo.info();
      if (info.id!==id) throw projectError(409,'source_repository_mismatch','The configured repository identity has changed.');
      return await fn(repo,info);
    } finally {repo[Symbol.dispose]?.();}
  };
  async function run(operation,args,scope) {
    return use(async(repo,info)=>{
      const credential=await repo.createToken(scope,300);
      try { return await git({operation,args,repositoryId:id,remote:info.remote,token:credential.plaintext}); }
      finally {await repo.revokeToken(credential.id);}
    });
  }
  const missing=()=>{throw projectError(404,'source_not_found','The source path or revision is unavailable.');};
  async function readBlob(repo,ref,path) {
    const file=await repo.readFile({ref,path:sourcePath(path)});
    if (!file) missing();
    return file;
  }
  async function readLimited(repo,ref,path,maxBytes=Infinity) {
    let file;
    try {file=await readBlob(repo,ref,path);}
    catch (error) {
      if (Number.isFinite(maxBytes) && error.code==='MEMORY_LIMIT') return null;
      throw error;
    }
    return file.size>maxBytes ? null : new Uint8Array(await file.arrayBuffer());
  }
  // Keep one verified handle per search page. Only immutable tree entries
  // are reused, and the session ends before any cursor leaves the service.
  const withReader=fn=>use(repo=>{
    const commits=new Map(),trees=new Map();
    async function tree(hash) {
      if(!trees.has(hash)) {
        const rows=await repo.readTree(hash);
        if(!rows) missing();
        trees.set(hash,rows.map(({name,hash,mode,type})=>({name,oid:hash,mode,type})));
      }
      return trees.get(hash);
    }
    async function list(ref,path) {
      if(!commits.has(ref)) commits.set(ref,await repo.readCommit(ref));
      const commit=commits.get(ref);
      if (!commit) missing();
      let rows=await tree(commit.treeHash);
      for (const part of sourcePath(path,true).split('/').filter(Boolean)) {
        const directory=rows.find(e=>e.type==='tree' && e.name===part);
        if (!directory) missing();
        rows=await tree(directory.oid);
      }
      return rows;
    }
    return fn({list,readLimited:(...args)=>readLimited(repo,...args)});
  });
  const read=(...args)=>use(repo=>readLimited(repo,...args));
  return {
    id,initialCommit,entrypoints,read,readLimited:read,withReader,
    list:(ref,path)=>withReader(reader=>reader.list(ref,path)),
    readFiles:(ref,paths,limit=Infinity)=>use(async repo=>{
      const files=[];
      await transferBatch(paths.entries(),async ([index,path])=>{
        const file=await readBlob(repo,ref,path);
        if(Number.isSafeInteger(file.size) && file.size>limit) files[index]={byteLength:file.size};
        else {
          const bytes=new Uint8Array(await file.arrayBuffer());
          files[index]={byteLength:bytes.byteLength,bytes};
        }
      });
      return files;
    }),
    edit:(base,edits)=>run('edit',{base,edits},'write'),
    async editWithChanges(base,edits,changesFrom) {
      const result=await run('edit',{base,edits,changesFrom},'write');
      // An older Git worker ignores changesFrom and returns only the commit.
      if(sourceOid(result)) return {commit:result};
      if(!sourceOid(result?.commit) || !Array.isArray(result.changedPaths) ||
        !result.changedPaths.every(path=>typeof path==='string')) throw Error('Invalid source edit result.');
      return result;
    },
    merge:(base,target,tip)=>run('merge',{base,target,tip},'write'),
    async recordsIndependent(state,previousRecords) {
      const base=state.source.commit;
      const result=await run('inspectRecords',{base,state:withoutProjectExtensions(state),previousRecords},'read');
      return result?.commit===base && result.independent===true;
    },
    changes:(base,tip)=>run('changes',{base,tip},'read')
  };
}
