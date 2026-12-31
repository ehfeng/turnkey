import assert from 'node:assert/strict';
import test from 'node:test';
import {roomEditContext} from '../../../server/room-edit-context.mjs';
import {branch,roomId} from './complex-fixture.mjs';
import {hostedFixture} from './hosted-fixture.mjs';
import {expectedInputs,inputCases} from './input-cases.mjs';
import {intro,parseEdit} from './input-variants.mjs';

const context=await roomEditContext({
  projectId:'fixture',listBranches:()=>[{name:branch,headRevisionId:'head'}],
  getRevision:()=>({state:hostedFixture()}),relatedDecisions:()=>[],
},{branch,roomId},{writer:true,names:new Set(['apply_project_edits'])});

test('the two independent factors change only the room or command instructions',()=>{
  const {request}=inputCases.corner;
  const baseline=intro(context,request,'full','json');
  assert.deepEqual(baseline.context,context);
  for (const command of ['json','short','indexed']) {
    const full=intro(context,request,'full',command);
    const compact=intro(context,request,'compact',command);
    assert.deepEqual(full.context,baseline.context);
    assert.deepEqual(compact.context,intro(context,request,'compact','json').context);
    assert.equal(full.instructions,compact.instructions);
    for (const packet of [full,compact]) {
      assert.deepEqual(Object.keys(packet),['request','context','instructions']);
      assert.equal(packet.request,request);
      assert.deepEqual(JSON.parse(JSON.stringify(packet)),packet);
    }
  }
});

test('compact context retains poses, dimensions, selection, constraints, decisions and unchecked facts',()=>{
  const source=structuredClone(context);
  Object.assign(source.room,{originMm:[300,200],yawDeg:20});
  Object.assign(source.furniture[2],{name:'Reading bench',yawDeg:-45});
  source.selection={instanceId:'bench'};
  source.constraints=[{id:'space',instanceIds:['bench','chair'],minimumMm:950}];
  source.relatedDecisions=[{id:'note',summary:'Keep the chair close to the bench.'}];
  source.recordedDecisions=[{id:'color',choice:'blue'}];
  const packet=intro(source,'','compact','short').context;
  assert.ok(JSON.stringify(packet).length<JSON.stringify(source).length);
  assert.match(packet.units,/mm.*degrees.*room-local.*level-local/);
  for (const key of ['canEdit','selection','constraints','relatedDecisions','recordedDecisions','unchecked','openings'])
    assert.deepEqual(packet[key],source[key]);
  const {levelId,id,...room}=source.room;
  assert.deepEqual(packet.room,room);
  assert.deepEqual(packet.furniture,source.furniture.map(item=>[
    item.id,item.xMm,item.yMm,item.zMm,item.yawDeg,item.widthMm,item.depthMm,item.heightMm,
    ...(item.name!==item.id?[item.name]:[]),
  ]));
  assert.deepEqual(packet.walls,source.walls.map(w=>[w.id,w.startMm,w.endMm,w.heightMm,w.thicknessMm]));
  for (const key of ['revisionId','projectId','branch','editPath']) assert.ok(!Object.hasOwn(packet,key));
});

test('incomplete, stale or ambiguous rooms never become usable shortcuts',()=>{
  const duplicate=[...context.furniture,context.furniture[0]];
  for (const change of [{truncated:true},{omitted:{constraints:1}},{incomplete:true},{stale:true},
    {canEdit:false},{constraints:undefined},{relatedDecisions:null},{scope:'source_inputs'},{furniture:duplicate}]) {
    const bad={...context,...change};
    for (const mode of ['full','compact']) assert.throws(()=>intro(bad,'',mode,'short'));
    assert.throws(()=>parseEdit('r 1 90, g 1 2','indexed',bad));
  }
  for (const change of [{bounds:{}},{placementEnvelope:'unknown'},{widthMm:null},{yawDeg:undefined}]) {
    const bad=structuredClone(context);
    Object.assign(bad.furniture[0],change);
    assert.throws(()=>intro(bad,'','compact','short'));
  }
  assert.throws(()=>intro(context,'','brief','short'));
  assert.throws(()=>intro(context,'','full','other'));
  assert.throws(()=>parseEdit('[]','other',context));
});

test('all three command formats normalize to the exact ordered actions and guards for each case',()=>{
  const commands={
    arrange:['toward sofa table 450, turn bench +90, toward chair bench 600, gap sofa table 1250, gap bench chair 1800',
      't 1 2 45cm, r 3 +90, t 4 3 60cm, g 1 2 1.25m, g 3 4 1.8m'],
    aisles:['toward bench sofa 1200, turn sideboard 90, toward chair table 900, gap bench sofa 2100, gap chair table 2400',
      't 3 1 1.2m,r 5 90,t 4 2 900mm,g 3 1 2.1m,g 4 2 240cm'],
    corner:['toward sofa chair 1500, toward table chair 1000, turn chair -90, gap sofa table 800, gap table chair 2300',
      't 1 4 1.5m,t 2 4 100cm,r 4 -90,g 1 2 80cm,g 2 4 2.3m'],
  };
  for (const [name,expected] of Object.entries(expectedInputs)) {
    const [short,indexed]=commands[name];
    for (const [mode,raw] of Object.entries({json:JSON.stringify(expected),short,indexed}))
      assert.deepEqual(parseEdit(raw,mode,context),expected);
  }
});

test('signed translations, away, explicit zero and omitted minima remain distinct',()=>{
  const expected={actions:[{type:'move_by',id:'chair',dxMm:-29,dyMm:50},
    {type:'move_away',id:'chair',targetId:'table',distanceMm:700}],
  clearances:[{instanceIds:['chair','table']},{instanceIds:['sofa','bench'],minimumMm:0}]};
  assert.deepEqual(parseEdit('by chair -29 +50,away chair table 700,gap chair table,gap sofa bench 0','short',context),expected);
  assert.deepEqual(parseEdit('b 4 -0.029m +5cm,a 4 2 0.7m,g 4 2,g 1 3 0mm','indexed',context),expected);
  assert.throws(()=>parseEdit('r 1 90, g 1 2','indexed'));
});

test('reject malformed references, mixed grammar, wrong units and fractional mm',()=>{
  for (const command of ['turn sofa','turn sofa 0','turn other 90','turn sofa 90 extra','turn sofa 2.5',
    'by sofa 0 0','toward sofa sofa 20','toward sofa table -5','toward sofa table 45cm','turn sofa 90,'])
    assert.throws(()=>parseEdit(command+', gap sofa table','short',context),command);
  for (const command of ['turn sofa 90','gap sofa table,turn sofa 90','turn sofa 90,gap sofa sofa',
    'turn sofa 90,gap sofa unknown','turn sofa 90,gap table sofa -1','turn sofa 90,gap sofa table 1000000001'])
    assert.throws(()=>parseEdit(command,'short',context),command);
  for (const command of ['t 0 2 5cm','t 1 6 50mm','t 1 01 5cm','t 1 chair 5cm','t 1 2 50',
    't 1 2 0.1mm','t 1 2 1.25cm','t 1 2 0.0001m','t 1 2 3ft','t 1 2 1e2cm','t 1 2 5 cm',
    'r 1 90mm','t 1 1 1m','toward 1 2 10cm','r 1 90,g 1 2 20'])
    assert.throws(()=>parseEdit(command+',g 1 2','indexed',context),command);
});

test('JSON cannot add host fields, bypass action validation or omit clearance checks',()=>{
  const valid=expectedInputs.arrange;
  for (const patch of [{branch:'other'},{save:true},{clearances:[]},{actions:[]},
    {clearances:[{instanceIds:['sofa','table'],minimumMm:null}]},
    {actions:[{...valid.actions[0],save:true}]},{actions:[{...valid.actions[0],distanceMm:0.1}]},
    {actions:[{...valid.actions[0],targetId:'unknown'}]},{actions:[{type:'move_by',id:'chair'}]}])
    assert.throws(()=>parseEdit(JSON.stringify({...valid,...patch}),'json',context));
});
