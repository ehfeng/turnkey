import {normalizeDesignSnapshot} from './design.mjs';
import {applyModelOperations, roomToLevel, validateProjectModel} from './project-model.mjs';
import {copy, equal, projectError} from './project.mjs';

export const designEditTypes = [
  'place_furniture', 'move_furniture', 'remove_furniture', 'set_room_footprint',
  'add_wall', 'resize_wall', 'remove_wall', 'add_door', 'add_window', 'edit_opening', 'remove_opening',
];

const fields = {
  rooms: ['id','name','levelId','polygonMm','originMm','yawDeg','finishId'],
  walls: ['id','roomIds','levelId','startMm','endMm','thicknessMm','heightMm','finishId','name'],
  openings: ['id','kind','wallId','offsetMm','widthMm','heightMm','sillMm','doorType','faceSide'],
  instances: ['id','assetRevision','roomId','xMm','yMm','zMm','yawDeg','wallMount','supportInstanceId'],
};
const pick = (row, keys) => Object.fromEntries(keys.filter(key => Object.hasOwn(row,key)).map(key => [key,row[key]]));
const rows = (state, group) => group === 'instances' ? state.design.instances : state.model[group];
const byId = list => new Map(list.map(row => [row.id,row]));
const changeId = (group, id) => group + ':' + id;

// Catalog revisions can encode source paths. Aliases belong to one frozen
// publication and are resolved against that exact private revision at merge.
function placedAssets(state, comparisonBase) {
  const catalog = byId(state.catalog?.assets ?? []);
  // Keep both sides of a comparison in the same catalog. Removing the first
  // chair must not renumber every surviving placement.
  const revisions = new Set();
  for (const item of comparisonBase?.design.instances ?? []) revisions.add(item.assetRevision);
  for (const item of state.design.instances) revisions.add(item.assetRevision);
  return [...revisions].map((revision,index) => ({
    id:'item-' + (index+1), revision, asset:catalog.get(revision) ?? {},
  }));
}

function publicAsset({id, asset}) {
  const result = {id, ...pick(asset,['widthMm','depthMm','offsetMm'])};
  const name = [asset.name,asset.label].find(value => typeof value === 'string' && value.trim());
  if (name) result.name = name;
  if (Number.isFinite(asset.heightMm)) result.heightMm = asset.heightMm;
  const envelope = asset.placementEnvelope;
  if (envelope) {
    result.placementEnvelope = pick(envelope,['minMm','maxMm','support']);
    if (envelope.solids) result.placementEnvelope.solids = envelope.solids.map(box => pick(box,['minMm','maxMm']));
  }
  return result;
}

function publicWall(wall) {
  const result = pick(wall,fields.walls);
  if (typeof result.name !== 'string') delete result.name;
  if (wall.boundaryAttachments) {
    result.boundaryAttachments = wall.boundaryAttachments.map(span => ({
      ...pick(span,['id','roomId','edgeIndex','fromMm','toMm','toleranceMm']), sourceRef:'published geometry',
    }));
  }
  return result;
}

// This is an independent editable plan. Omit the private revision graph, mesh
// references, source parameters, photos, calibration files and evidence.
export function publicDesign(state, comparisonBase) {
  if (!state.model) throw projectError(409,'editable_model_required','Publish a saved design with a measured house model.');
  const model = state.model;
  const assets = placedAssets(state,comparisonBase);
  const aliases = new Map(assets.map(item => [item.revision,item.id]));
  const design = normalizeDesignSnapshot(state.design);
  design.geometryRevision = 'published';
  for (const item of design.instances) item.assetRevision = aliases.get(item.assetRevision);
  const snapshot = copy({
    model:{
      ...pick(model,['schemaVersion','placementValidationVersion']),
      levels:model.levels.map(level => pick(level,['id','name','elevationMm'])),
      rooms:model.rooms.map(room => pick(room,fields.rooms)),
      walls:model.walls.map(publicWall),
      openings:model.openings.map(opening => pick(opening,fields.openings)),
      finishes:(model.finishes ?? []).map(finish => pick(finish,['id','color'])),
      meshes:[],
    },
    design, catalog:{schemaVersion:1,assets:assets.map(publicAsset)}, records:{},
  });
  validateProjectModel(snapshot.model,snapshot.records,snapshot.design,snapshot.catalog);
  return snapshot;
}

export function editDesign(state, edits) {
  if (!Array.isArray(edits) || edits.some(edit => !designEditTypes.includes(edit?.type))) {
    throw projectError(400,'unsupported_edit','Edit a room footprint, wall, door, window or furniture placement.');
  }
  for (const edit of edits) {
    if (Object.hasOwn(edit,'boundaryAttachments')) {
      throw projectError(400,'unsupported_edit','Keep the recorded boundary references when editing a public wall.');
    }
    if (Object.hasOwn(edit,'name') && typeof edit.name !== 'string') {
      throw projectError(400,'invalid_edit','Provide a text label for the wall.');
    }
  }
  return applyModelOperations(state,copy(edits));
}

const number = value => Number(value.toFixed(2));
const mm = value => number(value) + ' mm';
const length = wall => Math.hypot(wall.endMm[0]-wall.startMm[0],wall.endMm[1]-wall.startMm[1]);
const distance = (a,b) => Math.hypot(b[0]-a[0],b[1]-a[1]);
const position = point => '(' + point.map(number).join(', ') + ') mm';
const label = id => id.replace(/[_-]+/g,' ').trim();

function wallLabel(wall,state,rooms,levelId) {
  if (wall.name) return wall.name;
  const name = label(wall.id);
  if (name.length > 30 || !/[a-z]/i.test(name)) {
    const levelWalls = state.model.walls.filter(candidate =>
      (candidate.levelId ?? rooms.get(candidate.roomIds[0])?.levelId) === levelId);
    return 'Wall ' + (levelWalls.indexOf(wall)+1);
  }
  return name[0].toUpperCase() + name.slice(1) + (/\bwall\b/i.test(name) ? '' : ' wall');
}

function movement(start,end) {
  const dx = number(end[0]-start[0]), dy = number(end[1]-start[1]);
  const direction = [];
  if (dx) direction.push(dx>0?'right':'left');
  if (dy) direction.push(dy>0?'up':'down');
  return 'Moved ' + mm(distance(start,end)) + (direction.length ? ' ' + direction.join(' and ') + ' on plan' : '');
}

function area(room) {
  const polygon = room.polygonMm;
  if (!polygon) return 'Unmeasured';
  const doubleArea = polygon.reduce((sum,[x,y],i) => {
    const [nextX,nextY] = polygon[(i+1)%polygon.length];
    return sum + x*nextY - y*nextX;
  },0);
  return number(Math.abs(doubleArea)/2e6) + ' m²';
}

function differences(before, after, labels) {
  const parts = [];
  for (const [field,name] of Object.entries(labels)) {
    if (before[field] !== after[field]) parts.push(name + ' ' + number(before[field]) + ' → ' + mm(after[field]));
  }
  return parts;
}

function roomDetails(before,after) {
  const parts = [];
  if (!equal(before.polygonMm,after.polygonMm)) {
    parts.push(area(before) === area(after) ? 'Reshaped footprint · ' + area(after) : area(before) + ' → ' + area(after));
  }
  if (!equal(before.originMm ?? [0,0],after.originMm ?? [0,0])) parts.push('Origin moved to ' + position(after.originMm));
  if ((before.yawDeg ?? 0) !== (after.yawDeg ?? 0)) parts.push('Room angle ' + (before.yawDeg ?? 0) + '° → ' + after.yawDeg + '°');
  return parts;
}

function wallDetails(before,after) {
  const wall = after ?? before;
  if (!before || !after) return [mm(length(wall)) + ' long', mm(wall.heightMm) + ' high', mm(wall.thicknessMm) + ' thick'];
  const parts = differences(before,after,{heightMm:'Height',thicknessMm:'Thickness'});
  if (length(before) !== length(after)) parts.push('Length ' + number(length(before)) + ' → ' + mm(length(after)));
  const shifted = !equal(before.startMm,after.startMm) &&
    after.startMm.every((value,i) => value-before.startMm[i] === after.endMm[i]-before.endMm[i]);
  if (shifted) parts.push(movement(before.startMm,after.startMm));
  else {
    if (!equal(before.startMm,after.startMm)) parts.push('Start moved to ' + position(after.startMm));
    if (!equal(before.endMm,after.endMm)) parts.push('End moved to ' + position(after.endMm));
  }
  if (before.finishId !== after.finishId) parts.push('Finish changed');
  if (!equal(before.roomIds,after.roomIds)) parts.push('Adjoining rooms changed');
  if (before.name !== after.name) parts.push('Renamed');
  return parts;
}

function openingDetails(before,after) {
  const door = row => row.doorType ? 'Sliding (' + (row.faceSide ?? 'right') + ')' : 'Plain';
  const row = after ?? before;
  if (!before || !after) {
    const parts = [number(row.widthMm) + ' × ' + mm(row.heightMm), mm(row.offsetMm) + ' from wall start'];
    if (row.sillMm) parts.push('Sill ' + mm(row.sillMm));
    if (row.doorType) parts.push(door(row));
    return parts;
  }
  const parts = differences(before,after,{widthMm:'Width',heightMm:'Height',offsetMm:'Offset',sillMm:'Sill'});
  if (before.wallId !== after.wallId) parts.push('Moved from ' + label(before.wallId));
  if (before.kind !== after.kind) parts.push('Replaced ' + before.kind);
  if (door(before) !== door(after)) parts.push(door(before) + ' → ' + door(after));
  return parts;
}

function furnitureDetails(before,after,rooms,assets) {
  const row = after ?? before;
  if (!before || !after) {
    const parts = ['At ' + position([row.xMm,row.yMm]), 'Angle ' + number(row.yawDeg) + '°'];
    if (row.zMm) parts.push('Height ' + mm(row.zMm));
    return parts;
  }
  const parts = [];
  if (before.assetRevision !== after.assetRevision) parts.push('Replaces ' + (assets.get(before.assetRevision)?.name || 'previous item'));
  if (before.roomId !== after.roomId) parts.push(rooms.get(before.roomId).name + ' → ' + rooms.get(after.roomId).name);
  else if (before.xMm !== after.xMm || before.yMm !== after.yMm) {
    const room = rooms.get(row.roomId);
    parts.push(movement(roomToLevel(room,before.xMm,before.yMm),roomToLevel(room,after.xMm,after.yMm)));
  }
  if (before.yawDeg !== after.yawDeg) parts.push('Angle ' + number(before.yawDeg) + '° → ' + number(after.yawDeg) + '°');
  if (before.zMm !== after.zMm) parts.push('Height ' + number(before.zMm) + ' → ' + mm(after.zMm));
  if (before.supportInstanceId !== after.supportInstanceId) parts.push('Support changed');
  if (!equal(before.wallMount ?? null,after.wallMount ?? null)) parts.push('Wall mount changed');
  return parts;
}

// One selectable change per object. Hundreds of drag gestures collapse to a
// single displacement, and an experiment undone before submission disappears.
export function designChanges(base,after) {
  const rooms = byId(after.model.rooms);
  const assets = byId(after.catalog.assets);
  const oldWalls = byId(base.model.walls), newWalls = byId(after.model.walls);
  const changes = [];
  for (const group of Object.keys(fields)) {
    const previous = byId(rows(base,group)), current = byId(rows(after,group));
    for (const objectId of new Set([...previous.keys(),...current.keys()])) {
      const before = previous.get(objectId) ?? null, next = current.get(objectId) ?? null;
      if (equal(before,next)) continue;
      const row = next ?? before;
      const wall = group === 'openings' ? (next ? newWalls.get(next.wallId) : oldWalls.get(before.wallId)) : null;
      const roomIds = new Set([...(row.roomIds ?? wall?.roomIds ?? []),row.roomId,before?.roomId]);
      if (group === 'rooms') roomIds.add(objectId);
      if (before?.wallId) for (const id of oldWalls.get(before.wallId).roomIds) roomIds.add(id);
      roomIds.delete(undefined);
      const roomId = roomIds.values().next().value ?? null;
      const levelId = row.levelId ?? wall?.levelId ?? rooms.get(roomId)?.levelId ?? null;
      let title, parts;
      if (group === 'rooms') {
        title = row.name + ' floor plan';
        parts = roomDetails(before,next);
      } else if (group === 'walls') {
        title = wallLabel(row,next?after:base,rooms,levelId);
        parts = wallDetails(before,next);
      } else if (group === 'openings') {
        title = (row.kind === 'door' ? 'Door' : 'Window') + ' · ' + wallLabel(wall,next?after:base,rooms,levelId);
        parts = openingDetails(before,next);
      } else {
        title = assets.get(row.assetRevision)?.name || label(objectId);
        parts = furnitureDetails(before,next,rooms,assets);
      }
      const kind = !before ? 'added' : !next ? 'removed' : 'modified';
      changes.push({id:changeId(group,objectId),kind,group,objectId,roomId,roomIds:[...roomIds],levelId,
        title,detail:parts.join(' · ') || 'Updated ' + title,before,after:next});
    }
  }
  return changes;
}

function selectedChanges(base, after, ids) {
  const changes = designChanges(base,after);
  const valid = new Set(changes.map(change => change.id));
  if (!Array.isArray(ids) || new Set(ids).size !== ids.length || ids.some(id => !valid.has(id))) {
    throw projectError(400,'invalid_selection','Select each change once from the current comparison.');
  }
  const selected = new Set(ids);
  const included = changes.filter(change => selected.has(change.id));
  const candidate = copy(base);
  for (const change of included) {
    if (change.group === 'walls' && change.before && change.after &&
        !equal(change.before.boundaryAttachments ?? [],change.after.boundaryAttachments ?? [])) {
      throw projectError(400,'boundary_change','Use a new wall ID when replacing a surveyed wall.');
    }
    const list = rows(candidate,change.group);
    if (!change.before) list.push(copy(change.after));
    else {
      const index = list.findIndex(row => row.id === change.objectId);
      if (change.after) list[index] = copy(change.after);
      else list.splice(index,1);
    }
  }
  try {
    validateProjectModel(candidate.model,candidate.records,candidate.design,candidate.catalog);
  } catch (error) {
    const entities = error.details?.entities ?? [];
    const missing = changes.filter(change => !selected.has(change.id) &&
      entities.some(entity => entity.group === change.group && entity.id === change.objectId));
    if (!missing.length) throw error;
    const hint = ' Also select ' + missing.map(change => change.title).join(', ') + ' or revise the selection.';
    throw projectError(400,'dependent_changes',error.message + hint,{requiredChangeIds:missing.map(change => change.id)});
  }
  return {candidate,included};
}

export function selectDesign(base,after,ids) {
  return selectedChanges(base,after,ids).candidate;
}

// The upstream state has fields that are absent (or anonymized) on the fork.
// Overlay only approved geometry and placement fields, never the whole row.
export function applyDesignSelection(base,after,ids,privateBase) {
  const {included} = selectedChanges(base,after,ids);
  if (!included.length) throw projectError(400,'invalid_selection','Select at least one change.');
  if (!equal(publicDesign(privateBase),base)) throw projectError(409,'base_mismatch','Reopen the original published design.');
  const revisions = new Map(placedAssets(privateBase).map(item => [item.id,item.revision]));
  const result = copy(privateBase);
  for (const {group,objectId,before,after:next} of included) {
    const list = rows(result,group);
    const index = list.findIndex(row => row.id === objectId);
    if (!next) {
      list.splice(index,1);
      continue;
    }
    const record = before ? list[index] : {};
    for (const key of fields[group]) {
      if (!Object.hasOwn(next,key)) {
        if (before && Object.hasOwn(before,key)) delete record[key];
      } else if (!before || !Object.hasOwn(before,key) || !equal(before[key],next[key])) {
        record[key] = copy(next[key]);
      }
    }
    if (group === 'instances') record.assetRevision = revisions.get(next.assetRevision);
    if (!before) list.push(record);
  }
  validateProjectModel(result.model,result.records,result.design,result.catalog);
  return result;
}
