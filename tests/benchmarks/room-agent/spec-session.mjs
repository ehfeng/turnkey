// Prototype client for a warm native room. Work from a private revision copy.
// Compiling a request never grants permission to save or marks an edit checked.
import assert from 'node:assert/strict';
import {isDeepStrictEqual as same} from 'node:util';
import {evaluateTypedBatch,furnitureEditTypes} from '../../../server/project-edits.mjs';
import {checkRoomClearances,planRoomEdit,roomBatch} from '../../../server/room-edits.mjs';
import {compileProposal} from './spec-parse.mjs';
import {parseEdit} from './input-variants.mjs';

const types=new Map(Object.entries(furnitureEditTypes));

function localCheck(base,context,input) {
  const {projectId,branch,revisionId:baseRevisionId,roomId}=context;
  const scope={branch,baseRevisionId};
  return planRoomEdit(projectId,{...scope,roomId,...input},{base,
    evaluate:edits=>evaluateTypedBatch(types,base.state,{...scope,edits},projectId)}).result;
}

function passes(result) {
  return result.status==='pass' && result.truncated===false && result.schemaVersion===1 &&
    result.units==='mm' && result.scope==='native_static_geometry' &&
    result.issues?.length===0 && result.warnings?.length===0 && result.counts?.issues===0 &&
    result.counts?.warnings===0 && result.clearances.length===2 &&
    result.clearances.every(g=>g.status==='measured'&&Number.isFinite(g.distanceMm)&&g.met===true);
}

// The agent receives the original prompt and room, never the compiler output.
// The UI may show a checked preview before agreement, but only a matching,
// guarded edit can reach the caller's explicitly provided save operation.
export async function runProposal({revision,context,request,agent,evaluate,save,display,
  isCurrent,operationId,mark=()=>{}}) {
  const {projectId,branch,roomId,revisionId:baseRevisionId}=context;
  const scope={projectId,branch,baseRevisionId};
  assert.equal(revision.id,baseRevisionId);
  assert.equal(revision.projectId,projectId);
  assert.ok(context.canEdit&&!context.stale&&!context.incomplete&&!context.truncated&&
    (!context.headRevisionId||context.headRevisionId===baseRevisionId)&&isCurrent()===true);
  let painted=false,writing=false;
  const decline=async(reason,checked)=>{
    if(painted){
      painted=false;
      await display.rollback();
    }
    return {status:reason,saved:false,clearances:checked?.clearances??[]};
  };
  // Observe a failed or cancelled participant even if a host error arrives first.
  const review=Promise.resolve(agent).then(value=>({value}),error=>({error}));
  async function reviewed(){
    const {value,error}=await review;
    if(error)throw error;
    return value===null?null:parseEdit(value,'short',context);
  }
  try{
    const compiled=compileProposal(context,request);
    mark('compiled',!!compiled);
    const input=compiled??await reviewed();
    if(!input)return decline('clarify');
    if(isCurrent()!==true)return decline('stale');
    const {edits,queries}=roomBatch(revision.state,{...input,roomId});
    const local=compiled&&localCheck(revision,context,input);
    mark('local',local?.status);
    // Start the real read-only check in parallel with speculative presentation.
    // Await both before displaying a result so a late paint cannot replace it.
    const preflight=Promise.resolve().then(()=>evaluate(structuredClone({...scope,edits,queries})));
    const propose=async()=>{
      if(local&&passes(local)&&same(local.edits,edits)){
        painted=true;
        await display.speculate(structuredClone({context,edits}));
      }
    };
    const [remote,drawing]=await Promise.allSettled([preflight,propose()]);
    for(const r of [remote,drawing])if(r.status==='rejected')throw r.reason;
    const result=remote.value;
    if(isCurrent()!==true)return decline('stale');
    for(const [key,value] of Object.entries(scope))assert.equal(result[key],value);
    assert.deepEqual(result.results.map(r=>r.query),queries);
    assert.deepEqual(result.affectedObjectIds.toSorted(),edits.map(e=>e.id).toSorted());
    const checked=checkRoomClearances(result,input.clearances);
    if(!passes(checked))return decline(checked.status==='pass'?'incomplete':checked.status,checked);
    if(local&&(!passes(local)||!same(local.clearances.map(g=>g.distanceMm),checked.clearances.map(g=>g.distanceMm))))
      return decline('mismatch');
    const preview={...checked,...scope,roomId,edits,context,saved:false,displayMode:'preview'};
    painted=true;
    await display.push(structuredClone(preview));
    if(compiled&&!same(input,await reviewed()))return decline('disagreement');
    if(isCurrent()!==true)return decline('stale');
    if(!save)return preview;
    assert.ok(operationId&&branch!=='main');
    writing=true;
    const receipt=await save(structuredClone({...scope,edits,operationId,expectedHeadRevisionId:baseRevisionId}));
    assert.equal(receipt.projectId,projectId);
    assert.equal(receipt.branch,branch);
    assert.ok(receipt.revisionId&&receipt.revisionId!==baseRevisionId&&receipt.revisionId===receipt.headRevisionId);
    assert.deepEqual(receipt.affectedObjectIds.toSorted(),edits.map(e=>e.id).toSorted());
    // Late acknowledgements cannot overwrite a newer user intent.
    if(isCurrent()!==true)return {status:'superseded',receipt};
    const furniture=context.furniture.map(f=>({...f,...edits.find(e=>e.id===f.id)?.pose}));
    const saved={...preview,...receipt,saved:true,displayMode:'saved',
      context:{...context,revisionId:receipt.revisionId,furniture}};
    await display.confirm(structuredClone(saved));
    return saved;
  }catch(error){
    // After a write starts the outcome can be uncertain. Do not show a
    // successful save, retry with a new ID, or claim nothing changed.
    if(!writing)await decline('error');
    throw error;
  }
}
