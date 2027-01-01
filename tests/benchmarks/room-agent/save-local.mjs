// node tests/benchmarks/room-agent/save-local.mjs
// In-process account and project MCP with fixture grants and in-memory SQLite.
// No network, durable storage, connector, model, preview worker or UI.
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createAccountMcpService} from '../../../server/account-mcp.mjs';
import {nodeDesignStorage} from '../../../server/design-plugin.mjs';
import {createProjectService} from '../../../server/project-api.mjs';
import {handleProjectMcpRequest} from '../../../server/project-mcp.mjs';
import {createProjectStore} from '../../../server/project-store.mjs';
import {roomBatch} from '../../../server/room-edits.mjs';
import {roomId} from './complex-fixture.mjs';
import {hostedFixture} from './hosted-fixture.mjs';
import {expectedInputs,inputCases} from './input-cases.mjs';
import {median} from './input-summary.mjs';

const projectId='local-save',actor={id:'tester'},branch='draft';
const state={...hostedFixture(),boards:{},viewer:{}};
const {edits,queries}=roomBatch(state,{roomId,...expectedInputs.arrange});
const expected=state.design.instances.map(item=>({...item,...inputCases.arrange.poses[item.id]}));

async function trial(siblings,history) {
  const db=new DatabaseSync(':memory:');
  try {
    const store=createProjectStore({projectId,...nodeDesignStorage(db)});
    const {revisionId:seed}=store.initializeProject({actor,branch:'main',operationId:'start',state});
    const fork=name=>store.createBranch({actor,operationId:'create-'+name,name,fromRevisionId:seed});
    fork(branch);
    for(let i=0;i<siblings;i++)fork('other-'+i);
    let baseRevisionId=seed;
    // A changed pose and its inverse leave all four configurations identical.
    for(let i=0;i<history;i++){
      const edits=[{type:'move_furniture',id:'sofa',pose:{xMm:i%2?1300:1310}}];
      baseRevisionId=store.applyEdits({actor,branch,baseRevisionId,expectedHeadRevisionId:baseRevisionId,
        edits,operationId:'prepare-'+i}).revisionId;
    }
    assert.deepEqual(store.getRevision(baseRevisionId).state.design.instances,state.design.instances);
    const service=createProjectService({store,authorize:()=>({actor})});
    const request=(name,args)=>new Request('https://fixture.example/mcp',{method:'POST',
      headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:{projectId,...args}}})});
    const account=createAccountMcpService({
      authenticate:()=>({actor,canWrite:true,homes:[{id:projectId,role:'owner'}]}),
      projectService:()=>({execute:(name,args)=>handleProjectMcpRequest(request(name,args),service)}),
    });
    const timings={};
    async function time(label,name,args){
      const start=performance.now();
      const {result,error}=await (await handleProjectMcpRequest(request(name,args),account)).json();
      timings[label]=performance.now()-start;
      assert.equal(result?.isError,false,JSON.stringify(error??result?.structuredContent?.error));
      return result.structuredContent;
    }
    const batch={branch,baseRevisionId,edits};
    const check=await time('check','evaluate_project_edits',{...batch,queries});
    assert.equal(check.status,'pass');
    assert.equal(check.truncated,false);
    assert.deepEqual(check.results.map(r=>r.query),queries);
    assert.deepEqual(check.results.map(r=>r.distanceMm),inputCases.arrange.gaps.map(g=>g[3]));
    assert.ok(check.results.every((r,i)=>r.status==='measured'&&r.distanceMm>=inputCases.arrange.gaps[i][2]));
    const op={...batch,operationId:'save',expectedHeadRevisionId:baseRevisionId};
    const saved=await time('fresh','apply_project_edits',op);
    assert.notEqual(saved.revisionId,baseRevisionId);
    assert.deepEqual(await time('replay','apply_project_edits',op),saved);
    const receipt=await time('receipt','get_operation_receipt',{operationId:op.operationId});
    assert.equal(receipt.revisionId,saved.revisionId);
    const current=store.listBranches().find(b=>b.name===branch);
    assert.equal(current.headRevisionId,saved.revisionId);
    const revision=store.getRevision(current.headRevisionId);
    assert.deepEqual(revision.parentRevisionIds,[baseRevisionId]);
    assert.deepEqual(revision.state.design.instances,expected);
    return timings;
  } finally {db.close();}
}

const groups=[[0,0],[32,0],[0,32],[32,32]].map(([siblings,history])=>({siblings,history,rows:[]}));
// Rotate the four conditions. Discard the first four rounds to warm handlers.
for(let round=0;round<36;round++)for(let i=0;i<groups.length;i++){
  const group=groups[(i+round)%groups.length];
  const row=await trial(group.siblings,group.history);
  if(round>=4)group.rows.push(row);
}
for(const {siblings,history,rows} of groups){
  const summary={siblings,history,n:rows.length};
  for(const key of Object.keys(rows[0])){
    const values=rows.map(r=>r[key]).sort((a,b)=>a-b);
    summary[key]={medianMs:+median(values).toFixed(3),p95Ms:+values[Math.ceil(values.length*.95)-1].toFixed(3)};
  }
  console.log(JSON.stringify(summary));
}
