// Benchmark-only client confirmation for four explicit conditional saves.
// The independent key and SQLite readback are test oracles, never agent input.
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {nodeDesignStorage} from '../../../server/design-plugin.mjs';
import {createProjectService} from '../../../server/project-api.mjs';
import {handleProjectMcpRequest} from '../../../server/project-mcp.mjs';
import {createProjectStore} from '../../../server/project-store.mjs';
import {roomId,branch} from './complex-fixture.mjs';
import {hostedFixture} from './hosted-fixture.mjs';
import {inputCases,expectedInputs} from './input-cases.mjs';
import {holdouts,expectedHoldouts} from './spec-holdout.mjs';

const projectId='receipt-study',actor={id:'owner'},operationId='conditional-save';
const scenarios={...inputCases,blocked:holdouts.blocked};
const keys={...expectedInputs,blocked:expectedHoldouts.blocked};

// This part consumes the validated scope, requested rules and actual MCP
// response. Never convert an unexpected outcome into a confirmation.
export function confirmation({baseRevisionId,headRevisionId,input,result,expectedEdits}){
  const {status,saved,displayMode,clearances,issues,context}=result;
  assert.ok(baseRevisionId&&headRevisionId);
  assert.equal(result.projectId,projectId);
  assert.equal(result.roomId,roomId);
  assert.equal(result.branch,branch);
  assert.equal(result.baseRevisionId,baseRevisionId);
  assert.equal(result.schemaVersion,1);
  assert.equal(result.scope,'native_static_geometry');
  assert.equal(result.units,'mm');
  assert.equal(result.truncated,false);
  assert.deepEqual(result.warnings,[]);
  assert.deepEqual(result.constraints,[]);
  assert.deepEqual(result.affectedObjectIds,input.actions.map(a=>a.id));
  assert.deepEqual(result.edits,expectedEdits);
  assert.deepEqual(result.edits.map(e=>e.id),result.affectedObjectIds);
  assert.equal(context.projectId,projectId);
  assert.equal(context.branch,branch);
  assert.equal(context.roomId,roomId);
  assert.equal(context.revisionId,headRevisionId);
  assert.equal(context.stale,false);
  assert.equal(context.scope,'native');
  assert.equal(context.editPath,'typed');
  assert.ok(context.canEdit===true&&!context.incomplete&&!context.truncated&&!Object.keys(context.omitted??{}).length);
  assert.equal(clearances.length,2);
  assert.equal(input.clearances.length,2);
  for(const [i,gap] of clearances.entries()){
    assert.deepEqual(gap.instanceIds,input.clearances[i].instanceIds);
    assert.equal(gap.minimumMm,input.clearances[i].minimumMm);
    assert.equal(gap.status,'measured');
    assert.equal(gap.levelId,context.room.levelId);
    assert.ok(Number.isSafeInteger(gap.distanceMm)&&gap.distanceMm>=0);
    assert.equal(gap.met,gap.distanceMm>=gap.minimumMm);
  }
  const failed=clearances.filter(g=>!g.met);
  assert.deepEqual(result.counts,{constraints:0,warnings:0,issues:failed.length});
  assert.equal(issues.length,failed.length);
  assert.equal(saved,failed.length===0);
  if(saved){
    assert.equal(status,'pass');
    assert.equal(displayMode,'saved');
    assert.equal(result.revisionId,headRevisionId);
    assert.equal(result.headRevisionId,headRevisionId);
    assert.notEqual(baseRevisionId,headRevisionId);
  }else{
    assert.equal(status,'blocked');
    assert.equal(displayMode,'unchanged');
    assert.equal(headRevisionId,baseRevisionId);
    assert.equal(result.revisionId,undefined);
    assert.equal(result.headRevisionId,undefined);
    assert.equal(failed.length,1);
    assert.equal(issues[0].kind,'minimum_clearance');
    for(const k of ['instanceIds','minimumMm','distanceMm'])assert.deepEqual(issues[0][k],failed[0][k]);
  }
  const gaps=clearances.map(g=>g.instanceIds.join('–')+' '+g.distanceMm+' mm'+
    (g.met?'':' (below the '+g.minimumMm+' mm minimum)'));
  const outcome=saved?'Saved all three edits.':'Nothing was saved.';
  return {saved,reply:outcome+' Proposed gaps were '+gaps.join(' and ')+'.'};
}

export async function trial(scenario,input){
  assert.ok(Object.hasOwn(scenarios,scenario),'Unsupported request');
  assert.deepEqual(input,keys[scenario]);
  const fixture=scenarios[scenario],db=new DatabaseSync(':memory:');
  try{
    const store=createProjectStore({projectId,...nodeDesignStorage(db)});
    const state={...hostedFixture(),boards:{},viewer:{}};
    const {revisionId:baseRevisionId}=store.initializeProject({actor,branch,operationId:'seed',state});
    const service=createProjectService({store,authorize:()=>({actor})});
    const request=new Request('https://fixture.example/mcp',{method:'POST',
      headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'apply_room_edit',
        arguments:{projectId,branch,roomId,baseRevisionId,operationId,...input}}})});
    const response=await (await handleProjectMcpRequest(request,service)).json();
    assert.equal(response.result?.isError,false);
    const result=response.result.structuredContent;
    const {displayMode,context,...receipt}=result;
    assert.deepEqual(receipt,store.receipt(operationId));
    const headRevisionId=store.listBranches().find(b=>b.name===branch).headRevisionId;
    const revision=store.getRevision(headRevisionId);
    assert.equal(result.saved,fixture.outcome==='saved');
    const expectedEdits=Object.entries(fixture.poses).map(([id,pose])=>({id,pose,type:'move_furniture'}));
    assert.deepEqual(result.clearances.map(g=>[...g.instanceIds,g.minimumMm,g.distanceMm]),fixture.gaps);
    if(result.saved){
      assert.deepEqual(revision.parentRevisionIds,[baseRevisionId]);
      assert.equal(revision.operationId,operationId);
      assert.deepEqual(revision.state.design.instances,state.design.instances.map(i=>({...i,...fixture.poses[i.id]})));
    }else{
      assert.equal(headRevisionId,baseRevisionId);
      assert.equal(revision.operationId,'seed');
      assert.deepEqual(revision.state.design.instances,state.design.instances);
    }
    return {baseRevisionId,headRevisionId,input,result,expectedEdits};
  }finally{db.close();}
}

export async function replay(scenario,input){
  return confirmation(await trial(scenario,input));
}
