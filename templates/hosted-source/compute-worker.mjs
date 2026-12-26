import {WorkflowEntrypoint} from 'cloudflare:workers';
import {sourceSnapshotId} from 'turnkey/source-container';

// Only the named Durable Object binding provides access to the compute service.
export {SourceCompute} from 'turnkey/source-container';
export default {fetch(){return new Response(null,{status:404});}};

// Trigger privately at deploy time so the first editor needn't wait for apt.
// No runtime archive, repository credential or project is passed to the seed.
export class PrepareSourceOS extends WorkflowEntrypoint {
  async run(_event,step) {
    return step.do('Prepare compiler OS',{timeout:'10 minutes',retries:{limit:0,delay:'1 second'}},async()=>{
      const id=sourceSnapshotId(this.env);
      if(!id) throw Error('Configure SOURCE_COMPUTE and SOURCE_OS_SNAPSHOT.');
      const seed=this.env.SOURCE_COMPUTE.get(id);
      const response=await seed.fetch('http://compute/internal/os-snapshot',{method:'POST'});
      if(!response.ok) throw Error('Source OS preparation failed.');
      const {snapshot,created}=await response.json();
      if(typeof snapshot?.id!=='string'||!snapshot.id||typeof created!=='boolean')
        throw Error('Invalid source OS snapshot receipt.');
      return {id:snapshot.id,created};
    });
  }
}

// Use the same private compiler as sourceHostFromBindings. Only deployment
// pins select the project and runtime, regardless of the trigger payload.
export class PrewarmSourceRuntime extends WorkflowEntrypoint {
  async run(_event,step) {
    return step.do('Prewarm source runtime',{timeout:'10 minutes',retries:{limit:0,delay:'1 second'}},async()=>{
      const {SOURCE_COMPUTE:compute,SOURCE_PROJECT_ID:projectId,SOURCE_RUNTIME_SHA256:runtimeDigest}=this.env;
      if(!compute || typeof projectId!=='string' || !projectId.trim() || projectId.length>1024 || /[\u0000-\u001f\u007f]/.test(projectId) ||
         typeof runtimeDigest!=='string' || !/^[a-f0-9]{64}$/.test(runtimeDigest))
        throw Error('Configure SOURCE_COMPUTE, SOURCE_PROJECT_ID and SOURCE_RUNTIME_SHA256.');
      const compiler=compute.get(compute.idFromName(JSON.stringify([projectId,runtimeDigest])));
      const response=await compiler.fetch('http://compute/prewarm',{method:'POST'});
      if(!response.ok) throw Error('Source runtime prewarm failed.');
      const receipt=await response.json();
      if(receipt?.ok!==true || receipt.runtimeDigest!==runtimeDigest)
        throw Error('Invalid source runtime prewarm receipt.');
      return {ok:true,runtimeDigest};
    });
  }
}
