import { DesignError, designInstanceFields, designPoseFields, normalizeDesignSnapshot, requiredDesignString } from './design.mjs';
import { validateRoomPolygon } from './project-board.mjs';
import { placementRelationships, roomToLevel, validPlacementEnvelope } from './placement-geometry.mjs';
import { queryGeometry } from './spatial-queries.mjs';

export {roomToLevel};
export const hasProjectSource = state => Boolean(state?.source || state?.importProvenance?.sourceBindings);

const groups = ['levels', 'rooms', 'walls', 'openings', 'finishes', 'meshes', 'calibrations'];
const recordGroups = ['decisions', 'measurements', 'evidence', 'permits', 'validations'];
const point = (value, n = 2) => Array.isArray(value) && value.length === n && value.every(Number.isFinite);
const positive = n => Number.isFinite(n) && n > 0;
const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = v => typeof v === 'string' && !!v.trim();
const wallLength = wall => Math.hypot(wall.endMm[0] - wall.startMm[0], wall.endMm[1] - wall.startMm[1]);
// Compare a declared interval along the wall to its room edge in the same
// level-local frame. The epsilon covers floating point projection only.
function boundaryContainsSpan(wall, polygon, attachment) {
  const {edgeIndex,fromMm,toMm,toleranceMm}=attachment;
  if (!polygon || edgeIndex>=polygon.length) return false;
  const length=wallLength(wall), epsilon=1e-7;
  if (!length || toMm>length+epsilon) return false;
  const [x,y]=wall.startMm;
  const ux=(wall.endMm[0]-x)/length, uy=(wall.endMm[1]-y)/length;
  const project=([px,py])=>[(px-x)*ux+(py-y)*uy,(py-y)*ux-(px-x)*uy];
  const [a,da]=project(polygon[edgeIndex]);
  const [b,db]=project(polygon[(edgeIndex+1)%polygon.length]);
  if (a===b || fromMm<Math.min(a,b)-epsilon || toMm>Math.max(a,b)+epsilon) return false;
  const lateralAt=t=>Math.abs(da+(db-da)*(t-a)/(b-a));
  return Math.max(lateralAt(fromMm),lateralAt(toMm))<=toleranceMm+epsilon;
}
const ref = (group, id) => ({component: group === 'assets' ? 'catalog' : group === 'instances' ? 'design' : recordGroups.includes(group) ? 'records' : 'model', group, id});
function invalid(path, message, details = {}) {
  throw new DesignError(400, 'invalid_model', message, {schemaVersion:1, documentationTopic:'model', path, ...details});
}
function indexed(rows, path) {
  if (!Array.isArray(rows)) invalid(path,'Expected an array of records.');
  const byId = new Map();
  for (const row of rows) {
    if (!record(row)) invalid(path,'Expected a record with a stable ID.');
    requiredDesignString(row.id, path + ' ID', 1024);
    if (byId.has(row.id)) invalid(path,'Record ID must be unique.',{entityId:row.id});
    byId.set(row.id,row);
  }
  return byId;
}

function validatePolygon(polygon, path) {
  if (!Array.isArray(polygon) || polygon.length < 3 || polygon.length > 1000 || !polygon.every(p => point(p))) invalid(path,'Expected 3–1000 physical [x,y] vertices in millimeters.');
  // Use the board validator's polygon topology checks after mapping the bounding box to a unit square.
  const x = polygon.map(p => p[0]), y = polygon.map(p => p[1]);
  const left = Math.min(...x), bottom = Math.min(...y), width = Math.max(...x)-left, height = Math.max(...y)-bottom;
  if (!positive(width) || !positive(height)) invalid(path,'Room polygon has no area.');
  try { validateRoomPolygon(polygon.map(([px,py]) => [(px-left)/width,(py-bottom)/height]),path); }
  catch (error) { invalid(path,error.message); }
}

function insideRoom([x,y], polygon, roundingMm = 0) {
  let inside = false;
  for (let i=0, j=polygon.length-1; i<polygon.length; j=i++) {
    const [ax,ay] = polygon[j], [bx,by] = polygon[i];
    const cross=(x-ax)*(by-ay)-(y-ay)*(bx-ax);
    if (Math.abs(cross)<=roundingMm*Math.hypot(bx-ax,by-ay) &&
        x>=Math.min(ax,bx)-roundingMm && x<=Math.max(ax,bx)+roundingMm &&
        y>=Math.min(ay,by)-roundingMm && y<=Math.max(ay,by)+roundingMm) return true;
    if ((ay>y)!==(by>y) && x < ax + (bx-ax)*(y-ay)/(by-ay)) inside = !inside;
  }
  return inside;
}

// Rotate the room into the furniture frame. Besides checking its corners,
// exclude room edges crossing the rectangle (a concave alcove can cut through
// an item even when all four corners lie inside the surrounding polygon).
function footprintFits(room, instance, asset) {
  const [x,y] = roomToLevel(room,instance.xMm,instance.yMm);
  const radians = (instance.yawDeg + (room.yawDeg??0))*Math.PI/180;
  const cos = Math.cos(radians), sin = Math.sin(radians);
  const [ox,oy] = asset.offsetMm ?? [0,0];
  const polygon = room.polygonMm.map(([px,py])=>[(px-x)*cos+(py-y)*sin-ox,-(px-x)*sin+(py-y)*cos-oy]);
  // Rendered BufferGeometry stores vertices in Float32 metres. A station
  // exactly on a surveyed edge can return a few nanometres past it.
  const roundingMm=0.0001;
  const radii = [asset.widthMm/2,asset.depthMm/2];
  for (const cx of [-radii[0],radii[0]]) for (const cy of [-radii[1],radii[1]]) {
    if (!insideRoom([cx,cy],polygon,roundingMm)) return false;
  }
  return !polygon.some((a,i)=>{
    const b=polygon[(i+1)%polygon.length];
    let lo=0, hi=1;
    for (let axis=0;axis<2;axis++) {
      const radius=radii[axis]-roundingMm, delta=b[axis]-a[axis];
      if (Math.abs(delta)<1e-9) {
        if (Math.abs(a[axis])>=radius) return false;
      } else {
        const first=(-radius-a[axis])/delta, second=(radius-a[axis])/delta;
        lo=Math.max(lo,Math.min(first,second)); hi=Math.min(hi,Math.max(first,second));
      }
    }
    return lo < hi;
  });
}

// The surveyed floor finish may end a few mm before its wall face. Extend
// only the evidenced room edge to the actual mounting plane, and only for a
// fixture whose width lies within that edge's recorded wall span.
function wallMountFootprint(room,instance,wall,envelope) {
  if (envelope.support!=='wall' || !wall?.boundaryAttachments?.length) return room;
  const length=wallLength(wall), along=wall.endMm.map((v,i)=>(v-wall.startMm[i])/length);
  const sign=instance.wallMount.side==='left'?1:-1;
  const normal=[-sign*along[1],sign*along[0]];
  const project=(p,axis)=>(p[0]-wall.startMm[0])*axis[0]+(p[1]-wall.startMm[1])*axis[1];
  const origin=roomToLevel(room,instance.xMm,instance.yMm);
  const angle=((room.yawDeg??0)+instance.yawDeg)*Math.PI/180;
  const spans=[];
  for (const x of [envelope.minMm[0],envelope.maxMm[0]]) {
    for (const y of [envelope.minMm[1],envelope.maxMm[1]]) {
      spans.push(project([origin[0]+x*Math.cos(angle)-y*Math.sin(angle),origin[1]+x*Math.sin(angle)+y*Math.cos(angle)],along));
    }
  }
  const poly=room.polygonMm;
  const winding=Math.sign(poly.reduce((sum,a,i)=>{const b=poly[(i+1)%poly.length];return sum+a[0]*b[1]-b[0]*a[1];},0));
  for(const edge of wall.boundaryAttachments) {
    if(edge.roomId!==room.id || Math.min(...spans)<edge.fromMm-1e-7 || Math.max(...spans)>edge.toMm+1e-7) continue;
    const a=poly[edge.edgeIndex], b=poly[(edge.edgeIndex+1)%poly.length];
    if(!a || winding*((a[1]-b[1])*normal[0]+(b[0]-a[0])*normal[1])<=0) continue;
    const face=wall.thicknessMm/2;
    const shifted=poly.slice();
    for(const index of [edge.edgeIndex,(edge.edgeIndex+1)%poly.length]) {
      const point=poly[index], gap=project(point,normal)-face;
      if (gap>=0) shifted[index]=point.map((v,i)=>v-(gap+1e-7)*normal[i]);
    }
    return {...room,polygonMm:shifted};
  }
  return room;
}

export function requirePlacementFrame(state,instance) {
  if (!state.model) return;
  const room=findRecord(state.model,'rooms',instance.roomId);
  if (!room.polygonMm) invalid('/model/rooms/'+room.id+'/polygonMm','A measured room footprint is required to validate this placement.');
  if (state.catalog) {
    const asset=state.catalog.assets?.find(a=>a.id===instance.assetRevision);
    if (!asset || ((!positive(asset.widthMm)||!positive(asset.depthMm)) && !validPlacementEnvelope(asset.placementEnvelope))) invalid('/catalog/assets','A measured asset footprint is required to validate this placement.',{assetRevision:instance.assetRevision});
  }
}

export function calibratedPlanPoint(calibration, u, v) {
  if (!Number.isFinite(u) || !Number.isFinite(v) || u<0 || u>1 || v<0 || v>1) invalid('/model/calibrations','Normalized PNG coordinates must be within [0,1].');
  const [a,b,c,d,e,f] = calibration.matrix;
  return [a*u+b*v+c,d*u+e*v+f];
}

// Each relational problem identifies all records that must agree. Merge review uses the
// same checks as publication, so a resolution can retain or restore a dependency.
function relationshipTables(model,records,collections=groups) {
  if (!record(model) || model.schemaVersion !== 1) invalid('/model/schemaVersion','Expected model schema version 1.');
  if (!record(records)) invalid('/records','Expected a records object.');
  if (model.placementValidationVersion!==undefined && model.placementValidationVersion!==1) invalid('/model/placementValidationVersion','Supported placement validation version is 1.');
  const tables = {};
  for (const group of collections) tables[group] = indexed(model[group] ?? (['finishes','meshes','calibrations'].includes(group) ? [] : null), '/model/'+group);
  for (const group of recordGroups) tables[group] = indexed(records[group] ?? [], '/records/'+group);
  const problems = [];
  const add = (kind,message,entities,details={}) => problems.push({kind,message,entities,...details});
  function references(group, id, field, destination, value) {
    if (!tables[destination].has(value)) add('missing_reference',field+' must identify a retained '+destination+' record.',[ref(group,id),ref(destination,value)],{field});
  }
  return {tables,add,references,problems};
}

// Reciprocal links give each record at most one predecessor and one successor.
// A walk along those links can only loop back to its own starting point.
function checkCorrectionCycles(group, rows, add) {
  const visited=new Set();
  for (const start of rows.values()) {
    if (visited.has(start.id) || start.supersededById==null) continue;
    const chain=[];
    let row=start;
    while (row && !visited.has(row.id)) {
      visited.add(row.id);
      chain.push(row.id);
      const next=rows.get(row.supersededById);
      row=next?.supersedesId===row.id ? next : null;
    }
    if (row===start && chain.length>1) add('incompatible_supersession','A correction cannot supersede itself through earlier records.',
      chain.map(id=>ref(group,id)),{field:'supersededById'});
  }
}

function checkRecords(tables,add,references) {
  // Boundary attachments are the model's incoming references to evidence.
  for (const wall of tables.walls.values()) {
    for (const {evidenceId,id} of wall.boundaryAttachments??[]) {
      if (evidenceId!==undefined && !tables.evidence.has(evidenceId)) add('missing_reference','The cited boundary evidence must identify a retained project evidence record.',
        [ref('walls',wall.id),ref('evidence',evidenceId)],{field:'boundaryAttachments',attachmentId:id,evidenceId});
    }
  }
  for (const group of recordGroups) for (const row of tables[group].values()) {
    for (const field of ['objectIds','affectedObjectIds']) if (row[field]!=null && (!Array.isArray(row[field]) || !row[field].every(text))) invalid('/records/'+group+'/'+row.id+'/'+field,'Expected stable record IDs.');
    if (row.roomId!=null) references(group,row.id,'roomId','rooms',row.roomId);
    for (const [field,destination] of [['roomIds','rooms'],['evidenceIds','evidence']]) {
      if (row[field]==null) continue;
      if (!Array.isArray(row[field]) || !row[field].every(text)) invalid('/records/'+group+'/'+row.id+'/'+field,'Expected stable record IDs.');
      for (const id of row[field]) references(group,row.id,field,destination,id);
    }
    for (const field of ['supersedesId','supersededById']) if (row[field]!=null) {
      references(group,row.id,field,group,row[field]);
      const linked=tables[group].get(row[field]), inverse=field==='supersedesId'?'supersededById':'supersedesId';
      if (linked && (linked[inverse]!==row.id || linked.id===row.id)) add('incompatible_supersession','The correction and preceding record must refer to each other.',[ref(group,row.id),ref(group,linked.id)],{field});
    }
  }
  for (const group of recordGroups) checkCorrectionCycles(group,tables[group],add);
  for (const permit of tables.permits.values()) {
    const release=permit.frozenRelease;
    if (release!=null && (!text(release.revisionId) || !Array.isArray(release.artifacts) || !release.artifacts.length || release.artifacts.some(file=>!record(file)||!/^[a-f0-9]{64}$/.test(file.sha256)))) {
      invalid('/records/permits/'+permit.id+'/frozenRelease','A frozen release pins an exact design revision and the SHA-256 digest of each deliverable.');
    }
  }
  const answers = new Map();
  for (const decision of tables.decisions.values()) {
    if (!text(decision.questionId) || !['accepted','proposed','superseded'].includes(decision.status) || !text(decision.choice)) invalid('/records/decisions/'+decision.id,'A decision requires a stable questionId, status, and choice.');
    const next=tables.decisions.get(decision.supersededById);
    if (next && (decision.status!=='superseded' || decision.questionId!==next.questionId)) {
      add('incompatible_supersession','A replaced decision must be superseded by an answer to the same question.',
        [ref('decisions',decision.id),ref('decisions',next.id)],{field:'supersededById'});
    }
    if (decision.status!=='accepted') continue;
    if (!answers.has(decision.questionId)) answers.set(decision.questionId,[]);
    answers.get(decision.questionId).push(decision);
  }
  for (const [questionId, accepted] of answers) {
    if (new Set(accepted.map(d=>d.choice)).size>1) add('contradictory_decisions','Accepted decisions give mutually exclusive answers to the same question.',accepted.map(d=>ref('decisions',d.id)),{questionId});
  }
  for (const r of tables.measurements.values()) {
    if (!['measured','reported','inferred','assumed'].includes(r.classification)) invalid('/records/measurements/'+r.id+'/classification','Identify the source of this measurement or estimate.');
    if (r.normalizedMm!=null&&!Number.isFinite(r.normalizedMm)) invalid('/records/measurements/'+r.id+'/normalizedMm','Use finite millimeters or null for an unknown measurement.');
  }
}

export function recordRelationships(model,records={}) {
  const {tables,add,references,problems}=relationshipTables(model,records,['rooms','walls']);
  checkRecords(tables,add,references);
  return problems;
}

export function validateProjectRecords(model,records) {
  rejectIssues(recordRelationships(model,records));
}

const constraintFields = ['id','type','instanceIds','minimumMm','priority','source'];
function checkConstraint(row,path) {
  if (!record(row) || row.type!=='minimum_clearance' || Object.keys(row).some(key=>!constraintFields.includes(key)))
    invalid(path,'Supply a minimum_clearance constraint with only supported fields.');
  requiredDesignString(row.id,'constraint ID',1024);
  requiredDesignString(row.source,'constraint source',1024);
  if (!Array.isArray(row.instanceIds) || row.instanceIds.length!==2 || row.instanceIds[0]===row.instanceIds[1])
    invalid(path+'/instanceIds','Identify two distinct furniture instances.');
  for (const id of row.instanceIds) requiredDesignString(id,'furniture instance ID');
  if (!positive(row.minimumMm)) invalid(path+'/minimumMm','Specify a positive clearance in millimeters.');
  if (!['required','preferred'].includes(row.priority)) invalid(path+'/priority','Choose required or preferred.');
}

// Measurements are revision-specific. Only the rule belongs in the model.
export function constraintResults(state) {
  const rows=state.model?.constraints;
  if (rows===undefined) return [];
  const constraints=indexed(rows,'/model/constraints');
  const results=[];
  for (const row of constraints.values()) {
    checkConstraint(row,'/model/constraints/@'+row.id);
    const instanceIds=[...row.instanceIds];
    const measurement=queryGeometry(state,{type:'clearance',instanceIds});
    // Ignore only floating point noise from projecting rotated footprint edges.
    const epsilon=Math.min(1e-7,row.minimumMm*1e-12);
    const status=measurement.status!=='measured' || !Number.isFinite(measurement.distanceMm)
      ? 'unknown' : measurement.distanceMm+epsilon>=row.minimumMm ? 'pass' : 'fail';
    results.push({...row,instanceIds,measurement,status});
  }
  return results;
}

function checkConstraints(state,add) {
  if (state.model.constraints===undefined) return;
  const instances=new Map(state.design.instances.map(item=>[item.id,item]));
  for (const result of constraintResults(state)) {
    const {id,instanceIds,priority,minimumMm,measurement,status,source}=result;
    const entities=[ref('constraints',id),...instanceIds.map(key=>ref('instances',key))];
    const missing=instanceIds.filter(key=>!instances.has(key));
    if (missing.length) {
      add('missing_reference','A clearance constraint references missing furniture.',entities,
        {field:'instanceIds',constraintId:id,missingInstanceIds:missing});
    } else if (priority==='required' && status!=='pass') {
      // Asset geometry and room frames can also move a footprint during a merge.
      const pair=instanceIds.map(key=>instances.get(key));
      for (const room of new Set(pair.map(item=>item.roomId))) entities.push(ref('rooms',room));
      for (const asset of new Set(pair.map(item=>item.assetRevision))) entities.push(ref('assets',asset));
      const unknown=status==='unknown';
      add(unknown?'constraint_unknown':'constraint_violation',
        unknown ? 'The required clearance could not be measured.' : 'The furniture is closer than the required clearance.',
        entities,{constraintId:id,instanceIds,minimumMm,priority,source,measurement,status});
    }
  }
}

export function modelRelationships(model, records = {}, design = {instances:[]}, catalog) {
  const {tables,add,references,problems}=relationshipTables(model,records);
  if (catalog!=null && !record(catalog)) invalid('/catalog','Expected an asset catalog.');
  const assets = indexed(catalog?.assets ?? [], '/catalog/assets');
  for (const asset of assets.values()) {
    if ([asset.widthMm,asset.depthMm,asset.heightMm].some(size=>size!=null&&!positive(size)) || asset.offsetMm!=null&&!point(asset.offsetMm)) {
      invalid('/catalog/assets/'+asset.id,'Asset dimensions must be positive millimeters, with optional center offset.');
    }
    if (asset.placementEnvelope!==undefined && !validPlacementEnvelope(asset.placementEnvelope)) invalid('/catalog/assets/'+asset.id+'/placementEnvelope','Provide floor or wall support and finite solid bounds in asset-local millimetres.');
  }
  for (const level of tables.levels.values()) {
    if (!text(level.name) || !Number.isFinite(level.elevationMm)) invalid('/model/levels/'+level.id,'A level requires a name and elevationMm.');
  }
  for (const room of tables.rooms.values()) {
    if (!text(room.name) || !text(room.levelId)) invalid('/model/rooms/'+room.id,'A room requires a name and levelId.');
    references('rooms',room.id,'levelId','levels',room.levelId);
    if (room.outdoor !== undefined && typeof room.outdoor !== 'boolean') invalid('/model/rooms/'+room.id+'/outdoor','Use a boolean to override outdoor inference for the dollhouse.');
    if (room.polygonMm !== null) validatePolygon(room.polygonMm,'/model/rooms/'+room.id+'/polygonMm');
    if (room.originMm !== undefined && !point(room.originMm) || room.yawDeg !== undefined && !Number.isFinite(room.yawDeg)) invalid('/model/rooms/'+room.id,'Invalid room-local placement frame.');
  }
  for (const finish of tables.finishes.values()) {
    if (!/^#[0-9a-f]{6}$/i.test(finish.color)) invalid('/model/finishes/'+finish.id,'Finish color must be #RRGGBB.');
  }
  for (const wall of tables.walls.values()) {
    if (!Array.isArray(wall.roomIds) || (!wall.roomIds.length && !text(wall.levelId)) || !wall.roomIds.every(text) || new Set(wall.roomIds).size!==wall.roomIds.length) invalid('/model/walls/'+wall.id+'/roomIds','Identify distinct adjoining rooms or the level of an unmapped wall.');
    for (const id of wall.roomIds) references('walls',wall.id,'roomIds','rooms',id);
    if (wall.levelId != null) references('walls',wall.id,'levelId','levels',wall.levelId);
    if (new Set([...wall.roomIds.map(id=>tables.rooms.get(id)?.levelId),wall.levelId].filter(Boolean)).size>1) add('incompatible_geometry','A shared wall must connect rooms on the same level.',[ref('walls',wall.id),...wall.roomIds.map(id=>ref('rooms',id))]);
    if (wall.classification !== undefined && !['interior','exterior','auto'].includes(wall.classification)) invalid('/model/walls/'+wall.id+'/classification','Use interior, exterior, or auto for dollhouse wall classification.');
    if (!point(wall.startMm) || !point(wall.endMm) || !positive(wall.heightMm) || !positive(wall.thicknessMm)) invalid('/model/walls/'+wall.id,'Wall endpoints must be finite with positive thickness and height in millimeters.');
    if (!positive(wallLength(wall))) add('incompatible_geometry','Wall endpoints must identify two different positions.',[ref('walls',wall.id)],{field:'endMm'});
    if (wall.boundaryAttachments!==undefined) {
      const path='/model/walls/'+wall.id+'/boundaryAttachments';
      for (const attachment of indexed(wall.boundaryAttachments,path).values()) {
        const {id,roomId,edgeIndex,fromMm,toMm,toleranceMm,sourceRef,evidenceId}=attachment;
        if (!text(roomId) || !Number.isSafeInteger(edgeIndex) || edgeIndex<0 || !Number.isFinite(fromMm) || fromMm<0 || !Number.isFinite(toMm) || toMm<=fromMm || !Number.isFinite(toleranceMm) || toleranceMm<0 || !text(sourceRef)) {
          invalid(path+'/'+id,'Identify the room polygon edge, a positive wall span, its evidenced tolerance in millimeters and a source reference.');
        }
        if (evidenceId!==undefined) {
          if (!text(evidenceId)) invalid(path+'/'+id+'/evidenceId','Supply a retained evidence record ID.');
        }
        const room=tables.rooms.get(roomId);
        if (!wall.roomIds.includes(roomId) || !boundaryContainsSpan(wall,room?.polygonMm,attachment)) {
          add('incompatible_geometry','The recorded wall span must face its adjoining room edge within its documented tolerance.',[ref('walls',wall.id),ref('rooms',roomId)],
            {field:'boundaryAttachments',attachmentId:id,roomId,edgeIndex,fromMm,toMm,toleranceMm,sourceRef});
        }
      }
    }
  }
  for (const group of ['walls','rooms']) for (const row of tables[group].values()) {
    if (row.finishId != null) references(group,row.id,'finishId','finishes',row.finishId);
  }
  const byWall = new Map();
  for (const opening of tables.openings.values()) {
    const {id,wallId,offsetMm,widthMm,sillMm,heightMm} = opening;
    if (!text(wallId) || !['door','window'].includes(opening.kind) || !Number.isFinite(offsetMm) || offsetMm<0 || !Number.isFinite(sillMm) || sillMm<0 || !positive(widthMm) || !positive(heightMm)) invalid('/model/openings/'+id,'Provide a wall, door/window kind, positive dimensions and nonnegative offset and sill in millimeters.');
    if (opening.doorType!==undefined && (opening.kind!=='door' || opening.doorType!=='inline-sliding')) {
      invalid('/model/openings/'+id+'/doorType','Use inline-sliding on a door or omit doorType for a plain opening.');
    }
    if (opening.faceSide!==undefined && (!opening.doorType || !['left','right'].includes(opening.faceSide))) {
      invalid('/model/openings/'+id+'/faceSide','Choose left or right relative to the wall direction for an inline sliding door.');
    }
    references('openings',id,'wallId','walls',wallId);
    const wall = tables.walls.get(wallId);
    if (!wall) continue;
    const maxOffsetMm = wallLength(wall) - widthMm, maxSillMm = wall.heightMm - heightMm;
    if (offsetMm>maxOffsetMm || sillMm>maxSillMm) add('opening_bounds','The opening extends outside its wall.',[ref('openings',id),ref('walls',wallId)],{field:offsetMm>maxOffsetMm?'offsetMm':'sillMm',maxOffsetMm,maxSillMm,wallLengthMm:wallLength(wall),wallHeightMm:wall.heightMm});
    if (!byWall.has(wallId)) byWall.set(wallId,[]);
    byWall.get(wallId).push(opening);
  }
  for (const openings of byWall.values()) {
    openings.sort((a,b)=>a.offsetMm-b.offsetMm);
    for (let i=0;i<openings.length;i++) {
      const a = openings[i];
      for (let j=i+1;j<openings.length && openings[j].offsetMm<a.offsetMm+a.widthMm;j++) {
        const b = openings[j];
        if (a.sillMm < b.sillMm+b.heightMm && b.sillMm < a.sillMm+a.heightMm) add('opening_overlap','Two openings overlap on their wall.',[ref('openings',a.id),ref('openings',b.id)],{wallId:a.wallId});
      }
    }
  }
  for (const mesh of tables.meshes.values()) {
    if (mesh.replaces != null) {
      const baseline = mesh.replaces;
      if (!['rooms','walls','openings'].includes(baseline.group) || !text(baseline.id) || baseline.record?.id !== baseline.id || baseline.openings!=null&&!Array.isArray(baseline.openings)) {
        invalid('/model/meshes/'+mesh.id+'/replaces','Identify the original typed floor, wall or opening and retain its imported values.');
      }
      if (baseline.group==='openings') {
        const frame=baseline.wallFrame;
        if (!text(baseline.record.wallId) || !point(frame?.startMm) || !point(frame?.endMm) || !positive(frame?.thicknessMm)) {
          invalid('/model/meshes/'+mesh.id+'/replaces/wallFrame','An opening detail requires its original wall endpoints and thickness in millimeters.');
        }
      }
      if (baseline.finishColor!=null && !/^#[0-9a-f]{6}$/i.test(baseline.finishColor) ||
          baseline.finishMaterialIds!=null && (!baseline.finishColor || !Array.isArray(baseline.finishMaterialIds) || !baseline.finishMaterialIds.every(text))) {
        invalid('/model/meshes/'+mesh.id+'/replaces','A retained surface finish binds its imported color and optional source material IDs.');
      }
    }
    if (mesh.roomId != null) references('meshes',mesh.id,'roomId','rooms',mesh.roomId);
    if (mesh.levelId != null) {
      references('meshes',mesh.id,'levelId','levels',mesh.levelId);
      const room=tables.rooms.get(mesh.roomId);
      if (room && mesh.levelId!==room.levelId) add('incompatible_geometry','A room mesh must be on the same level as its room.',
        [ref('meshes',mesh.id),ref('rooms',room.id)],{field:'levelId'});
    }
    if ((!text(mesh.roomId) && !text(mesh.levelId)) || !text(mesh.assetRevision) || !Array.isArray(mesh.editableParameters) || !mesh.editableParameters.every(text) || mesh.positionMm!=null&&!point(mesh.positionMm,3) || mesh.yawDeg!=null&&!Number.isFinite(mesh.yawDeg)) invalid('/model/meshes/'+mesh.id,'Identify the retained mesh and its editable parameters and placement.');
  }
  for (const calibration of tables.calibrations.values()) {
    if (!text(calibration.floorPlanId) || !point(calibration.matrix,6) || calibration.matrix[0]*calibration.matrix[4]===calibration.matrix[1]*calibration.matrix[3]) invalid('/model/calibrations/'+calibration.id,'Identify the source floor plan and a nonsingular normalized-PNG to level-mm affine matrix.');
    references('calibrations',calibration.id,'levelId','levels',calibration.levelId);
  }
  for (const instance of design.instances) {
    const room = tables.rooms.get(instance.roomId);
    references('instances',instance.id,'roomId','rooms',instance.roomId);
    const asset = assets.get(instance.assetRevision);
    if (catalog && !asset) add('missing_reference','Furniture must identify a retained catalog asset.',[ref('instances',instance.id),ref('assets',instance.assetRevision)]);
    if (room?.polygonMm && asset?.placementEnvelope) {
      const envelope=asset.placementEnvelope;
      const boundary=wallMountFootprint(room,instance,tables.walls.get(instance.wallMount?.wallId),envelope);
      for (const box of envelope.solids??[envelope]) {
        const shape={widthMm:box.maxMm[0]-box.minMm[0],depthMm:box.maxMm[1]-box.minMm[1],
          offsetMm:[(box.maxMm[0]+box.minMm[0])/2,(box.maxMm[1]+box.minMm[1])/2]};
        if (!footprintFits(boundary,instance,shape)) {
          add('placement_bounds','A measured placement solid extends outside the room.',[ref('instances',instance.id),ref('rooms',room.id),ref('assets',asset.id)],{field:'roomId'});
          break;
        }
      }
    } else if (room?.polygonMm && asset?.widthMm && asset.depthMm) {
      if (!footprintFits(room,instance,asset)) add('placement_bounds','The furniture footprint extends outside the room.',[ref('instances',instance.id),ref('rooms',room.id),ref('assets',asset.id)],{field:'roomId'});
    } else if (room?.polygonMm && !insideRoom(roomToLevel(room,instance.xMm,instance.yMm),room.polygonMm)) add('placement_bounds','Furniture origin is outside the room polygon.',[ref('instances',instance.id),ref('rooms',room.id)],{field:'roomId'});
  }
  problems.push(...placementRelationships({design,assets,rooms:tables.rooms,walls:tables.walls,openings:byWall,roomToLevel,
    requireEnvelopes:model.placementValidationVersion===1}));
  checkConstraints({model,design,catalog},add);
  checkRecords(tables,add,references);
  return problems;
}

const renderablePlacementIssues = new Set(['placement_bounds','invalid_support','mount_contact','support_contact','floor_contact','wall_penetration','solid_overlap']);

// A private draft can display physically misplaced solids. Structural failures
// (missing references, invalid geometry, etc.) always stop the build.
export function validateProjectModel(model, records, design, catalog, draftDiagnostics) {
  const issues = modelRelationships(model,records,design,catalog);
  rejectIssues(issues,draftDiagnostics);
  return model;
}

function rejectIssues(issues,draftDiagnostics) {
  const issue = draftDiagnostics ? issues.find(item => !renderablePlacementIssues.has(item.kind)) : issues[0];
  if (issue) {
    const [{component,group,id}] = issue.entities;
    const documentationTopic=group==='openings'?'wall_openings':group==='constraints'?'spatial':'model';
    invalid('/'+component+'/'+group+'/@'+id+(issue.field?'/'+issue.field:''),issue.message,{...issue,documentationTopic});
  }
  if (draftDiagnostics) draftDiagnostics.push(...issues);
}

function requireModel(state) {
  if (!state.model) throw new DesignError(409,'editable_model_required','This revision has no database-owned editable house model.',{schemaVersion:1,documentationTopic:'model'});
  return state.model;
}
function findRecord(model, group, id) {
  const row = model[group]?.find(item => item.id===id);
  if (!row) throw new DesignError(404,'model_object_not_found','Unknown '+group+' ID.',{path:'/model/'+group,entityId:id,documentationTopic:'model'});
  return row;
}
function checkFields(edit, allowed, path='/operations', type=edit.type) {
  const unsupported = Object.keys(edit).find(key=>!allowed.includes(key));
  if (unsupported!==undefined) invalid(path+'/'+unsupported,'Unsupported field for '+type+'.');
}
const wallFields = ['startMm','endMm','heightMm','thicknessMm','boundaryAttachments','classification'];
const openingFields = ['offsetMm','widthMm','sillMm','heightMm'];
const doorFields = [...openingFields,'doorType','faceSide'];
function addOpening(kind,fields) {
  return {
    apply(state,edit) {
      checkFields(edit,['type','id','wallId',...fields]);
      const model = requireModel(state);
      findRecord(model,'walls',edit.wallId);
      const {type,...opening} = edit;
      model.openings.push({...structuredClone(opening),kind});
      return [edit.wallId,edit.id];
    },
    dependencies:(state,edit)=>wallFrame(state.model?.walls.find(w=>w.id===edit.wallId)),
  };
}
function editFields(state,edit,group,fields) {
  checkFields(edit,['type','id',...fields]);
  const row = findRecord(requireModel(state),group,edit.id);
  const changes = fields.filter(field=>Object.hasOwn(edit,field));
  if (!changes.length) invalid('/operations','Provide at least one editable field.');
  for (const field of changes) row[field] = structuredClone(edit[field]);
  return [row.id];
}
function wallFrame(wall) {
  return wall ? {startMm:wall.startMm,endMm:wall.endMm,heightMm:wall.heightMm,roomIds:wall.roomIds,levelId:wall.levelId??null} : null;
}
function openingFrame(state,edit) {
  const opening = state.model?.openings.find(row=>row.id===edit.id);
  return wallFrame(state.model?.walls.find(wall=>wall.id===opening?.wallId));
}
export function furnitureDependencies(state, roomId) {
  const room = state.model?.rooms.find(row=>row.id===roomId);
  return room ? {levelId:room.levelId,originMm:room.originMm??[0,0],yawDeg:room.yawDeg??0,polygonMm:room.polygonMm} : null;
}
function appendRecord(group) {
  return {
    component:'records',
    dependencies:(state,edit)=>edit.supersedesId ? state.records?.[group]?.find(row=>row.id===edit.supersedesId)??null : null,
    apply(state,edit,context={}) {
      requireModel(state);
      checkFields(edit,['type','record','supersedesId']);
      if (!record(edit.record) || !text(edit.record.id)) invalid('/operations/record','A new record requires a stable ID.');
      const row=structuredClone(edit.record);
      if (row.supersedesId!==undefined || row.supersededById!==undefined) invalid('/operations/record','Identify the previous record with the operation supersedesId.');
      state.records??={};
      const rows=state.records[group]??=[];
      if (rows.some(item=>item.id===row.id)) invalid('/operations/record/id','A correction must have a new stable ID.');
      if (group==='evidence' && ![row.assetId,row.sha256,row.sourcePath,row.sourceUrl].some(text)) invalid('/operations/record','Retain the original evidence file, immutable asset reference or source.');
      if (group==='measurements' && !Object.hasOwn(row,'normalizedMm')) invalid('/operations/record/normalizedMm','Supply millimeters or explicit null.');
      if (group==='permits' && (!text(row.status)||!text(row.scope))) invalid('/operations/record','Record the permit scope and its submission or review status.');
      if (group==='validations' && (!text(row.ruleRevision)||!text(row.inputRevisionId)||typeof row.valid!=='boolean')) invalid('/operations/record','Identify the exact input revision, rule revision and validation result.');
      if (context.actor!==undefined && group==='decisions') row.actor=structuredClone(context.actor);
      if (edit.supersedesId !== undefined) {
        const previous=findRecord(state.records,group,edit.supersedesId);
        if (previous.supersededById) invalid('/operations/supersedesId','The previous record has already been superseded.');
        if (group==='decisions') {
          if (previous.questionId!==row.questionId) invalid('/operations/record/questionId','A superseding decision must answer the same question.');
          if (previous.status==='accepted' && row.status!=='accepted') invalid('/operations/record/status','A proposal alone cannot supersede an accepted decision.');
          previous.status='superseded';
        }
        previous.supersededById=row.id;row.supersedesId=previous.id;
      }
      rows.push(row);
      return [row.id,...(edit.supersedesId?[edit.supersedesId]:[])];
    },
  };
}
export const modelEditTypes = {
  set_constraint: {
    apply(state,edit) {
      checkFields(edit,['type','constraint']);
      checkConstraint(edit.constraint,'/operations/constraint');
      const rows=requireModel(state).constraints??=[];
      const row=structuredClone(edit.constraint);
      const index=rows.findIndex(item=>item.id===row.id);
      const previous=rows[index];
      if (previous) rows[index]=row;
      else rows.push(row);
      return [...new Set([row.id,...row.instanceIds,...(previous?.instanceIds??[])])];
    },
  },
  remove_constraint: {
    apply(state,edit) {
      checkFields(edit,['type','id']);
      const model=requireModel(state),row=findRecord(model,'constraints',edit.id);
      model.constraints.splice(model.constraints.indexOf(row),1);
      return [row.id,...row.instanceIds];
    },
  },
  add_room: {
    apply(state,edit) {
      checkFields(edit,['type','id','name','levelId','polygonMm','originMm','yawDeg','finishId','outdoor']);
      const model=requireModel(state), {type,...room}=edit;
      requiredDesignString(room.id,'room ID');
      requiredDesignString(room.name,'room name',1024);
      if (model.rooms.some(r=>r.id===room.id)) invalid('/operations/id','Room ID already exists.');
      findRecord(model,'levels',room.levelId);
      if (!Array.isArray(room.polygonMm)) invalid('/operations/polygonMm','Supply a measured polygon in level-local millimeters.');
      model.rooms.push(structuredClone(room));
      return [room.id];
    },
  },
  add_catalog_asset: {
    component:'catalog',
    apply(state,edit) {
      requireModel(state);
      checkFields(edit,['type','id','name','widthMm','depthMm','heightMm','placementEnvelope']);
      const {id,name,widthMm,depthMm,heightMm}=edit;
      requiredDesignString(id,'catalog asset ID',1024);
      requiredDesignString(name,'catalog asset name',1024);
      const dimensions=[widthMm,depthMm,heightMm];
      if (!dimensions.every(n=>positive(n) && n<=100000)) invalid('/operations','Supply positive width, depth and height of at most 100000 mm.');
      const {placementEnvelope={support:'floor',minMm:[-widthMm/2,-depthMm/2,0],maxMm:[widthMm/2,depthMm/2,heightMm]}}=edit;
      if (!validPlacementEnvelope(placementEnvelope) ||
          Object.keys(placementEnvelope).some(key=>!['support','minMm','maxMm'].includes(key)) ||
          dimensions.some((size,i)=>Math.abs(placementEnvelope.maxMm[i]-placementEnvelope.minMm[i]-size)>1e-7)) {
        invalid('/operations/placementEnvelope','Supply one floor or wall cuboid matching the asset dimensions.');
      }
      const catalog=state.catalog??={schemaVersion:1,assets:[]};
      if (!record(catalog)) invalid('/catalog','Expected an asset catalog.');
      const assets=catalog.assets??=[];
      if (assets.some(asset=>asset.id===id)) invalid('/operations/id','Catalog asset ID already exists.');
      const asset={id,name,widthMm,depthMm,heightMm,placementEnvelope:structuredClone(placementEnvelope)};
      if (state.viewer?.renderer==='turnkey-native' && !state.source) asset.format='turnkey-measured-box';
      assets.push(asset);
      return [id];
    },
  },
  update_catalog_asset: {
    component:'catalog',
    dependencies:(state,edit)=>state.catalog?.assets?.find(asset=>asset.id===edit.id)??null,
    apply(state,edit) {
      requireModel(state);
      checkFields(edit,['type','id','placementEnvelope']);
      const {id,placementEnvelope}=edit;
      requiredDesignString(id,'catalog asset ID',1024);
      const asset=state.catalog?.assets?.find(item=>item.id===id);
      if (!asset) invalid('/operations/id','Unknown catalog asset ID.',{assetRevision:id});
      if (!validPlacementEnvelope(placementEnvelope) ||
          Object.keys(placementEnvelope).some(key=>!['support','minMm','maxMm','solids'].includes(key)) ||
          placementEnvelope.solids?.some(box=>Object.keys(box).some(key=>!['minMm','maxMm'].includes(key)))) {
        invalid('/operations/placementEnvelope','Supply floor or wall support, finite asset-local bounds and optional solid boxes contained within those bounds.');
      }
      // A native measured box uses the envelope itself as its visible mesh.
      if (asset.format==='turnkey-measured-box' && !asset.sha256 &&
          (placementEnvelope.solids || ['minMm','maxMm'].some(key=>placementEnvelope[key].some((v,i)=>v!==asset.placementEnvelope?.[key]?.[i])))) {
        invalid('/operations/placementEnvelope','Keep the existing single cuboid bounds for a native measured box.');
      }
      asset.placementEnvelope=structuredClone(placementEnvelope);
      return [id];
    },
  },
  add_evidence:appendRecord('evidence'),
  add_measurement:appendRecord('measurements'),
  record_decision:appendRecord('decisions'),
  record_permit:appendRecord('permits'),
  record_validation:appendRecord('validations'),
  add_wall:{
    apply(state,edit) {
      checkFields(edit,['type','id','name','roomIds','levelId','finishId',...wallFields]);
      const model=requireModel(state),{type,...wall}=edit;
      if (model.walls.some(w=>w.id===edit.id)) invalid('/operations/id','Wall ID already exists.');
      model.walls.push(structuredClone(wall));
      return [wall.id,...(wall.roomIds??[])];
    },
  },
  set_room_footprint:{
    apply(state,edit) {
      if (!Array.isArray(edit.polygonMm)) invalid('/operations/polygonMm','Supply a measured polygon in level-local millimeters.');
      return editFields(state,edit,'rooms',['polygonMm','originMm','yawDeg','outdoor']);
    },
  },
  add_window:addOpening('window',openingFields),
  add_door:addOpening('door',doorFields),
  resize_wall: {
    apply:(state,edit)=>editFields(state,edit,'walls',wallFields),
  },
  set_wall_finish: {
    dependencies:(state,edit)=>state.model?.finishes?.find(finish=>finish.id===edit.finishId)??null,
    apply(state,edit) {
      checkFields(edit,['type','id','finishId']);
      requiredDesignString(edit.id,'wall ID',1024);
      requiredDesignString(edit.finishId,'finish ID',1024);
      const model=requireModel(state), wall=findRecord(model,'walls',edit.id);
      if (hasProjectSource(state)) {
        throw new DesignError(409,'source_build_required','Change the wall finish in the source project and review the build.',{documentationTopic:'source_authoring'});
      }
      const mesh=model.meshes?.find(({replaces})=>replaces?.group==='walls' && replaces.id===wall.id);
      if (mesh) {
        throw new DesignError(409,'retained_wall_finish','This wall has a retained replacement mesh. Review its authored materials before changing the finish.',
          {documentationTopic:'walls',entityId:wall.id,meshId:mesh.id});
      }
      wall.finishId=findRecord(model,'finishes',edit.finishId).id;
      return [wall.id];
    },
  },
  edit_opening: {
    apply(state,edit) {
      const opening=findRecord(requireModel(state),'openings',edit.id);
      const ids=editFields(state,edit,'openings',opening.kind==='door'?doorFields:openingFields);
      if (edit.doorType===null) {
        if (edit.faceSide!==undefined) invalid('/operations/faceSide','Omit faceSide when clearing the door type.');
        delete opening.doorType;
        delete opening.faceSide;
      }
      return ids;
    },
    dependencies:openingFrame,
  },
  remove_opening: {
    apply(state,edit) {
      checkFields(edit,['type','id']);
      const model=requireModel(state),row=findRecord(model,'openings',edit.id);
      model.openings.splice(model.openings.indexOf(row),1);
      return [row.wallId,edit.id];
    },
  },
  remove_wall: {
    apply(state,edit) {
      checkFields(edit,['type','id']);
      const model=requireModel(state),wall=findRecord(model,'walls',edit.id);
      const openings=model.openings.filter(row=>row.wallId===edit.id);
      model.openings=model.openings.filter(row=>row.wallId!==edit.id);
      model.walls.splice(model.walls.indexOf(wall),1);
      return [edit.id,...openings.map(o=>o.id)];
    },
    dependencies:(state,edit)=>state.model?.openings.filter(row=>row.wallId===edit.id)??[],
  },
};

function editFurniture(state,edit) {
  const instances = state.design.instances;
  if (edit.type==='place_furniture') {
    checkFields(edit,['type','instance']);
    if (!record(edit.instance)) invalid('/operations/instance','Supply a furniture instance.');
    checkFields(edit.instance,designInstanceFields,'/operations/instance',edit.type);
    instances.push(structuredClone(edit.instance));
  } else {
    const instance = instances.find(row=>row.id===edit.id);
    if (!instance) invalid('/operations/id','Unknown furniture instance.');
    if (edit.type==='remove_furniture') {
      checkFields(edit,['type','id']);
      instances.splice(instances.indexOf(instance),1);
      return;
    }
    checkFields(edit,['type','id','pose']);
    if (!record(edit.pose) || !Object.keys(edit.pose).length) invalid('/operations/pose','Supply furniture pose fields.');
    checkFields(edit.pose,designPoseFields,'/operations/pose',edit.type);
    Object.assign(instance,edit.pose);
  }
  const id=edit.type==='place_furniture'?edit.instance.id:edit.id;
  requirePlacementFrame(state,instances.find(row=>row.id===id));
}

const immutableStates=new WeakSet();
export const isImmutableModelState=state=>immutableStates.has(state);

function freezeTree(value) {
  if (value && typeof value==='object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeTree(child);
    Object.freeze(value);
  }
  return value;
}
function retainState(state) {
  freezeTree(state);
  immutableStates.add(state);
  return state;
}
export function createImmutableModelState(state) {
  const isolated=structuredClone(state);
  validateProjectModel(isolated.model,isolated.records,isolated.design,isolated.catalog);
  return retainState(isolated);
}

function applyOperations(state,operations,immutable,draftDiagnostics) {
  requireModel(state);
  if (!Array.isArray(operations) || !operations.length || operations.length>100) invalid('/operations','Supply 1–100 typed edits.');
  const next=immutable ? {...state} : structuredClone(state);
  let recordsOnly=true;
  for (const edit of operations) {
    if (!record(edit) || !text(edit.type)) invalid('/operations','Supply typed edit objects.');
    const descriptor=Object.hasOwn(modelEditTypes,edit.type) ? modelEditTypes[edit.type] : null;
    const component=descriptor ? descriptor.component??'model' : 'design';
    if (!descriptor && !['place_furniture','move_furniture','remove_furniture'].includes(edit.type)) invalid('/operations/type','Unsupported model edit: '+edit.type);
    if (component!=='records') recordsOnly=false;
    if (immutable && next[component]===state[component]) next[component]=structuredClone(state[component]);
    if (descriptor) descriptor.apply(next,edit);
    else editFurniture(next,edit);
  }
  // A working copy may contain outstanding geometry issues. Review will
  // still require a strict build if anything affecting the scene has changed.
  if (recordsOnly && (immutable || draftDiagnostics)) validateProjectRecords(next.model,next.records);
  else {
    next.design=normalizeDesignSnapshot(next.design);
    validateProjectModel(next.model,next.records,next.design,next.catalog,draftDiagnostics);
  }
  return immutable ? retainState(next) : next;
}
export function applyImmutableModelOperations(state,operations) {
  if (!immutableStates.has(state)) throw new TypeError('An isolated, validated model state is required.');
  return applyOperations(state,operations,true);
}
export function applyModelOperations(state,operations,draftDiagnostics) {
  return applyOperations(state,operations,false,draftDiagnostics);
}

export function getModelRoomContext(state,roomId) {
  const model=requireModel(state),room=findRecord(model,'rooms',roomId),level=findRecord(model,'levels',room.levelId);
  const walls=model.walls.filter(wall=>wall.roomIds.includes(roomId));
  const wallIds=new Set(walls.map(wall=>wall.id)),openings=model.openings.filter(o=>wallIds.has(o.wallId));
  const meshes=(model.meshes??[]).filter(m=>m.roomId===roomId);
  const furniture=state.design.instances.filter(i=>i.roomId===roomId);
  const placed=new Set(furniture.map(item=>item.id));
  const constraints=constraintResults(state).filter(rule=>rule.instanceIds.some(id=>placed.has(id)));
  const ids=new Set([roomId,...walls.concat(openings,meshes,furniture,constraints).map(o=>o.id)]);
  const finishIds=new Set([room.finishId,...walls.map(w=>w.finishId)]);
  const records={};
  const relevant=r=>r.roomId===roomId || r.roomIds?.includes(roomId) || [r.objectId,r.featureId,...(r.objectIds??[]),...(r.affectedObjectIds??[])].some(id=>ids.has(id));
  for (const group of recordGroups) records[group]=(state.records?.[group]??[]).filter(relevant);
  const evidenceIds=new Set(Object.values(records).flat().flatMap(r=>r.evidenceIds??[]));
  for (const wall of walls) for (const attachment of wall.boundaryAttachments??[]) {
    if (attachment.roomId===roomId && attachment.evidenceId) evidenceIds.add(attachment.evidenceId);
  }
  records.evidence=(state.records?.evidence??[]).filter(r=>relevant(r)||evidenceIds.has(r.id));
  const importedContext=state.context?.repositoryCommit && state.context.repositoryCommit===state.repository?.commit
    ? state.context.rooms?.[roomId]??null : null;
  const memberships=(state.boards?.memberships??[]).filter(m=>m.roomId===roomId);
  const pinIds=new Set(memberships.map(m=>m.pinId));
  const pins=(state.boards?.pins??[]).filter(p=>pinIds.has(p.id)||ids.has(p.objectId));
  return structuredClone({room,level,walls,openings,meshes,finishes:(model.finishes??[]).filter(f=>finishIds.has(f.id)),calibrations:(model.calibrations??[]).filter(c=>c.levelId===room.levelId),furniture,constraints,records,importedContext,references:{memberships,pins},units:'millimeters',validation:{valid:modelRelationships(model,state.records,state.design,state.catalog).length===0}});
}
