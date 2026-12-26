import {
  penetration, placementBoxes, spatialIndex, toleranceMm, validPlacementEnvelope, wallBox, wallSolids, worldBounds,
} from './placement-geometry.mjs';

const limit = 100;
const unknown = reason => ({status:'unknown',reason});
const byId = rows => new Map((rows??[]).map(row=>[row.id,row]));
const wallLength = wall => Math.hypot(wall.endMm[0]-wall.startMm[0],wall.endMm[1]-wall.startMm[1]);

// For disjoint rectangles the minimum occurs between a vertex and an edge.
// Resolve each corner in the other box's orthonormal frame and clamp to its sides.
function cornerDistance(a,b) {
  let distance=Infinity;
  for (const x of [-a.half[0],a.half[0]]) for (const y of [-a.half[1],a.half[1]]) {
    const dx=a.center[0]-b.center[0]+x*a.axes[0][0]+y*a.axes[1][0];
    const dy=a.center[1]-b.center[1]+x*a.axes[0][1]+y*a.axes[1][1];
    const gap=b.axes.map(([u,v],i)=>Math.max(0,Math.abs(dx*u+dy*v)-b.half[i]));
    distance=Math.min(distance,Math.hypot(...gap));
  }
  return distance;
}

function clearance({model,design,catalog},ids) {
  if (!Array.isArray(ids) || ids.length!==2 || ids[0]===ids[1]) return unknown('Select two distinct instances.');
  const items=ids.map(id=>design?.instances?.find(item=>item.id===id));
  if (items.some(item=>!item)) return unknown('An instance is unavailable.');
  const rooms=items.map(item=>model?.rooms?.find(room=>room.id===item.roomId));
  const levelId=rooms[0]?.levelId;
  if (!levelId || rooms[1]?.levelId!==levelId) return unknown('Both instances must be on the same known level.');
  const envelopes=items.map(item=>catalog?.assets?.find(asset=>asset.id===item.assetRevision)?.placementEnvelope);
  if (!envelopes.every(validPlacementEnvelope)) return unknown('Both instances need measured placement envelopes.');
  if ((envelopes[0].solids?.length??1)*(envelopes[1].solids?.length??1)>65536) {
    return unknown('Too many solid pairs to measure in one query.');
  }
  const [first,second]=items.map((item,i)=>placementBoxes(rooms[i],item,envelopes[i]));
  let distanceMm=Infinity;
  for (const a of first) for (const b of second) {
    // Height is deliberately ignored. Crossing projections can overlap even
    // when neither rectangle contains a corner of the other.
    if (penetration(a,b,true)>=0) return {status:'measured',levelId,distanceMm:0};
    distanceMm=Math.min(distanceMm,cornerDistance(a,b),cornerDistance(b,a));
  }
  return Number.isFinite(distanceMm) ? {status:'measured',levelId,distanceMm} : unknown('Invalid placement coordinates.');
}

function wallRuns(wall,openings,{bottomMm,topMm}) {
  const lengthMm=wallLength(wall);
  if (![bottomMm,topMm,lengthMm,wall.heightMm].every(Number.isFinite) ||
      lengthMm<=0 || bottomMm<0 || topMm<=bottomMm || topMm>wall.heightMm) {
    return unknown('Choose a positive height interval within the wall.');
  }
  // An evaluation can still query a candidate whose opening no longer fits
  // after a resize. Never report a solid run extending beyond that wall.
  if (openings.some(o=>o.offsetMm+o.widthMm>lengthMm || o.sillMm+o.heightMm>wall.heightMm)) {
    return unknown('An opening extends outside this wall.');
  }
  // Subtract the union of all cuts that intersect this vertical band. Furniture
  // and fixtures do not change the wall's structural runs.
  const cuts=openings.filter(o=>o.sillMm<topMm && o.sillMm+o.heightMm>bottomMm)
    .sort((a,b)=>a.offsetMm-b.offsetMm);
  const runs=[];
  let startMm=0;
  function append(endMm) {
    if (endMm>startMm) runs.push({startMm,endMm,lengthMm:endMm-startMm});
  }
  for (const cut of cuts) {
    append(cut.offsetMm);
    startMm=Math.max(startMm,cut.offsetMm+cut.widthMm);
  }
  append(lengthMm);
  return {status:'measured',wallId:wall.id,bottomMm,topMm,lengthMm,runs:runs.slice(0,limit),
    ...(runs.length>limit && {truncated:true})};
}

export function queryGeometry(state,query) {
  if (query.type==='clearance') return clearance(state,query.instanceIds);
  const {model,design}=state;
  const wall=model?.walls?.find(row=>row.id===query.wallId);
  if (!wall) return unknown('Wall unavailable.');
  if (!Array.isArray(model.openings)) return unknown('Opening inventory unavailable.');
  const openings=model.openings.filter(row=>row.wallId===wall.id);
  if (query.type==='wall_runs') return wallRuns(wall,openings,query);
  if (query.type!=='relationships') return unknown('Unknown geometry query.');
  if (!Array.isArray(design?.instances)) return unknown('Placement inventory unavailable.');
  const mounted=design.instances.filter(item=>item.wallMount?.wallId===wall.id);
  const attachments=wall.boundaryAttachments??[];
  const ids=rows=>rows.slice(0,limit).map(row=>row.id);
  return {status:'measured',wallId:wall.id,roomIds:wall.roomIds.slice(0,limit),
    openingIds:ids(openings),attachmentIds:ids(attachments),mountedInstanceIds:ids(mounted),
    ...([wall.roomIds,openings,attachments,mounted].some(rows=>rows.length>limit) && {truncated:true})};
}

const wallRef=id=>({component:'model',group:'walls',id});
const instanceRef=id=>({component:'design',group:'instances',id});
const openingRef=id=>({component:'model',group:'openings',id});

// Advisory checks on a structurally validated model. A threshold is just the
// aperture through the wall plus contact tolerance at each face. It says
// nothing about a door swing, required approach space or a path through a room.
export function spatialDiagnostics({model,design,catalog}) {
  if (![model?.walls,model?.rooms,model?.openings,design?.instances].every(Array.isArray)) {
    return [{kind:'incomplete_geometry',message:'Room, wall, opening or furniture data is unavailable.',entities:[]}];
  }
  const rooms=byId(model.rooms), assets=byId(catalog?.assets);
  const levelOf=wall=>wall.levelId??rooms.get(wall.roomIds[0])?.levelId;
  const cuts=Map.groupBy(model.openings,o=>o.wallId);
  const apertures=spatialIndex();
  const warnings=[];
  function truncated() {
    return [...warnings.slice(0,limit-1),{kind:'diagnostics_truncated',message:'Additional spatial warnings omitted.',entities:[]}];
  }
  for (const room of model.rooms) {
    if (room.polygonMm!==null) continue;
    warnings.push({kind:'incomplete_geometry',message:'Placement bounds cannot be checked without a room outline.',
      entities:[{component:'model',group:'rooms',id:room.id}]});
    if (warnings.length>limit) return truncated();
  }
  for (const wall of model.walls) for (const opening of cuts.get(wall.id)??[]) {
    const {offsetMm,widthMm,sillMm,heightMm}=opening;
    const box=wallBox(wall,{start:offsetMm,end:offsetMm+widthMm,bottom:sillMm,top:sillMm+heightMm});
    const threshold={...box,half:[box.half[0],box.half[1]+toleranceMm+1e-6,box.half[2]]};
    apertures.add({levelId:levelOf(wall),bounds:worldBounds([threshold]),opening,box,threshold});
  }
  for (const item of design.instances) {
    const room=rooms.get(item.roomId), envelope=assets.get(item.assetRevision)?.placementEnvelope;
    if (!room || !validPlacementEnvelope(envelope)) {
      warnings.push({kind:'missing_placement_geometry',message:'Cannot check this placement without a room and measured solids.',
        entities:[instanceRef(item.id),{component:'catalog',group:'assets',id:item.assetRevision}]});
    } else if (model.openings.length) {
      const boxes=placementBoxes(room,item,envelope);
      for (const {opening,threshold} of apertures.candidates({levelId:room.levelId,bounds:worldBounds(boxes)})) {
        if (opening.kind!=='door' || !boxes.some(box=>penetration(box,threshold)>1e-7)) continue;
        warnings.push({kind:'blocked_doorway',message:'A furniture solid obstructs the doorway threshold.',
          entities:[instanceRef(item.id),openingRef(opening.id),wallRef(opening.wallId)],toleranceMm});
        if (warnings.length>limit) return truncated();
      }
    }
    if (warnings.length>limit) return truncated();
  }
  if (!model.openings.length) return warnings;
  for (const wall of model.walls) {
    const whole=wallBox(wall,{start:0,end:wallLength(wall),bottom:0,top:wall.heightMm});
    let parts;
    for (const {opening,box} of apertures.candidates({levelId:levelOf(wall),bounds:worldBounds([whole])})) {
      if (opening.wallId===wall.id || penetration(whole,box)<=toleranceMm) continue;
      // An aligned cut in the crossing wall can leave the aperture unobstructed.
      parts??=wallSolids(wall,cuts.get(wall.id)??[]).map(part=>wallBox(wall,part));
      if (!parts.some(part=>penetration(part,box)>toleranceMm)) continue;
      warnings.push({kind:'wall_crosses_opening',message:'Solid wall overlaps another wall’s opening.',
        entities:[wallRef(wall.id),openingRef(opening.id),wallRef(opening.wallId)],toleranceMm});
      if (warnings.length>limit) return truncated();
    }
  }
  return warnings;
}
