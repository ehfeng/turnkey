import assert from 'node:assert/strict';
import test from 'node:test';
import {roomEditContext} from '../../../server/room-edit-context.mjs';
import {hostedFixture} from './hosted-fixture.mjs';
import {expectedInputs,inputCases} from './input-cases.mjs';
import {expectedHoldouts,holdouts} from './spec-holdout.mjs';
import {commandPacket,commandSchemas,parseCommand} from './save-commands.mjs';

const room=await roomEditContext({
  projectId:'synthetic',listBranches:()=>[{name:'trial',headRevisionId:'seed'}],
  getRevision:()=>({state:hostedFixture()}),relatedDecisions:()=>[],
},{branch:'trial',roomId:'sunroom'},{writer:true,names:new Set(['apply_project_edits'])});
const modes=['verbose','compact','tuples'];
const cases={...inputCases,...holdouts},keys={...expectedInputs,...expectedHoldouts};
function encode({actions,clearances},mode){
  if(mode==='verbose')return {actions,clearances};
  const tuples=mode==='tuples';
  return {
    do:actions.map(({type,id,targetId,distanceMm,degrees})=>type==='move_toward'
      ?tuples?[id,targetId,distanceMm]:{move:id,to:targetId,mm:distanceMm}
      :tuples?[id,degrees]:{turn:id,deg:degrees}),
    gaps:clearances.map(({instanceIds:[a,b],minimumMm})=>tuples?[a,b,minimumMm]:{a,b,min:minimumMm}),
  };
}

test('same full context, request and finish protocol without scope fields or answers',()=>{
  const {request}=cases.corner;
  for(const mode of modes){
    const packet=commandPacket(room,request,mode);
    assert.deepEqual(Object.keys(packet),['request','context','instructions']);
    assert.equal(packet.context,room);
    assert.equal(packet.request,request);
    assert.doesNotMatch(packet.instructions,/sofa|table|chair|bench|sideboard|1500|2300/);
    assert.match(packet.instructions,/Then run finish with one quoted sentence giving outcome and both gaps, with mm after each\.$/);
    assert.equal(commandSchemas[mode].type,'object');
    assert.equal(commandSchemas[mode].additionalProperties,false);
  }
});

test('three wire forms map to the same ordered actions and two exact guards, including the blocked edit',()=>{
  for(const [name,key] of Object.entries(keys)){
    if(!key)continue;
    for(const mode of modes){
      const wire=JSON.stringify(encode(key,mode));
      assert.deepEqual(parseCommand(wire,mode,room),key,name+' '+mode);
      for(const other of modes)if(other!==mode)assert.throws(()=>parseCommand(wire,other,room));
    }
  }
});

test('reject stale rooms, invalid references, malformed units, dropped guards and host overrides',()=>{
  for(const mode of modes){
    const valid=encode(keys.arrange,mode);
    for(const patch of [{canEdit:false},{stale:true},{headRevisionId:'moved'},{revisionId:''},{units:'cm'},{truncated:true}]){
      const bad={...room,...patch};
      assert.throws(()=>commandPacket(bad,cases.arrange.request,mode));
      assert.throws(()=>parseCommand(JSON.stringify(valid),mode,bad));
    }
    for(const patch of [{save:true},{branch:'other'},{operationId:'retry'},{projectId:'other'},{baseRevisionId:'other'}])
      assert.throws(()=>parseCommand(JSON.stringify({...valid,...patch}),mode,room));
    for(const mutate of [x=>x.actions[0].id='unknown',x=>x.actions[0].targetId='sofa',
      x=>x.actions[0].distanceMm=0,x=>x.actions[1].degrees='90',x=>x.actions[1].degrees=0,
      x=>x.clearances.pop(),x=>x.clearances[1].instanceIds=['table','sofa'],
      x=>x.clearances[0].minimumMm=-1,x=>x.clearances[0].minimumMm=1.25,x=>delete x.clearances[0].minimumMm]){
      const key=structuredClone(keys.arrange);
      mutate(key);
      assert.throws(()=>parseCommand(JSON.stringify(encode(key,mode)),mode,room));
    }
  }
  assert.throws(()=>parseCommand('move sofa','compact',room));
  assert.throws(()=>commandPacket(room,'','unknown'));
});

test('reject mixed action forms and extra tuple positions or object properties',()=>{
  const compact=encode(keys.corner,'compact'),tuples=encode(keys.corner,'tuples');
  for(const action of [tuples.do[0],{...compact.do[0],turn:'chair',deg:90},{...compact.do[0],save:true}])
    assert.throws(()=>parseCommand(JSON.stringify({...compact,do:[action]}),'compact',room));
  for(const action of [compact.do[0],['sofa'],['sofa','table'],['sofa','table',100,'save']])
    assert.throws(()=>parseCommand(JSON.stringify({...tuples,do:[action]}),'tuples',room));
  for(const gap of [['sofa','table'],['sofa','table',800,'extra'],compact.gaps[0]])
    assert.throws(()=>parseCommand(JSON.stringify({...tuples,gaps:[gap,tuples.gaps[1]]}),'tuples',room));
});
