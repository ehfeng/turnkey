import assert from 'node:assert/strict';
import test from 'node:test';
import {expectedInputs,inputCases} from './input-cases.mjs';
import {expectedHoldouts} from './spec-holdout.mjs';
import {commandPacket,legend,parseCommand} from './tiny-commands.mjs';
import {examples,fixture,study,tagged,tuples} from './tiny-study.mjs';

const context=await fixture(),answers={...expectedInputs,...expectedHoldouts};
const submit=(obj,mode='tagged',room=context)=>parseCommand(JSON.stringify(obj),mode,room);

test('all seven layouts reproduce the complete ordered edits including the failed minimum',()=>{
  for(const [name,example] of Object.entries(examples)){
    const expected=answers[name];
    assert.deepEqual(submit(example,'tiny'),expected);
    assert.deepEqual(submit(tagged(example)),expected);
    assert.deepEqual(submit(tuples(expected),'tuples'),expected);
  }
  assert.equal(submit(tagged(examples.blocked)).clearances[1].minimumMm,1251);
});

test('the host supplies the same legend independently of wording and furniture order',()=>{
  const {request}=inputCases.aisles;
  const changed={...context,furniture:context.furniture.toReversed()};
  const packet=commandPacket(context,request,'tagged');
  assert.equal(packet.request,request);
  assert.equal(packet.context,context);
  assert.equal(packet.instructions,commandPacket(changed,'A different request','tagged').instructions);
  assert.match(packet.instructions,/"@z"/);
  assert.match(packet.instructions,/i=sideboard/);
  assert.deepEqual(submit(tagged(examples.aisles),'tagged',changed),answers.aisles);
  const other={...context,room:{...context.room,id:'loft',levelId:'attic'},
    furniture:['Desk','door','Blue-rug','stool-23'].map(id=>({id}))};
  assert.deepEqual(Object.fromEntries(legend(other)),{d:'Desk',o:'door',b:'Blue-rug',s:'stool-23'});
  const decoded=submit({do:['sd',200,'@b',45],gaps:['sd',100,'bo',250]},'tagged',other);
  assert.equal(decoded.actions[0].targetId,'Desk');
  assert.deepEqual(decoded.clearances[1].instanceIds,['Blue-rug','door']);
  for(const ids of [['D','d'],['11','12'],['A-1','A-2']])
    assert.throws(()=>commandPacket({...other,furniture:ids.map(id=>({id}))},request,'tagged'));
});

test('tagged commands reject every one-character deletion from a move, turn or guard code',()=>{
  let probes=0;
  for(const example of Object.values(examples)){
    for(const field of ['do','gaps'])for(let i=0;i<example[field].length;i+=2){
      for(const keep of [0,1]){
        const value=structuredClone(tagged(example));
        value[field][i]=value[field][i][keep];
        assert.throws(()=>submit(value));
        probes++;
      }
    }
  }
  assert.equal(probes,70);
  const [baseline,tiny,explicit]=study(context);
  assert.deepEqual([baseline.accepted,tiny.accepted,explicit.accepted],[28,28,0]);
  assert.equal(explicit.swapped,14,'Shorthand cannot detect a valid reversed direction');
});

test('reject malformed codes, non-integer units, duplicate or missing guards, stale rooms and scope overrides',()=>{
  const wire=tagged(examples.arrange);
  for(const code of ['St','ST','st1','1t','st ','ts\n','xy','@S','@0','@x','@st','s','ss',1,null,{}])
    assert.throws(()=>submit({...wire,do:[code,120]}));
  for(const patch of [{do:[]},{do:['st',1,'@b']},{do:['st',-5]},{do:['st','25']},{do:['@s',0]},
    {do:['@b',1.5]},{do:Array(17).fill(['st',10]).flat()},{gaps:['st',500]},{gaps:['st',500,'ts',100]},
    {gaps:['ss',1,'cb',1]},{gaps:['st',-1,'bc',1]},{gaps:['st',1,'bc',1.25]},{gaps:['st',0,'@b',1]},
    {operationId:'other'},{save:true},{branch:'other'},{projectId:'other'},{baseRevisionId:'stale'}])
    assert.throws(()=>submit({...wire,...patch}));
  for(const patch of [{canEdit:false},{stale:true},{headRevisionId:'stale'},{revisionId:null},{units:'cm'},
    {scope:'source_inputs'},{incomplete:true},{truncated:true},{omitted:{furniture:1}}]){
    const room={...context,...patch};
    assert.throws(()=>commandPacket(room,'request','tagged'));
    assert.throws(()=>submit(wire,'tagged',room));
  }
  assert.throws(()=>parseCommand('{"do":[],"do":["@s",90],"gaps":["st",10,"bc",20]}','tagged',context));
  assert.throws(()=>parseCommand('move sofa','tagged',context));
});
