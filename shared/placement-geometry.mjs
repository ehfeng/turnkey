// Model coordinates are in millimetres, with positive z up. Version 1 uses
// measured solid cuboids in asset-local axes and allows 1 mm of contact error.
export const toleranceMm = 1;
const dot = (a,b) => a[0]*b[0]+a[1]*b[1];
const issueRef = (component,group,id) => ({component,group,id});
const instanceRef = id => issueRef('design','instances',id);
const wallRef = id => issueRef('model','walls',id);
const roomRef = id => issueRef('model','rooms',id);

const validBox = box => [box?.minMm,box?.maxMm].every(p => Array.isArray(p) && p.length===3 && p.every(Number.isFinite)) &&
  box.minMm.every((v,i) => v < box.maxMm[i]);

export function validPlacementEnvelope(envelope) {
  return ['floor','wall'].includes(envelope?.support) && validBox(envelope) &&
    (envelope.solids===undefined || (Array.isArray(envelope.solids) && envelope.solids.length>0 &&
      envelope.solids.every(box => validBox(box) && box.minMm.every((v,i) => v>=envelope.minMm[i] && box.maxMm[i]<=envelope.maxMm[i]))));
}

// Partition the wall along opening edges. Each remaining vertical interval is
// solid, including the regions below window sills and over door/window heads.
export function wallSolids(wall,openings) {
  const length = Math.hypot(wall.endMm[0]-wall.startMm[0],wall.endMm[1]-wall.startMm[1]);
  const boundaries = [...new Set([0,length,...openings.flatMap(o=>[o.offsetMm,o.offsetMm+o.widthMm])])].sort((a,b)=>a-b);
  const solids=[];
  for (let i=1;i<boundaries.length;i++) {
    const start=boundaries[i-1],end=boundaries[i];
    const voids=openings.filter(o=>o.offsetMm<end&&o.offsetMm+o.widthMm>start).sort((a,b)=>a.sillMm-b.sillMm);
    let bottom=0;
    for (const opening of voids) {
      if (bottom<opening.sillMm) solids.push({start,end,bottom,top:opening.sillMm});
      bottom=Math.max(bottom,opening.sillMm+opening.heightMm);
    }
    if (bottom<wall.heightMm) solids.push({start,end,bottom,top:wall.heightMm});
  }
  return solids;
}

// Room-local furniture poses use the room frame; footprints and wall endpoints are level-local.
export function roomToLevel(room, x, y) {
  const angle = (room.yawDeg ?? 0) * Math.PI/180;
  const [ox,oy] = room.originMm ?? [0,0];
  return [ox+x*Math.cos(angle)-y*Math.sin(angle),oy+x*Math.sin(angle)+y*Math.cos(angle)];
}

export function placementBoxes(room,instance,envelope,transform=roomToLevel) {
  const angle=((room.yawDeg??0)+instance.yawDeg)*Math.PI/180;
  const axes=[[Math.cos(angle),Math.sin(angle)],[-Math.sin(angle),Math.cos(angle)]];
  const origin=transform(room,instance.xMm,instance.yMm);
  return (envelope.solids??[envelope]).map(box=>orientedBox(box,instance,origin,axes));
}

export function wallBox(wall,{start,end,bottom,top}) {
  const delta=wall.endMm.map((v,i)=>v-wall.startMm[i]),length=Math.hypot(...delta);
  const along=delta.map(v=>v/length),normal=[-along[1],along[0]];
  return {
    axes:[along,normal],center:wall.startMm.map((v,i)=>v+along[i]*(start+end)/2),
    half:[(end-start)/2,wall.thicknessMm/2,(top-bottom)/2],bottom,top,
  };
}

function orientedBox(box, instance, origin, axes) {
  const mid=box.minMm.map((v,i) => (v+box.maxMm[i])/2);
  const half=box.minMm.map((v,i) => (box.maxMm[i]-v)/2);
  const center=origin.map((v,i) => v+mid[0]*axes[0][i]+mid[1]*axes[1][i]);
  return {center,half,axes,bottom:instance.zMm+box.minMm[2],top:instance.zMm+box.maxMm[2]};
}

function range(box,axis) {
  const middle=dot(box.center,axis);
  const radius=box.half[0]*Math.abs(dot(axis,box.axes[0]))+box.half[1]*Math.abs(dot(axis,box.axes[1]));
  return [middle-radius,middle+radius];
}
const overlap=(a,b) => Math.min(a[1]-b[0],b[1]-a[0]);

// Index the enclosing level-space box of each placement and each solid
// section of wall. The exact solid test below still decides contact and depth.
export function worldBounds(boxes) {
  let minX=Infinity,minY=Infinity,bottom=Infinity,maxX=-Infinity,maxY=-Infinity,top=-Infinity;
  for (const {center,half,axes,bottom:lo,top:hi} of boxes) {
    const dx=half[0]*Math.abs(axes[0][0])+half[1]*Math.abs(axes[1][0]);
    const dy=half[0]*Math.abs(axes[0][1])+half[1]*Math.abs(axes[1][1]);
    minX=Math.min(minX,center[0]-dx); maxX=Math.max(maxX,center[0]+dx);
    minY=Math.min(minY,center[1]-dy); maxY=Math.max(maxY,center[1]+dy);
    bottom=Math.min(bottom,lo); top=Math.max(top,hi);
  }
  return {minX,minY,bottom,maxX,maxY,top,cells:gridCells(minX,minY,maxX,maxY)};
}

function intersects(a,b) {
  return a.minX<=b.maxX && b.minX<=a.maxX && a.minY<=b.maxY && b.minY<=a.maxY &&
    a.bottom<=b.top && b.bottom<=a.top;
}

function gridCells(minX,minY,maxX,maxY) {
  const cellMm=2000;
  const left=Math.floor(minX/cellMm),right=Math.floor(maxX/cellMm);
  const low=Math.floor(minY/cellMm),high=Math.floor(maxY/cellMm);
  // A large extent must not allocate an arbitrary number of cells, and at
  // very large coordinates even incrementing a cell index may stop advancing.
  if (![left,right,low,high].every(Number.isSafeInteger) || (right-left+1)*(high-low+1)>64) return null;
  const keys=[];
  for (let x=left;x<=right;x++) for (let y=low;y<=high;y++) keys.push(x+','+y);
  return keys;
}

export function spatialIndex() {
  const levels=new Map();
  function add(entry) {
    if (!levels.has(entry.levelId)) levels.set(entry.levelId,{all:[],large:[],grid:new Map()});
    const {all,large,grid}=levels.get(entry.levelId);
    entry.order=all.length;
    all.push(entry);
    if (!entry.bounds.cells) large.push(entry);
    else for (const key of entry.bounds.cells) {
      if (!grid.has(key)) grid.set(key,[]);
      grid.get(key).push(entry);
    }
  }
  function candidates({levelId,bounds}) {
    const level=levels.get(levelId);
    if (!level) return [];
    if (!bounds.cells) return level.all.filter(entry=>intersects(entry.bounds,bounds));
    const matches=new Set();
    function collect(entries) {
      for (const entry of entries) if (intersects(entry.bounds,bounds)) matches.add(entry);
    }
    collect(level.large);
    for (const key of bounds.cells) {
      const entries=level.grid.get(key);
      if (entries) collect(entries);
    }
    // Diagnostics name the first wall hit and list overlaps in design order.
    return [...matches].sort((a,b)=>a.order-b.order);
  }
  return {add,candidates};
}

export function penetration(a,b,projected=false) {
  // The four horizontal face normals and vertical axis form the exact
  // separating-axis test for two upright, yaw-rotated solid cuboids.
  let depth=projected ? Infinity : overlap([a.bottom,a.top],[b.bottom,b.top]);
  for (const axis of [...a.axes,...b.axes]) depth=Math.min(depth,overlap(range(a,axis),range(b,axis)));
  return depth;
}

export function placementRelationships({design,assets,rooms,walls,openings,roomToLevel,requireEnvelopes}) {
  const objects=[],problems=[];
  for (const instance of design.instances) {
    const {id,roomId,wallMount}=instance;
    const room=rooms.get(roomId),envelope=assets.get(instance.assetRevision)?.placementEnvelope;
    const entities=[instanceRef(id),roomRef(roomId)];
    const report=(kind,message,details={},others=[]) => problems.push({kind,message,entities:[...entities,...others],roomId,toleranceMm,...details});
    if (!envelope) {
      if (requireEnvelopes || wallMount || instance.supportInstanceId) report('missing_placement_geometry','Supply measured support and solid geometry for the placed asset.',{assetRevision:instance.assetRevision},[issueRef('catalog','assets',instance.assetRevision)]);
      continue;
    }
    if (!room) continue;
    if (!room.polygonMm) {
      report('missing_placement_geometry','Supply the room floor outline to verify the placement and its support.',{field:'roomId'});
      continue;
    }
    const boxes=placementBoxes(room,instance,envelope,roomToLevel);
    const {axes}=boxes[0];
    objects.push({id,roomId,levelId:room.levelId,boxes,bounds:worldBounds(boxes),envelope,instance,report});
    if (envelope.support==='floor') {
      if (wallMount) report('invalid_support','This floor-supported asset cannot use a wall mount.',{field:'wallMount'});
      continue;
    }
    if (instance.supportInstanceId) report('invalid_support','Select a wall face for a wall-supported fixture.',{field:'supportInstanceId'});
    const wall=walls.get(wallMount?.wallId);
    if (!wall || !wall.roomIds.includes(roomId) || !['left','right'].includes(wallMount?.side)) {
      report('invalid_support','Choose an adjoining wall and its left or right face.',{field:'wallMount'},wallMount?.wallId?[wallRef(wallMount.wallId)]:[]);
      continue;
    }
    const length=Math.hypot(wall.endMm[0]-wall.startMm[0],wall.endMm[1]-wall.startMm[1]);
    if (!length) continue;
    const along=wall.endMm.map((v,i)=>(v-wall.startMm[i])/length);
    const sign=wallMount.side==='left'?1:-1, normal=[-along[1]*sign,along[0]*sign];
    const face=dot(wall.startMm,normal)+wall.thicknessMm/2;
    const wallStart=dot(wall.startMm,along);
    // Only solids on the asset's local rear (-y) face form the mounting plate.
    // A shade extending past the edge of a window may still attach to solid wall.
    const rear=(envelope.solids??[envelope]).reduce((min,box)=>Math.min(min,box.minMm[1]),Infinity);
    for (const [i,box] of boxes.entries()) {
      if ((envelope.solids??[envelope])[i].minMm[1]!==rear) continue;
      const back=box.center.map((v,d)=>v-axes[1][d]*box.half[1]);
      const edges=[-1,1].map(s=>back.map((v,d)=>v+s*box.half[0]*axes[0][d]));
      const gaps=edges.map(p=>dot(p,normal)-face);
      const gapMm=gaps.reduce((a,b)=>Math.abs(a)>Math.abs(b)?a:b);
      const span=edges.map(p=>dot(p,along)-wallStart).sort((a,b)=>a-b);
      const opening=(openings.get(wall.id)??[]).find(o=>overlap(span,[o.offsetMm,o.offsetMm+o.widthMm])>toleranceMm &&
        overlap([box.bottom,box.top],[o.sillMm,o.sillMm+o.heightMm])>toleranceMm);
      if (dot(axes[1],normal)<=0 || Math.abs(gapMm)>toleranceMm || span[0]<-toleranceMm || span[1]>length+toleranceMm ||
          box.bottom < -toleranceMm || box.top>wall.heightMm+toleranceMm || opening) {
        report('mount_contact','Place the rear mounting face flush against a solid section of the selected wall face.',
          {field:'wallMount',gapMm,spanMm:span,heightRangeMm:[box.bottom,box.top],side:wallMount.side,openingId:opening?.id??null},
          [wallRef(wall.id),...(opening?[issueRef('model','openings',opening.id)]:[])]);
        break;
      }
    }
  }
  const byId=new Map(objects.map(item=>[item.id,item]));
  if (!objects.length) return problems;
  const structure=spatialIndex(),previous=spatialIndex();
  for (const wall of walls.values()) {
    const levelId=wall.levelId??rooms.get(wall.roomIds[0])?.levelId;
    for (const part of wallSolids(wall,openings.get(wall.id)??[])) {
      const box=wallBox(wall,part);
      structure.add({wallId:wall.id,levelId,box,bounds:worldBounds([box])});
    }
  }
  for (const item of objects) {
    if (item.envelope.support==='floor') {
      const {bottom}=item.bounds;
      const supportId=item.instance.supportInstanceId;
      if (supportId) {
        const support=byId.get(supportId);
        const contacts=item.boxes.filter(box=>box.bottom<=bottom+toleranceMm);
        const fits=support && support!==item && support.levelId===item.levelId && contacts.every(foot=>
          support.boxes.some(base=>Math.abs(base.top-foot.bottom)<=toleranceMm && base.bottom<foot.bottom &&
            base.axes.every(axis=>{
              const [lo,hi]=range(foot,axis),[baseLo,baseHi]=range(base,axis);
              return lo>=baseLo-toleranceMm && hi<=baseHi+toleranceMm;
            })));
        if (!fits) item.report('support_contact','Place the supporting faces on top of the named supporting object.',
          {field:'supportInstanceId',supportInstanceId:supportId,bottomMm:bottom},[instanceRef(supportId)]);
      } else if (Math.abs(bottom)>toleranceMm) item.report('floor_contact','Place the lowest support surface on the finished floor.',
        {field:'zMm',gapMm:bottom,support:'floor',expectedZMm:item.instance.zMm-bottom});
    }
    for (const {wallId,box} of structure.candidates(item)) {
      const depth=item.boxes.reduce((max,solid)=>Math.max(max,penetration(solid,box)),0);
      if (depth>toleranceMm) {
        item.report('wall_penetration','Move the asset clear of the solid wall.',
          {field:'xMm',wallId,penetrationMm:depth},[wallRef(wallId)]);
        break;
      }
    }
    for (const other of previous.candidates(item)) {
      let depth=0;
      for (const a of item.boxes) for (const b of other.boxes) depth=Math.max(depth,penetration(a,b));
      if (depth>toleranceMm) item.report('solid_overlap','Separate the intersecting placement solids.',
        {penetrationMm:depth,otherRoomId:other.roomId},[instanceRef(other.id)]);
    }
    previous.add(item);
  }
  return problems;
}
