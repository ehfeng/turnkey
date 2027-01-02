// Benchmark only. Compile a measured run into one atomic project MCP batch.
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {applyModelOperations} from '../../../shared/project-model.mjs';
import {validPlacementEnvelope} from '../../../shared/placement-geometry.mjs';

export const guide='Contiguous floor units along +x, matching depth and facing. {run:{replace:[oldId,...],units:[[newId,assetRevision],...]}} keeps outer edges. Or {run:{after:id,gapMm:n,until:id,endGapMm:n,units:[...]}} for exact gaps. IDs and units in +x order.';

function requireRun(ok,message) {
  if (!ok) throw new Error('Invalid run: '+message);
}

function fields(value,keys) {
  requireRun(value && typeof value==='object' && !Array.isArray(value) &&
    Object.keys(value).length===keys.length && keys.every(key=>Object.hasOwn(value,key)),
    'expected '+keys.join(', '));
}

export function expand(state,roomId,command) {
  fields(command,['run']);
  const {run}=command,swap=Object.hasOwn(run??{},'replace');
  fields(run,swap?['replace','units']:['after','gapMm','until','endGapMm','units']);
  const anchors=swap?run.replace:[run.after,run.until];
  requireRun(Array.isArray(anchors) && anchors.length && new Set(anchors).size===anchors.length,'distinct anchors required');
  requireRun(Array.isArray(run.units) && run.units.length && run.units.length+(swap?anchors.length:0)<=100,
    'expected a nonempty run in one project batch');
  const room=state.model.rooms.find(row=>row.id===roomId);
  requireRun(room?.polygonMm && state.model.placementValidationVersion===1,'measured room and strict placement required');
  requireRun(!state.model.openings.some(o=>state.model.walls.some(w=>w.id===o.wallId && w.roomIds.includes(roomId))),
    'opening clearances unsupported');
  const assets=new Map(state.catalog.assets.map(a=>[a.id,a]));
  const existing=new Map(state.design.instances.map(i=>[i.id,i]));
  function box(revision) {
    const asset=assets.get(revision),e=asset?.placementEnvelope;
    requireRun(validPlacementEnvelope(e) && e.support==='floor' && !e.solids &&
      e.minMm[2]===0 && e.maxMm[2]===asset.heightMm &&
      e.minMm[0]===-asset.widthMm/2 && e.maxMm[0]===asset.widthMm/2 &&
      e.minMm[1]===-asset.depthMm/2 && e.maxMm[1]===asset.depthMm/2,
      'need centered measured floor modules');
    return asset;
  }
  const edges=anchors.map(id=>{
    const item=existing.get(id);
    requireRun(item?.roomId===roomId && item.zMm===0 && item.yawDeg===0 &&
      !item.wallMount && !item.supportInstanceId,'need floor anchors facing +y in this room');
    const {widthMm,depthMm}=box(item.assetRevision);
    return {left:item.xMm-widthMm/2,right:item.xMm+widthMm/2,yMm:item.yMm,depthMm};
  });
  const {yMm,depthMm}=edges[0];
  requireRun(edges.every(e=>e.depthMm===depthMm && e.yMm===yMm),'unaligned anchors');
  const edits=[];
  let start,end;
  if (swap) {
    requireRun(edges.every((e,i)=>!i || e.left===edges[i-1].right),'replacement must be contiguous in +x order');
    start=edges[0].left;
    end=edges.at(-1).right;
    for (const id of anchors) edits.push({type:'remove_furniture',id});
  } else {
    requireRun([run.gapMm,run.endGapMm].every(n=>Number.isFinite(n) && n>=0),'nonnegative gaps required');
    start=edges[0].right+run.gapMm;
    end=edges[1].left-run.endGapMm;
  }
  const used=new Set(existing.keys());
  let cursor=start;
  for (const pair of run.units) {
    requireRun(Array.isArray(pair) && pair.length===2,'expected [newId,assetRevision]');
    const [id,assetRevision]=pair;
    requireRun(typeof id==='string' && id.trim() && !used.has(id),'need unique new IDs');
    used.add(id);
    const asset=box(assetRevision);
    requireRun(asset.depthMm===depthMm,'module depth differs from anchors');
    const instance={id,assetRevision,roomId,xMm:cursor+asset.widthMm/2,yMm,zMm:0,yawDeg:0};
    edits.push({type:'place_furniture',instance});
    cursor+=asset.widthMm;
  }
  requireRun(cursor===end,'modules do not exactly fill the requested span and gaps');
  // Validate the complete candidate locally without mutating the seed or bypassing
  // the server's own bounds, support, collision and constraint checks at save.
  applyModelOperations(state,edits);
  return edits;
}

if (process.argv[1]===fileURLToPath(import.meta.url)) {
  const {openFixture}=await import('./fixture.mjs');
  const {cases}=await import('./cabinet-cases.mjs');
  const swap={replace:['old-left','old-right'],units:[['c1','drawer-45'],['c2','drawer-75']]};
  const build={after:'dishwasher',until:'pantry',gapMm:25,endGapMm:50,
    units:[['c1','base-60'],['c2','drawer-75'],['c3','base-60']]};
  for (const [key,run] of Object.entries({swap,build})) {
    const {roomId,setup,check}=cases[key],env=openFixture(':memory:','oak',setup);
    try {
      const before=env.state(),baseRevisionId=env.head();
      const edits=expand(before,roomId,{run});
      if (key==='build') {
        for (const bad of [
          {...build,endGapMm:51},{...build,gapMm:24},{...build,gapMm:-1},
          {...build,units:[...build.units,['c1','base-60']]},{...build,after:'oak-bench'},
          {...build,extra:true},{...swap,replace:['old-left','dishwasher']},
        ]) assert.throws(()=>expand(before,roomId,{run:bad}),/Invalid run/);
        const obstructed=structuredClone(before);
        obstructed.design.instances.push({id:'obstacle',roomId,assetRevision:'bench',xMm:3100,yMm:400,zMm:0,yawDeg:0});
        assert.throws(()=>expand(obstructed,roomId,{run}),e=>e.details?.kind==='solid_overlap');
      }
      assert.deepEqual(before,env.state());
      await env.call('apply_project_edits',{branch:'main',baseRevisionId,expectedHeadRevisionId:baseRevisionId,
        operationId:key,edits});
      check(before,env.state());
    } finally {env.db.close();}
  }
}
