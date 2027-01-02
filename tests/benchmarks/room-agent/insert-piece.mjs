// Benchmark only. The same pinned native state is used here and for the MCP save.
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {applyModelOperations} from '../../../shared/project-model.mjs';
import {validPlacementEnvelope} from '../../../shared/placement-geometry.mjs';

export const guide='Insert the widest fitting item by exact catalog name, aligned on +x with no rotation. {insert:{id:newId,widest:name,after:id,gapMm:n,before:id,minEndGapMm:n}}';

function requireInsert(ok,message) {
  if (!ok) throw new Error('Invalid insert: '+message);
}

function fields(obj,keys) {
  requireInsert(obj && typeof obj==='object' && !Array.isArray(obj) &&
    Object.keys(obj).length===keys.length && keys.every(k=>Object.hasOwn(obj,k)),
    'expected '+keys.join(', '));
}

function box(asset) {
  const e=asset?.placementEnvelope;
  requireInsert(validPlacementEnvelope(e) && e.support==='floor' && !e.solids &&
    e.minMm[2]===0 && e.maxMm[2]===asset.heightMm &&
    e.minMm[0]===-asset.widthMm/2 && e.maxMm[0]===asset.widthMm/2 &&
    e.minMm[1]===-asset.depthMm/2 && e.maxMm[1]===asset.depthMm/2,
    'expected a centered measured floor box');
  return asset;
}

export function expand(state,roomId,command) {
  fields(command,['insert']);
  const {insert}=command,choose=Object.hasOwn(insert??{},'widest');
  const selector=choose?'widest':'assetRevision';
  fields(insert,['id',selector,'after','gapMm','before','minEndGapMm']);
  const {id,after,before,gapMm,minEndGapMm}=insert;
  requireInsert([id,after,before,insert[selector]].every(s=>typeof s==='string' && s.trim() && s.length<=1024),
    'expected nonempty identifiers and selector');
  requireInsert([gapMm,minEndGapMm].every(n=>Number.isSafeInteger(n) && n>=0),'expected nonnegative whole mm gaps');
  const room=state.model.rooms.find(r=>r.id===roomId);
  requireInsert(room?.polygonMm && state.model.placementValidationVersion===1,'expected strict measured room');
  requireInsert(!state.model.openings.some(o=>state.model.walls.some(w=>w.id===o.wallId && w.roomIds.includes(roomId))),
    'opening clearances unsupported');
  const {assets}=state.catalog,{instances}=state.design;
  const catalog=new Map(assets.map(a=>[a.id,a])),placed=new Map(instances.map(i=>[i.id,i]));
  requireInsert(catalog.size===assets.length && placed.size===instances.length && !placed.has(id),'expected unique IDs');
  const [left,right]=[placed.get(after),placed.get(before)];
  requireInsert(after!==before && [left,right].every(i=>i?.roomId===roomId && i.zMm===0 &&
    i.yawDeg===0 && !i.wallMount && !i.supportInstanceId) && left.yMm===right.yMm,
    'expected two unrotated, aligned floor anchors in this room');
  const start=left.xMm+box(catalog.get(left.assetRevision)).widthMm/2+gapMm;
  const maxWidth=right.xMm-box(catalog.get(right.assetRevision)).widthMm/2-minEndGapMm-start;
  requireInsert(maxWidth>0,'no space between anchors in +x order with these gaps');
  const choices=choose?assets.filter(a=>a.name===insert.widest):[catalog.get(insert.assetRevision)];
  requireInsert(choices.length && choices[0],'unknown catalog entry');
  const candidates=choices.map(box).sort((a,b)=>b.widthMm-a.widthMm);
  let selected;
  for(const asset of candidates) {
    if(asset.widthMm>maxWidth) {
      requireInsert(choose,'asset too wide, maximum width is '+maxWidth+' mm');
      continue;
    }
    if(selected && selected.widthMm>asset.widthMm) break;
    const instance={id,assetRevision:asset.id,roomId,xMm:start+asset.widthMm/2,yMm:left.yMm,zMm:0,yawDeg:0};
    const edits=[{type:'place_furniture',instance}];
    // A width match can still collide or cross the room boundary due to depth.
    try { applyModelOperations(state,edits); }
    catch(error) {
      if(choose && ['solid_overlap','placement_bounds','wall_penetration'].includes(error.details?.kind)) continue;
      throw error;
    }
    requireInsert(!selected,'ambiguous widest fit, specify an asset revision');
    selected={widthMm:asset.widthMm,edits};
  }
  requireInsert(selected,'no matching item fits the requested gaps and room');
  return selected.edits;
}

if (process.argv[1]===fileURLToPath(import.meta.url)) {
  const {openFixture}=await import('./fixture.mjs');
  const {cases:{add}}=await import('./furniture-cases.mjs');
  const {roomId}=add;
  const base={id:'new-side-table',after:'sofa',gapMm:100,before:'bookcase',minEndGapMm:150};
  const widest={...base,widest:'Oak side table'};
  const named={...base,assetRevision:'meadow'};
  for (const insert of [named,widest]) {
    const env=openFixture(':memory:','oak',add.setup);
    try {
      const state=env.state(),baseRevisionId=env.head();
      const edits=expand(state,roomId,{insert});
      const choose=(cmd,seed=state)=>expand(seed,roomId,{insert:cmd})[0].instance;
      // 900 mm between anchors. Increasing either requested gap by just 1 mm
      // past a threshold must exclude the previous widest table.
      for (const [gapMm,minEndGapMm,expected] of [
        [50,150,'grove'],[51,150,'meadow'],[100,200,'meadow'],[100,201,'linden'],[100,350,'linden'],
      ]) assert.equal(choose({...widest,gapMm,minEndGapMm}).assetRevision,expected);
      assert.throws(()=>choose({...widest,minEndGapMm:351}),/no matching item/);
      assert.throws(()=>choose({...named,assetRevision:'grove'}),/too wide.*650/);
      assert.throws(()=>choose({...named,minEndGapMm:201}),/too wide.*599/);
      for(const bad of [{...widest,assetRevision:'meadow'},{...widest,widest:'Oak'}, {...base},
        {...insert,after:'oak-bench'},{...insert,after:'bookcase'},{...insert,id:'sofa'},
        {...insert,before:'sofa',after:'bookcase'},{...insert,gapMm:-1},{...insert,minEndGapMm:'150'},
      ]) assert.throws(()=>choose(bad),/Invalid insert/);
      const tie=structuredClone(state);
      tie.catalog.assets.push({...tie.catalog.assets.find(a=>a.id==='meadow'),id:'another'});
      assert.throws(()=>choose(widest,tie),/ambiguous/);
      const obstacle=structuredClone(state);
      obstacle.design.instances.push({id:'obstacle',roomId,assetRevision:'bench',xMm:3500,yMm:1650,zMm:0,yawDeg:0});
      assert.throws(()=>choose(widest,obstacle),/no matching item/);
      assert.deepEqual(state,env.state());
      await env.call('apply_project_edits',{branch:'main',baseRevisionId,expectedHeadRevisionId:baseRevisionId,
        operationId:'placement',edits});
      add.check(state,env.state());
    } finally {env.db.close();}
  }
}
