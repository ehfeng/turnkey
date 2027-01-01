import assert from 'node:assert/strict';
import test from 'node:test';
import {roomEditContext} from '../../../server/room-edit-context.mjs';
import {hostedFixture} from './hosted-fixture.mjs';
import {inputCases,expectedInputs} from './input-cases.mjs';
import {compileProposal} from './spec-parse.mjs';
import {holdouts,expectedHoldouts} from './spec-holdout.mjs';
import {specCases} from './spec-cases.mjs';

function context(state,roomId){
  return roomEditContext({
    projectId:'mock-home',listBranches:()=>[{name:'study',headRevisionId:'r1'}],
    getRevision:()=>({state}),relatedDecisions:()=>[],
  },{branch:'study',roomId},{writer:true,names:new Set(['apply_project_edits'])});
}

const roomId='loft';
const room=await context({
  model:{rooms:[{id:roomId,levelId:'upper',polygonMm:[[0,0],[5000,0],[5000,4000],[0,4000]]}]},
  design:{instances:['ash-stool','desk','lamp','cart'].map((id,i)=>({
    roomId,id,assetRevision:'block',xMm:i%2?3000:1000,yMm:i<2?1000:3000,zMm:0,yawDeg:0,
  }))},
  catalog:{assets:[{id:'block',widthMm:600,depthMm:400,heightMm:500,
    placementEnvelope:{support:'floor',minMm:[-300,-200,0],maxMm:[300,200,500]}}]},
},roomId);
const request='Shift ash-stool 0.305m towards desk and rotate lamp by -45 degrees. '+
  'Save both together only if the gap between the ash-stool and the desk is at least 75.2 cm and the lamp-cart gap is at least 1 m.';
const expected={
  actions:[{type:'move_toward',id:'ash-stool',targetId:'desk',distanceMm:305},{type:'rotate_by',id:'lamp',degrees:-45}],
  clearances:[{instanceIds:['ash-stool','desk'],minimumMm:752},{instanceIds:['lamp','cart'],minimumMm:1000}],
};

test('a different room, hyphenated ID and mixed units compile without changing the context or specifying a save',()=>{
  const before=structuredClone(room);
  assert.deepEqual(compileProposal(room,request),expected);
  assert.deepEqual(room,before);
});

test('all three historical requests produce their exact ordered actions and guards',async()=>{
  const sunroom=await context(hostedFixture(),'sunroom');
  for(const [name,trial] of Object.entries(inputCases))
    assert.deepEqual(compileProposal(sunroom,trial.request),expectedInputs[name]);
});

test('independent cases including the missed minimum compile exactly, paraphrases defer',async()=>{
  const sunroom=await context(hostedFixture(),'sunroom');
  for(const [name,trial] of Object.entries(holdouts))
    assert.deepEqual(compileProposal(sunroom,trial.request),expectedHoldouts[name]);
  for(const name of ['casual','conversational'])
    assert.equal(compileProposal(sunroom,specCases[name].request),null);
});

test('a four-piece edit retains both guards even when a minimum cannot be met',()=>{
  const four=request.replace(' and rotate',', turn desk +30 degrees, move cart 120mm toward lamp, and rotate')
    .replace('both','all four').replace('1 m.', '9 m.');
  const proposal=compileProposal(room,four);
  assert.deepEqual(proposal.actions.map(a=>a.id),['ash-stool','desk','cart','lamp']);
  assert.equal(proposal.clearances[1].minimumMm,9000);
});

test('defer the whole instruction on ambiguity, additional conditions or imprecise values',()=>{
  const edits=[
    ['ash-stool','it'],['desk','missing'],['lamp by','ash-stool by'],['lamp by','Lamp by'],
    ['-45','45'],['-45','+0'],['-45','-360'],['-45','-45.2'],['towards','away from'],
    ['0.305m','0.3055m'],['0.305m','2 m'],['0.305m','0 mm'],['0.305m','-2cm'],['0.305m','1e2mm'],
    ['0.305m','5 in'],['75.2 cm','75.25 cm'],['75.2 cm','1000001 m'],['at least','above'],
    ['Save both','Save all three'],['Save','Do not save'],['only if','unless'],
    ['and the lamp-cart','or the lamp-cart'],['lamp-cart','desk–ash-stool'],['lamp-cart','lamp-lamp'],
    [' and rotate lamp by -45 degrees',' and move desk 1 cm toward lamp'],
  ];
  for(const bad of [null,'',request.repeat(8),'Never '+request,request+' Except if blocked.',
    request+' Report both proposed gaps in that order unless I object.',request.split(' and the lamp-cart')[0]+'.',
    ...edits.map(([a,b])=>request.replace(a,b))])assert.equal(compileProposal(room,bad),null,String(bad));
});

test('incomplete, ambiguous, stale and unsupported room data cannot produce proposals',()=>{
  const patches=[{headRevisionId:'r2'},{revisionId:null},{canEdit:false},{stale:true},{scope:'source_inputs'},
    {editPath:'working_copy'},{selection:{instanceId:'lamp'}},{constraints:[{}]},{relatedDecisions:[{}]},
    {recordedDecisions:[{}]},{openings:[{}]},{unchecked:['meshes']},{units:'cm'},{incomplete:true},
    {truncated:true},{omitted:{furniture:1}},{room:{...room.room,id:'wrong'}}];
  for(const patch of patches)assert.equal(compileProposal({...room,...patch},request),null,JSON.stringify(patch));
  for(const patch of [{name:' DESK '},{id:'desk'},{bounds:{}},{placementEnvelope:'unknown'},{widthMm:0},
    {support:'wall'},{offsetMm:[2,5]},{supportInstanceId:'cart'},{xMm:NaN}]){
    const invalid=structuredClone(room);
    Object.assign(invalid.furniture[0],patch);
    assert.equal(compileProposal(invalid,request),null,JSON.stringify(patch));
  }
});
