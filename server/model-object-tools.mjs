import {readPinnedBuildScene} from './pinned-build-scene.mjs';
import {modelObjectsSchema} from './public-schemas.mjs';

const identifier = {type:'string', minLength:1, maxLength:1024};
const types = ['level', 'room', 'wall', 'door', 'window', 'furniture', 'catalog_asset', 'mesh'];
const byId = rows => new Map(Array.isArray(rows) ? rows.filter(row => typeof row?.id === 'string').map(row => [row.id, row]) : []);
const label = row => [row?.name, row?.label].find(value => typeof value === 'string' && value.length);
const assetSize = asset => ({widthMm:asset?.widthMm, depthMm:asset?.depthMm, heightMm:asset?.heightMm});

// Project only the fields needed to identify or select the next object.
// Retained mesh records can contain whole baseline walls, and catalog records
// can contain source documents. Neither belongs in a discovery response.
function* modelObjects(state, rooms, walls, builtOnlyMeshes) {
  const model = state.model ?? {};
  const openings = byId(model.openings);
  const assets = byId(state.catalog?.assets);
  const parts = state.importProvenance?.sourceBindings?.parts;
  const sourcePaths = new Map(Array.isArray(parts) ? parts.filter(part => typeof part?.path === 'string').map(part => [part.kind + ':' + part.id, part.path]) : []);

  function wallLocation(wall) {
    const roomIds = wall?.roomIds ?? [];
    return {roomIds, levelId:wall?.levelId ?? rooms.get(roomIds[0])?.levelId};
  }

  for (const level of model.levels ?? []) {
    yield {type:'level', id:level.id, name:level.name, elevationMm:level.elevationMm};
  }
  for (const room of rooms.values()) {
    yield {type:'room', id:room.id, name:room.name, levelId:room.levelId, finishId:room.finishId, outdoor:room.outdoor, hasFootprint:Array.isArray(room.polygonMm)};
  }
  for (const wall of walls.values()) {
    const lengthMm = Math.hypot(wall.endMm[0] - wall.startMm[0], wall.endMm[1] - wall.startMm[1]);
    yield {type:'wall', id:wall.id, name:label(wall) ?? wall.id, ...wallLocation(wall), lengthMm,
      heightMm:wall.heightMm, thicknessMm:wall.thicknessMm, finishId:wall.finishId, classification:wall.classification};
  }
  for (const opening of openings.values()) {
    yield {type:opening.kind, id:opening.id, name:label(opening) ?? opening.id, wallId:opening.wallId,
      ...wallLocation(walls.get(opening.wallId)), widthMm:opening.widthMm, heightMm:opening.heightMm,
      offsetMm:opening.offsetMm, sillMm:opening.sillMm, doorType:opening.doorType, faceSide:opening.faceSide};
  }
  for (const instance of state.design?.instances ?? []) {
    const asset = assets.get(instance.assetRevision);
    yield {type:'furniture', id:instance.id, name:label(instance) ?? label(asset) ?? instance.id,
      assetRevision:instance.assetRevision, roomIds:[instance.roomId], levelId:rooms.get(instance.roomId)?.levelId,
      wallId:instance.wallMount?.wallId, supportInstanceId:instance.supportInstanceId, ...assetSize(asset)};
  }
  for (const asset of assets.values()) {
    yield {type:'catalog_asset', id:asset.id, name:label(asset) ?? asset.id, ...assetSize(asset),
      sourcePath:sourcePaths.get('asset:' + asset.id)};
  }
  for (const mesh of [...model.meshes ?? [], ...builtOnlyMeshes]) {
    const baseline = mesh.replaces;
    const wallId = baseline?.group === 'walls' ? baseline.id
      : baseline?.group === 'openings' ? openings.get(baseline.id)?.wallId : undefined;
    const wall = wallLocation(walls.get(wallId));
    const roomId = mesh.roomId ?? (baseline?.group === 'rooms' ? baseline.id : undefined);
    yield {type:'mesh', id:mesh.id, name:label(mesh) ?? mesh.id, assetRevision:mesh.assetRevision,
      roomIds:roomId ? [roomId] : wall.roomIds, levelId:mesh.levelId ?? rooms.get(roomId)?.levelId ?? wall.levelId,
      wallId, replaces:baseline && {group:baseline.group, id:baseline.id}, sourcePath:sourcePaths.get('mesh:' + mesh.id),
      ...(builtOnlyMeshes.has(mesh) && {compiledOnly:true})};
  }
}

async function findObjects(store, input, geometryAssets) {
  const {id:revisionId, completeness, state} = store.getRevision(input.revisionId, {includeState:true});
  const {type, roomId, levelId, query = '', offset = 0, limit = 50} = input;
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const rooms = byId(state.model?.rooms), levels = byId(state.model?.levels), walls = byId(state.model?.walls);
  const builtOnlyMeshes = new Set();
  let builtMeshes;
  if (input.includeBuiltMeshes) {
    const outputId = state.source?.build?.outputId;
    if (outputId) {
      const build = await readPinnedBuildScene(outputId, geometryAssets);
      const meshes = build?.state?.model?.meshes;
      if (build?.state?.model && (meshes === undefined || Array.isArray(meshes))) {
        const savedIds = new Set((state.model?.meshes ?? []).map(mesh => mesh.id));
        for (const mesh of meshes ?? []) {
          if (typeof mesh?.id === 'string' && !savedIds.has(mesh.id)) builtOnlyMeshes.add(mesh);
        }
        builtMeshes = {status:'included', outputId, added:builtOnlyMeshes.size};
      } else {
        builtMeshes = {status:'unavailable', outputId};
      }
    } else {
      builtMeshes = {status:'no_saved_build'};
    }
  }
  const items = [];
  let matched = 0, nextOffset = null;
  for (const item of modelObjects(state, rooms, walls, builtOnlyMeshes)) {
    const opening = item.type === 'door' || item.type === 'window';
    if (type && item.type !== type && !(type === 'opening' && opening)) continue;
    const itemRooms = item.type === 'room' ? [item.id] : item.roomIds ?? [];
    const itemLevel = item.type === 'level' ? item.id : item.levelId;
    if (roomId && !itemRooms.includes(roomId) || levelId && itemLevel !== levelId) continue;
    if (words.length) {
      const fields = [item.id, item.name, item.type, item.type === 'mesh' ? 'meshes' : item.type + 's', opening ? 'openings' : '', itemLevel,
        label(levels.get(itemLevel)), item.wallId, label(walls.get(item.wallId)), item.assetRevision,
        item.sourcePath, ...itemRooms, ...itemRooms.map(id => label(rooms.get(id)))];
      const searchable = fields.join(' ').toLowerCase();
      if (!words.every(word => searchable.includes(word))) continue;
    }
    if (matched++ < offset) continue;
    if (items.length === limit) {
      nextOffset = offset + items.length;
      break;
    }
    items.push(item);
  }
  return {projectId:store.projectId, revisionId, completeness, units:'millimeters',
    availableComponents:['model','design','catalog'].filter(key => state[key] != null), items, nextOffset, ...(builtMeshes && {builtMeshes})};
}

export function findModelObjectsTool(store, geometryAssets) {
  return {
    name:'find_model_objects',
    outputSchema:modelObjectsSchema,
    description:'Find compact room, level, wall, opening, furniture, catalog asset or mesh records at an exact revision. Returns IDs, relationships and known dimensions in millimeters. Page with nextOffset and the same revision and filters. Check availableComponents for older revisions.',
    inputSchema:{type:'object', additionalProperties:false, required:['projectId','revisionId'], properties:{
      projectId:identifier, revisionId:identifier,
      type:{type:'string', enum:[...types, 'opening'], description:'Use opening for both doors and windows.'},
      roomId:{...identifier, description:'Stable room ID for located objects. Shared walls and openings match either adjoining room.'},
      levelId:{...identifier, description:'Stable level ID for located objects. Catalog assets are project-wide.'},
      includeBuiltMeshes:{type:'boolean', description:'Also read the verified saved source build for meshes generated by room builders. These results carry compiledOnly:true. Check builtMeshes.status for availability.'},
      query:{type:'string', maxLength:256, description:'Case-insensitive search words in IDs, names, types, parent room/level/wall or source paths. Every word must match.'},
      offset:{type:'integer', minimum:0, maximum:Number.MAX_SAFE_INTEGER},
      limit:{type:'integer', minimum:1, maximum:100}
    }},
    annotations:{readOnlyHint:true, destructiveHint:false, idempotentHint:true, openWorldHint:false},
    mutates:false, execute:input => findObjects(store, input, geometryAssets)
  };
}
