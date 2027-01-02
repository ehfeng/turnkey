// Native MCP in disposable databases. Only the returned packet is model-facing.
import assert from 'node:assert/strict';
import {openFixture} from './fixture.mjs';
import {cases as surfaces} from './finish-cases.mjs';
import {cases as suite} from './cabinet-cases.mjs';
import {cases as objects} from './furniture-cases.mjs';
import * as insertion from './insert-piece.mjs';
import * as paint from './wall-paint.mjs';
import * as modules from './module-run.mjs';

export const cases={...surfaces,...suite,...objects,
  tight:{...suite.build,request:suite.build.request.replace('50 mm at the pantry','51 mm at the pantry')+
    ' If it won’t fit exactly, leave the room unchanged.',
    check:(before,after)=>assert.deepEqual(after,before)}};
export const sequence=['add','swap','paint','tweak','tight','build'];
export const arms=['full','compact','intent','fit'];
const place='{"type":"place_furniture","instance":{"id":"new id","assetRevision":"asset id","roomId":"room id","xMm":0,"yMm":0,"zMm":0,"yawDeg":0}}';
const native={
  paint:'remove_wall deletes openings. To change finishId atomically, use {type:"remove_wall",id}, {type:"add_wall", ...original wall fields with updated finishId}, then {type:"add_window", ...original window fields except kind} per affected window. Trim is retained if geometry and IDs match.',
  modules:'Remove via {"type":"remove_furniture","id":"id"}. Place via '+place,
  add:place,tweak:'{"type":"move_furniture","id":"id","pose":{"xMm":0,"yMm":0}} (omit unchanged pose fields)',
};
const intent={
  paint:paint.guide,modules:modules.guide,
  add:'Insert a catalog item on the floor in the +x gap with centers aligned and no rotation. {insert:{id:newId,assetRevision:assetId,after:id,gapMm:n,before:id,minEndGapMm:n}}',
  tweak:'Move toward a target, with minimum edge gaps. {move:id,to:targetId,mm:n,gaps:[[id,id,minimumMm],...]}',
};
const family=name=>['swap','build','tight'].includes(name)?'modules':name;

export function packet(arm,name,room,assets) {
  assert.ok(arms.includes(arm));
  const key=family(name);
  const guide=arm==='fit'&&key==='add'?insertion.guide:
    arm==='intent'||arm==='fit'?intent[key]:'Return {"edits":[...]} as one atomic batch. Edit forms: '+native[key];
  const instructions='One JSON object. Return {"blocked":true} if infeasible. Floor pieces centered, room-local mm, +x right. Choose fresh IDs for new items. '+guide;
  const {request,roomId}=cases[name];
  // The calling editor selects the tool family in every arm. Both compact
  // representations retain the same candidates. Restrict to this measured fixture.
  const catalog=key==='paint'?undefined:assets;
  let context={room,catalog};
  if(arm!=='full') {
    const {walls,openings,finishes,meshes,furniture}=room;
    if(key==='paint') context={roomId,walls,openings,finishes,meshes};
    else {
      assert.ok(catalog.every(a=>a.placementEnvelope?.support==='floor' &&
        a.placementEnvelope.minMm[0]===-a.widthMm/2 && a.placementEnvelope.maxMm[0]===a.widthMm/2));
      context={roomId,room:room.room,
        'pieces [id,asset,x,y,z,yaw]':furniture.map(i=>[i.id,i.assetRevision,i.xMm,i.yMm,i.zMm,i.yawDeg]),
        'catalog [id,name,width,depth,height]':catalog.map(a=>[a.id,a.name??null,a.widthMm,a.depthMm,a.heightMm])};
    }
  }
  return {request,instructions,...context};
}

export async function prepare(name) {
  const {setup,roomId}=cases[name],env=openFixture(':memory:','oak',setup);
  try {
    const revisionId=env.head();
    const [{state},room]=await Promise.all([env.call('get_project_revision',{revisionId}),
      env.call('get_room_context',{roomId,revisionId})]);
    assert.deepEqual(state,env.state());
    return {room,state,env,revisionId};
  } catch(e) {env.db.close();throw e;}
}

export async function nextPacket(arm,name) {
  const {room,state,env}=await prepare(name);
  try {return packet(arm,name,room,state.catalog.assets);} finally {env.db.close();}
}

// A client-side prototype. No natural language crosses the MCP boundary.
export function compile(arm,name,proposal,state) {
  const {roomId}=cases[name];
  if(proposal.blocked===true){
    assert.deepEqual(proposal,{blocked:true});
    return null;
  }
  if(arm==='full'||arm==='compact'){
    assert.deepEqual(proposal,{edits:proposal.edits});
    assert.ok(Array.isArray(proposal.edits)&&proposal.edits.length);
    return {name:'apply_project_edits',args:proposal};
  }
  if(name==='tweak'){
    const {move:id,to:targetId,mm:distanceMm,gaps}=proposal;
    assert.deepEqual(proposal,{move:id,to:targetId,mm:distanceMm,gaps});
    return {name:'apply_room_edit',args:{roomId,actions:[{type:'move_toward',id,targetId,distanceMm}],
      clearances:gaps.map(([a,b,minimumMm])=>({instanceIds:[a,b],minimumMm}))}};
  }
  assert.ok(['intent','fit'].includes(arm));
  if (name==='add')assert.ok(Object.hasOwn(proposal.insert,arm==='fit'?'widest':'assetRevision'));
  const helper={modules,paint,add:insertion}[family(name)];
  return {name:'apply_project_edits',args:{edits:helper.expand(state,roomId,proposal)}};
}

export async function replay({arm,scenario,proposal}) {
  const {room,state,env,revisionId}=await prepare(scenario);
  try {
    const input=packet(arm,scenario,room,state.catalog.assets);
    // UUIDs are assigned afresh on initialization. Use one consistent printable
    // ID in the offline token count. Never send it to MCP.
    if(arm==='full')input.room.revisionId='ae763fd9-4816-472b-ae62-b787c57f5a74';
    let command,passed=false,issue;
    try {
      command=compile(arm,scenario,proposal,state);
      if(command) {
        const r=await env.call(command.name,{...command.args,branch:'main',baseRevisionId:revisionId,
          ...(command.name==='apply_project_edits'?{expectedHeadRevisionId:revisionId}:{}),operationId:'mixed-test'});
        assert.equal(r.revisionId,env.head());
        assert.deepEqual(env.revision().parentRevisionIds,[revisionId]);
        if(command.name==='apply_room_edit'){
          assert.ok(r.saved);
          assert.deepEqual(r.clearances.map(c=>[c.minimumMm,c.distanceMm]),[[150,150],[150,150]]);
        }
      }
      assert.equal(!command,scenario==='tight');
      cases[scenario].check(state,env.state());
      passed=true;
    } catch(e) {issue=e.message.slice(0,180);}
    const saved=env.head()!==revisionId;
    if(!saved)assert.deepEqual(state,env.state());
    return {input,passed,saved,dispatched:!!command,issue};
  } finally {env.db.close();}
}
