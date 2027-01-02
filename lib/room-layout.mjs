import {DesignError} from '../shared/design.mjs';
import {
  penetration, placementBoxes, toleranceMm, validPlacementEnvelope, wallBox,
} from '../shared/placement-geometry.mjs';
import {applyModelOperations} from '../shared/project-model.mjs';

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const id = (value, limit = 256) => typeof value === 'string' && !!value.trim() &&
  value.length <= limit && !/[\u0000-\u001f\u007f]/.test(value);
const gap = value => Number.isSafeInteger(value) && value >= 0;
const positive = value => Number.isFinite(value) && value > 0;
const epsilonMm = 1e-7;

function reject(kind, message, details = {}) {
  throw new DesignError(400, 'invalid_room_layout', message, {
    schemaVersion:1, documentationTopic:'model', kind, ...details,
  });
}

function hasFields(value, fields) {
  return record(value) && Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function index(rows, label) {
  if (!Array.isArray(rows)) reject('incomplete_layout', 'The '+label+' inventory is unavailable.');
  const byId = new Map();
  for (const row of rows) {
    if (!id(row?.id, 1024) || byId.has(row.id)) {
      reject('incomplete_layout', 'The '+label+' inventory must have unique IDs.');
    }
    byId.set(row.id, row);
  }
  return byId;
}

function floorBox(assets, revision) {
  const asset = assets.get(revision);
  if (!asset) reject('unknown_asset', 'Select a known catalog asset revision.', {assetRevision:revision});
  const {widthMm, depthMm, heightMm, placementEnvelope:envelope, offsetMm} = asset;
  if (![widthMm, depthMm, heightMm].every(positive) ||
      !validPlacementEnvelope(envelope) || envelope.support !== 'floor' || envelope.solids !== undefined ||
      (offsetMm != null && (!Array.isArray(offsetMm) || offsetMm.length !== 2 || offsetMm.some(n => n !== 0))) ||
      envelope.minMm[0] !== -widthMm/2 || envelope.maxMm[0] !== widthMm/2 ||
      envelope.minMm[1] !== -depthMm/2 || envelope.maxMm[1] !== depthMm/2 ||
      envelope.minMm[2] !== 0 || envelope.maxMm[2] !== heightMm) {
    reject('unsupported_layout_geometry', 'The layout requires a centered, measured floor box for each anchor and catalog item.',
      {assetRevision:revision});
  }
  return asset;
}

function anchorEdges({room, instances, assets}, anchors) {
  if (!anchors.length || !anchors.every(value => id(value)) || new Set(anchors).size !== anchors.length) {
    reject('invalid_layout_anchors', 'Supply distinct anchor instance IDs in increasing room-local x order.');
  }
  const edges = anchors.map(anchorId => {
    const anchor = instances.get(anchorId);
    if (!anchor || anchor.roomId !== room.id || anchor.zMm !== 0 || anchor.yawDeg !== 0 ||
        anchor.wallMount != null || anchor.supportInstanceId != null ||
        ![anchor.xMm, anchor.yMm].every(Number.isFinite)) {
      reject('unsupported_layout_anchor', 'Use unrotated, floor-supported anchors from this room.', {instanceId:anchorId});
    }
    const {widthMm, depthMm} = floorBox(assets, anchor.assetRevision);
    return {left:anchor.xMm-widthMm/2, right:anchor.xMm+widthMm/2, yMm:anchor.yMm, depthMm};
  });
  if (edges.some(edge => edge.yMm !== edges[0].yMm)) {
    reject('unaligned_layout_anchors', 'Anchor centers must have the same room-local y coordinate.');
  }
  return edges;
}

function place(roomId, instanceId, asset, left, yMm) {
  return {type:'place_furniture', instance:{
    id:instanceId, assetRevision:asset.id, roomId, xMm:left+asset.widthMm/2, yMm, zMm:0, yawDeg:0,
  }};
}

// Native edits validate measured solids, walls, supports, and stored rules.
// Native opening cuts describe apertures but provide no approach clearance.
// Keep new items away from the opening and its immediate space for doors.
function validateLayout({state, room, assets}, edits) {
  applyModelOperations(state, edits);
  const {walls, openings, rooms} = state.model;
  if (!openings.length) return;

  const roomLevels = new Map(rooms.map(row => [row.id, row.levelId]));
  const levelWalls = new Map(walls.filter(wall =>
    (wall.levelId ?? roomLevels.get(wall.roomIds[0])) === room.levelId).map(wall => [wall.id, wall]));
  const openingsOnLevel = [];
  for (const opening of openings) {
    const wall = levelWalls.get(opening.wallId);
    if (!wall) continue;
    const {kind, offsetMm, widthMm, sillMm, heightMm} = opening;
    const region = wallBox(wall, {start:offsetMm, end:offsetMm+widthMm, bottom:sillMm, top:sillMm+heightMm});
    region.half[1] += toleranceMm;
    if (kind === 'door') {
      region.half[0] += widthMm;
      region.half[1] += widthMm;
    }
    openingsOnLevel.push({opening, region});
  }

  for (const {instance} of edits) {
    if (!instance) continue;
    const [solid] = placementBoxes(room, instance, assets.get(instance.assetRevision).placementEnvelope);
    for (const {opening, region} of openingsOnLevel) {
      if (penetration(solid, region, opening.kind === 'door') > epsilonMm) {
        const message = opening.kind === 'door'
          ? 'The layout is too close to a doorway to verify clearance.'
          : 'The layout obstructs a measured window opening.';
        reject('layout_opening_clearance', message, {openingId:opening.id, instanceId:instance.id});
      }
    }
  }
}

function planRun(context, run) {
  const replace = record(run) && Object.hasOwn(run, 'replace');
  const fields = replace ? ['replace', 'units'] : ['after', 'gapMm', 'until', 'endGapMm', 'units'];
  if (!hasFields(run, fields)) reject('invalid_layout_proposal', 'Supply either a replacement run or an anchored run with two exact gaps.');

  const anchors = replace ? run.replace : [run.after, run.until];
  if (!Array.isArray(anchors) || !Array.isArray(run.units) || !run.units.length ||
      run.units.length + (replace ? anchors.length : 0) > 100) {
    reject('invalid_layout_proposal', 'Supply a nonempty run that fits in a batch of up to 100 edits.');
  }
  if (!replace && ![run.gapMm, run.endGapMm].every(gap)) {
    reject('invalid_layout_gap', 'Use nonnegative whole millimeter gaps.');
  }

  const edges = anchorEdges(context, Array.from(anchors));
  const {yMm, depthMm} = edges[0];
  if (edges.some(edge => edge.depthMm !== depthMm)) {
    reject('unaligned_layout_anchors', 'Run anchors must have matching depths.');
  }
  if (replace && edges.some((edge, i) => i > 0 && Math.abs(edge.left - edges[i-1].right) > epsilonMm)) {
    reject('unaligned_layout_anchors', 'Replacement anchors must be contiguous in increasing room-local x order.');
  }
  const start = replace ? edges[0].left : edges[0].right + run.gapMm;
  const end = replace ? edges.at(-1).right : edges[1].left - run.endGapMm;
  if (!(end > start)) reject('layout_no_fit', 'No positive span remains in increasing room-local x order.');

  const edits = replace ? anchors.map(instanceId => ({type:'remove_furniture', id:instanceId})) : [];
  const {room, instances, assets} = context;
  const used = new Set(instances.keys());
  let cursor = start;
  for (const pair of run.units) {
    if (!Array.isArray(pair) || pair.length !== 2 || !id(pair[0]) || !id(pair[1], 1024)) {
      reject('invalid_layout_proposal', 'Each run unit needs a new instance ID and a catalog asset revision.');
    }
    const [instanceId, revision] = pair;
    if (used.has(instanceId)) reject('duplicate_layout_id', 'Every new furniture instance needs an unused, unique ID.', {instanceId});
    used.add(instanceId);
    const asset = floorBox(assets, revision);
    if (asset.depthMm !== depthMm) reject('unaligned_layout_unit', 'Each run unit must match the anchor depth.', {assetRevision:revision});
    edits.push(place(room.id, instanceId, asset, cursor, yMm));
    cursor += asset.widthMm;
  }
  if (!Number.isFinite(cursor) || Math.abs(cursor-end) > epsilonMm) {
    reject('layout_no_fit', 'The measured units do not exactly fill the requested span and gaps.');
  }
  validateLayout(context, edits);
  return edits;
}

function missedFit(error, instanceId) {
  const {kind, entities} = error?.details ?? {};
  return kind === 'layout_opening_clearance' && error.details.instanceId === instanceId ||
    ['solid_overlap', 'placement_bounds', 'wall_penetration'].includes(kind) &&
    entities?.some(entity => entity.group === 'instances' && entity.id === instanceId);
}

function planInsert(context, insert) {
  const centered = hasFields(insert, ['id', 'widest', 'center']);
  if (!(centered || hasFields(insert, ['id', 'widest', 'after', 'gapMm', 'before', 'minEndGapMm'])) ||
      !id(insert.id) || !id(insert.widest, 1024)) {
    reject('invalid_layout_proposal', 'Supply a new instance ID, an exact catalog name, two anchors and their gaps.');
  }
  const {id:instanceId, widest} = insert;
  const {room, instances, assets} = context;
  const anchors = centered ? insert.center : [insert.after, insert.before];
  if (!Array.isArray(anchors) || anchors.length !== 2) reject('invalid_layout_anchors', 'Choose two anchors.');
  if (!centered && ![insert.gapMm, insert.minEndGapMm].every(gap)) {
    reject('invalid_layout_gap', 'Use nonnegative whole millimeter gaps.');
  }
  if (instances.has(instanceId)) reject('duplicate_layout_id', 'Every new furniture instance needs an unused, unique ID.', {instanceId});

  const [first, last] = anchorEdges(context, anchors);
  const start = first.right + (centered ? 0 : insert.gapMm);
  const maxWidthMm = last.left - (centered ? 0 : insert.minEndGapMm) - start;
  if (!(maxWidthMm > 0)) reject('layout_no_fit', 'No positive span remains between the anchors with the requested gaps.');

  const matches = [...assets.values()].filter(asset => asset.name === widest);
  if (!matches.length) reject('unknown_asset', 'No catalog item has that exact name.');
  const candidates = matches.map(asset => floorBox(assets, asset.id)).sort((a,b) => b.widthMm-a.widthMm);
  let widestFit, obstruction;
  for (const asset of candidates) {
    if (asset.widthMm-maxWidthMm > epsilonMm) continue;
    if (widestFit && asset.widthMm < widestFit.widthMm) break;
    const left = centered ? start+(maxWidthMm-asset.widthMm)/2 : start;
    const edits = [place(room.id, instanceId, asset, left, first.yMm)];
    try {
      validateLayout(context, edits);
    } catch (error) {
      if (!missedFit(error, instanceId)) throw error;
      obstruction ??= error;
      continue;
    }
    if (widestFit) reject('ambiguous_layout_fit', 'Multiple catalog revisions share the widest fitting width.', {
      assetRevisions:[widestFit.edits[0].instance.assetRevision, asset.id], widthMm:asset.widthMm,
    });
    widestFit = {widthMm:asset.widthMm, edits};
  }
  if (widestFit) return widestFit.edits;
  const message = obstruction?.message ?? 'No matching item fits the requested gaps and measured room.';
  reject('layout_no_fit', message, {maxWidthMm, ...(obstruction && {obstruction:obstruction.details})});
}

// Compile one measured room proposal to native edits against the pinned state.
// Preview and save must still check the caller's permissions and revision.
export function planRoomLayout(state, roomId, proposal) {
  const insert = hasFields(proposal, ['insert']);
  if (!insert && !hasFields(proposal, ['run'])) {
    reject('invalid_layout_proposal', 'Supply exactly one run or insert proposal.');
  }
  if (!id(roomId)) reject('invalid_layout_proposal', 'Select a room by ID.');
  const rooms = index(state?.model?.rooms, 'room');
  const room = rooms.get(roomId);
  if (!room?.polygonMm || state.model.placementValidationVersion !== 1) {
    reject('unsupported_layout_geometry', 'Use a measured room with strict placement validation.');
  }
  if (state.model.meshes?.some(mesh => mesh.roomId === roomId || (!mesh.roomId && mesh.levelId === room.levelId))) {
    reject('unsupported_layout_geometry', 'The layout cannot verify placement against retained room meshes.');
  }
  const assets = index(state.catalog?.assets, 'catalog asset');
  const instances = index(state.design?.instances, 'furniture instance');
  const context = {state, room, assets, instances};
  return insert ? planInsert(context, proposal.insert) : planRun(context, proposal.run);
}
