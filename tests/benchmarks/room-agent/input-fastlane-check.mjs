import assert from 'node:assert/strict';
import test from 'node:test';
import {preloadRoomEdit} from 'turnkey/room-edit-session';
import {roomEditContext} from '../../../server/room-edit-context.mjs';
import {branch,roomId} from './complex-fixture.mjs';
import {openFixture} from './fixture.mjs';
import {hostedFixture} from './hosted-fixture.mjs';
import {inputCases} from './input-cases.mjs';
import {fastPreview} from './input-fastlane.mjs';

const context=await roomEditContext({
  projectId:'fixture',listBranches:()=>[{name:branch,headRevisionId:'head'}],
  getRevision:()=>({state:hostedFixture()}),relatedDecisions:()=>[],
},{branch,roomId},{writer:true,names:new Set(['apply_project_edits'])});
const optIn={enabled:true};
const simple='Move sofa 450 mm toward table';
const guarded=simple+', keeping at least 1250 mm clear.';

test('only opt-in and exact single commands yield preview arguments',()=>{
  assert.equal(fastPreview(context,guarded),null);
  assert.equal(fastPreview(context,guarded,{enabled:'yes'}),null);
  const actions=[{type:'move_toward',id:'sofa',targetId:'table',distanceMm:450}];
  const instanceIds=['sofa','table'];
  assert.deepEqual(fastPreview(context,simple,optIn),{actions,clearances:[{instanceIds}]});
  assert.deepEqual(fastPreview(context,guarded,optIn),{actions,clearances:[{instanceIds,minimumMm:1250}]});
});

test('defer all multi-edit, conditional save and ambiguous requests to the agent',()=>{
  for (const {request} of Object.values(inputCases)) assert.equal(fastPreview(context,request,optIn),null);
  for (const request of [
    'Do not '+simple,simple+' and save',simple+', turn bench 90',simple+'\nSave',guarded+' Unless the chair moves.',
    simple+' if it fits',simple+', keeping at least 2 m clear.',simple+'?',simple+' or chair',simple+'\n',
    'Move Sofa 450 mm toward table','Move sofa 450 mm toward sofa','Move couch 1 mm toward table',
    'Move sofa 450 mm toward it','Move sofa 450 mm to the right','Move sofa 45 cm toward table',
    ...['-1','0','1.2','1e2','0450','3000','10000000000'].map(n=>simple.replace('450',n)),
  ]) assert.equal(fastPreview(context,request,optIn),null,request);
});

test('decline stale, unauthorized, unsupported and ambiguous context',()=>{
  for (const patch of [{schemaVersion:2},{stale:true},{revisionId:null},{headRevisionId:'moved'},{canEdit:false},
    {incomplete:true},{truncated:true},{omitted:{furniture:1}},{scope:'source_inputs'},{editPath:'working_copy'},
    {coordinates:{furniture:'level-local'}},{units:'inches'},{unchecked:['meshes']},{selection:{instanceId:'chair'}},
    {constraints:[{}]},{relatedDecisions:[{}]},{recordedDecisions:[{}]},{openings:[{}]}])
    assert.equal(fastPreview({...context,...patch},guarded,optIn),null,JSON.stringify(patch));
  for (const patch of [{id:'table'},{name:' TABLE '},{placementEnvelope:'unknown'},{widthMm:null},{support:'wall'},{offsetMm:[1,2]}]) {
    const bad=structuredClone(context);
    Object.assign(bad.furniture[0],patch);
    assert.equal(fastPreview(bad,guarded,optIn),null,JSON.stringify(patch));
  }
});

test('independent native fixture honors inclusive minima and never saves',async t=>{
  const env=openFixture(':memory:');
  t.after(()=>env.db.close());
  const head=env.head(), calls=[];
  const room=await preloadRoomEdit((tool,args)=>{
    calls.push(tool);
    return env.call(tool,args);
  },{projectId:env.projectId,branch,roomId:env.roomId});
  for (const minimum of [undefined,1200,1201]) {
    const request='Move oak-bench 200 mm toward elm-bench'+(minimum?', keeping at least '+minimum+' mm clear.':'.');
    const preview=await room.evaluate(fastPreview(room.context,request,optIn));
    assert.equal(preview.status,minimum===1201?'blocked':'pass');
    assert.equal(preview.displayMode,minimum===1201?'unchanged':'preview');
    assert.equal(preview.clearances[0].distanceMm,1200);
    assert.equal(preview.saved,false);
    assert.equal(env.head(),head);
  }
  assert.deepEqual(calls,['get_room_edit_context',...Array(3).fill('evaluate_room_edit')]);
});

test('time local routing on a warm context, excluding network and drawing',t=>{
  for (const request of [guarded,inputCases.corner.request]) {
    const durations=[];
    let matches=0;
    for (let i=0;i<21;i++) {
      const start=performance.now();
      for (let j=0;j<1000;j++) if (fastPreview(context,request,optIn)) matches++;
      durations.push(performance.now()-start);
    }
    const us=durations.sort((a,b)=>a-b)[10];
    t.diagnostic(`${matches}/21000 matched. Median batch mean ${us.toFixed(3)} µs/request.`);
  }
});
