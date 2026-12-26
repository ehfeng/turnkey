import { projectError } from '../shared/project.mjs';
import { withoutProjectExtensions } from '../shared/project-extensions.mjs';
import {sourceOid,sourcePath} from './source-paths.mjs';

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
  const read=(ref,path,maxBytes=Infinity)=>use(async repo=>{
    let file;
    try { file=await repo.readFile({ref,path:sourcePath(path)}); }
    catch (error) {
      if (Number.isFinite(maxBytes) && error.code==='MEMORY_LIMIT') return null;
      throw error;
    }
    if (!file) missing();
    return file.size>maxBytes ? null : new Uint8Array(await file.arrayBuffer());
  });
  return {
    id,initialCommit,entrypoints,read,readLimited:read,
    list:(ref,path)=>use(async repo=>{
      const commit=await repo.readCommit(ref);
      if (!commit) missing();
      let rows=await repo.readTree(commit.treeHash);
      for (const part of sourcePath(path,true).split('/').filter(Boolean)) {
        const directory=rows?.find(e=>e.type==='tree' && e.name===part);
        if (!directory) missing();
        rows=await repo.readTree(directory.hash);
      }
      if (!rows) missing();
      return rows.map(({name,hash,mode,type})=>({name,oid:hash,mode,type}));
    }),
    edit:(base,edits)=>run('edit',{base,edits},'write'),
    merge:(base,target,tip)=>run('merge',{base,target,tip},'write'),
    async recordsIndependent(state,previousRecords) {
      const base=state.source.commit;
      const result=await run('inspectRecords',{base,state:withoutProjectExtensions(state),previousRecords},'read');
      return result?.commit===base && result.independent===true;
    },
    changes:(base,tip)=>run('changes',{base,tip},'read')
  };
}
