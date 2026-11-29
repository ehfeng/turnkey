import { DesignError, normalizeDesignSnapshot, requiredDesignString } from './design.mjs';
import { validateRoomPolygon } from './project-board.mjs';

const groups = ['levels', 'rooms', 'walls', 'openings', 'finishes', 'meshes', 'calibrations'];
const recordGroups = ['decisions', 'measurements', 'evidence', 'permits', 'validations'];
const point = (value, n = 2) => Array.isArray(value) && value.length === n && value.every(Number.isFinite);
const positive = n => Number.isFinite(n) && n > 0;
const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = v => typeof v === 'string' && !!v.trim();
const wallLength = wall => Math.hypot(wall.endMm[0] - wall.startMm[0], wall.endMm[1] - wall.startMm[1]);
const ref = (group, id) => ({component: group === 'instances' ? 'design' : recordGroups.includes(group) ? 'records' : 'model', group, id});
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

function insideRoom([x,y], polygon) {
  let inside = false;
  for (let i=0, j=polygon.length-1; i<polygon.length; j=i++) {
    const [ax,ay] = polygon[j], [bx,by] = polygon[i];
    if ((x-ax)*(by-ay) === (y-ay)*(bx-ax) && (x-ax)*(x-bx)<=0 && (y-ay)*(y-by)<=0) return true;
    if ((ay>y)!==(by>y) && x < ax + (bx-ax)*(y-ay)/(by-ay)) inside = !inside;
  }
  return inside;
}

// Room-local furniture poses use the room frame; footprints and wall endpoints are level-local.
export function roomToLevel(room, x, y) {
  const angle = (room.yawDeg ?? 0) * Math.PI/180;
  const [ox,oy] = room.originMm ?? [0,0];
  return [ox+x*Math.cos(angle)-y*Math.sin(angle),oy+x*Math.sin(angle)+y*Math.cos(angle)];
}

export function calibratedPlanPoint(calibration, u, v) {
  if (!Number.isFinite(u) || !Number.isFinite(v) || u<0 || u>1 || v<0 || v>1) invalid('/model/calibrations','Normalized PNG coordinates must be within [0,1].');
  const [a,b,c,d,e,f] = calibration.matrix;
  return [a*u+b*v+c,d*u+e*v+f];
}

// Each relational problem identifies all records that must agree. Merge review uses the
// same checks as publication, so a resolution can retain or restore a dependency.
export function modelRelationships(model, records = {}, design = {instances:[]}) {
  if (!record(model) || model.schemaVersion !== 1) invalid('/model/schemaVersion','Expected model schema version 1.');
  if (!record(records)) invalid('/records','Expected a records object.');
  const tables = {};
  for (const group of groups) tables[group] = indexed(model[group] ?? (['finishes','meshes','calibrations'].includes(group) ? [] : null), '/model/'+group);
  for (const group of recordGroups) tables[group] = indexed(records[group] ?? [], '/records/'+group);
  const problems = [];
  const add = (kind,message,entities,details={}) => problems.push({kind,message,entities,...details});
  function references(group, id, field, destination, value) {
    if (!tables[destination].has(value)) add('missing_reference',field+' must identify a retained '+destination+' record.',[ref(group,id),ref(destination,value)],{field});
  }
  for (const level of tables.levels.values()) {
    if (!text(level.name) || !Number.isFinite(level.elevationMm)) invalid('/model/levels/'+level.id,'A level requires a name and elevationMm.');
  }
  for (const room of tables.rooms.values()) {
    if (!text(room.name) || !text(room.levelId)) invalid('/model/rooms/'+room.id,'A room requires a name and levelId.');
    references('rooms',room.id,'levelId','levels',room.levelId);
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
    if (!point(wall.startMm) || !point(wall.endMm) || !positive(wallLength(wall)) || !positive(wall.heightMm) || !positive(wall.thicknessMm)) invalid('/model/walls/'+wall.id,'Wall endpoints must be distinct with positive thickness and height in millimeters.');
  }
  for (const group of ['walls','rooms']) for (const row of tables[group].values()) {
    if (row.finishId != null) references(group,row.id,'finishId','finishes',row.finishId);
  }
  const byWall = new Map();
  for (const opening of tables.openings.values()) {
    const {id,wallId,offsetMm,widthMm,sillMm,heightMm} = opening;
    if (!text(wallId) || !['door','window'].includes(opening.kind) || !Number.isFinite(offsetMm) || offsetMm<0 || !Number.isFinite(sillMm) || sillMm<0 || !positive(widthMm) || !positive(heightMm)) invalid('/model/openings/'+id,'Provide a wall, door/window kind, positive dimensions and nonnegative offset and sill in millimeters.');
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
      if (!['rooms','walls'].includes(baseline.group) || !text(baseline.id) || baseline.record?.id !== baseline.id || baseline.openings!=null&&!Array.isArray(baseline.openings)) {
        invalid('/model/meshes/'+mesh.id+'/replaces','Identify the original typed floor or wall record and retain its imported values.');
      }
    }
    if (mesh.roomId != null) references('meshes',mesh.id,'roomId','rooms',mesh.roomId);
    if (mesh.levelId != null) references('meshes',mesh.id,'levelId','levels',mesh.levelId);
    if ((!text(mesh.roomId) && !text(mesh.levelId)) || !text(mesh.assetRevision) || !Array.isArray(mesh.editableParameters) || !mesh.editableParameters.every(text) || mesh.positionMm!=null&&!point(mesh.positionMm,3) || mesh.yawDeg!=null&&!Number.isFinite(mesh.yawDeg)) invalid('/model/meshes/'+mesh.id,'Identify the retained mesh and its editable parameters and placement.');
  }
  for (const calibration of tables.calibrations.values()) {
    if (!text(calibration.floorPlanId) || !point(calibration.matrix,6) || calibration.matrix[0]*calibration.matrix[4]===calibration.matrix[1]*calibration.matrix[3]) invalid('/model/calibrations/'+calibration.id,'Identify the source floor plan and a nonsingular normalized-PNG to level-mm affine matrix.');
    references('calibrations',calibration.id,'levelId','levels',calibration.levelId);
  }
  for (const instance of design.instances) {
    const room = tables.rooms.get(instance.roomId);
    references('instances',instance.id,'roomId','rooms',instance.roomId);
    if (room?.polygonMm && !insideRoom(roomToLevel(room,instance.xMm,instance.yMm),room.polygonMm)) add('placement_bounds','Furniture origin is outside the room polygon.',[ref('instances',instance.id),ref('rooms',room.id)],{field:'roomId'});
  }
  const answers = new Map();
  for (const decision of tables.decisions.values()) {
    if (!text(decision.questionId) || !['accepted','proposed','superseded'].includes(decision.status) || !text(decision.choice)) invalid('/records/decisions/'+decision.id,'A decision requires a stable questionId, status, and choice.');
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
  return problems;
}

export function validateProjectModel(model, records, design) {
  const issue = modelRelationships(model,records,design)[0];
  if (issue) {
    const [{component,group,id}] = issue.entities;
    invalid('/'+component+'/'+group+'/@'+id+(issue.field?'/'+issue.field:''),issue.message,{...issue,documentationTopic:group==='openings'?'wall_openings':'model'});
  }
  return model;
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
function checkFields(edit, allowed) {
  const unsupported = Object.keys(edit).find(key=>!allowed.includes(key));
  if (unsupported) invalid('/operations/'+unsupported,'Unsupported field for '+edit.type+'.');
}
const wallFields = ['startMm','endMm','heightMm','thicknessMm'];
const openingFields = ['offsetMm','widthMm','sillMm','heightMm'];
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
export const modelEditTypes = {
  add_window: {
    apply(state,edit) {
      checkFields(edit,['type','id','wallId',...openingFields]);
      const model = requireModel(state);
      findRecord(model,'walls',edit.wallId);
      const {type,...opening} = edit;
      model.openings.push({...structuredClone(opening),kind:'window'});
      return [edit.wallId,edit.id];
    },
    dependencies:(state,edit)=>wallFrame(state.model?.walls.find(w=>w.id===edit.wallId)),
  },
  resize_wall: {
    apply:(state,edit)=>editFields(state,edit,'walls',wallFields),
  },
  edit_opening: {
    apply:(state,edit)=>editFields(state,edit,'openings',openingFields),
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
    checkFields(edit.pose,['xMm','yMm','zMm','yawDeg','roomId']);
    Object.assign(instance,edit.pose);
  }
  const id=edit.type==='place_furniture'?edit.instance.id:edit.id;
  const room=findRecord(state.model,'rooms',instances.find(row=>row.id===id).roomId);
  if (!room.polygonMm) invalid('/model/rooms/'+room.id+'/polygonMm','A measured room footprint is required to validate this placement.');
}

export function applyModelOperations(state,operations) {
  requireModel(state);
  if (!Array.isArray(operations) || !operations.length || operations.length>100) invalid('/operations','Supply 1–100 typed edits.');
  const next=structuredClone(state);
  for (const edit of operations) {
    if (!record(edit) || !text(edit.type)) invalid('/operations','Supply typed edit objects.');
    if (Object.hasOwn(modelEditTypes,edit.type)) modelEditTypes[edit.type].apply(next,edit);
    else if (['place_furniture','move_furniture','remove_furniture'].includes(edit.type)) editFurniture(next,edit);
    else invalid('/operations/type','Unsupported model edit: '+edit.type);
  }
  next.design=normalizeDesignSnapshot(next.design);
  validateProjectModel(next.model,next.records,next.design);
  return next;
}

export function getModelRoomContext(state,roomId) {
  const model=requireModel(state),room=findRecord(model,'rooms',roomId),level=findRecord(model,'levels',room.levelId);
  const walls=model.walls.filter(wall=>wall.roomIds.includes(roomId));
  const wallIds=new Set(walls.map(wall=>wall.id)),openings=model.openings.filter(o=>wallIds.has(o.wallId));
  const meshes=(model.meshes??[]).filter(m=>m.roomId===roomId);
  const furniture=state.design.instances.filter(i=>i.roomId===roomId);
  const ids=new Set([roomId,...walls.concat(openings,meshes,furniture).map(o=>o.id)]);
  const finishIds=new Set([room.finishId,...walls.map(w=>w.finishId)]);
  const records={};
  for (const group of recordGroups) {
    records[group]=(state.records?.[group]??[]).filter(r=>r.roomId===roomId || r.roomIds?.includes(roomId) || [r.objectId,...(r.objectIds??[]),...(r.affectedObjectIds??[])].some(id=>ids.has(id)));
  }
  const memberships=(state.boards?.memberships??[]).filter(m=>m.roomId===roomId);
  const pinIds=new Set(memberships.map(m=>m.pinId));
  const pins=(state.boards?.pins??[]).filter(p=>pinIds.has(p.id)||ids.has(p.objectId));
  return structuredClone({room,level,walls,openings,meshes,finishes:(model.finishes??[]).filter(f=>finishIds.has(f.id)),calibrations:(model.calibrations??[]).filter(c=>c.levelId===room.levelId),furniture,records,references:{memberships,pins},units:'millimeters',validation:{valid:modelRelationships(model,state.records,state.design).length===0}});
}
