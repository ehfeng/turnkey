import {reviewDesignChanges} from '../shared/revision-annotation.mjs';

const rows = value => Array.isArray(value) ? value : [];
const id = value => typeof value === 'string' && value.length > 0;
const sorted = set => [...set].sort();

// The same object can move between rooms or disappear altogether. Index each
// side independently, then union the locations so neither side loses context.
export function decisionObjects(...states) {
  const index = new Map();
  function add(key, rooms = []) {
    if (!id(key)) return;
    if (!index.has(key)) index.set(key, new Set());
    for (const room of rooms) if (id(room)) index.get(key).add(room);
  }
  for (const state of states) {
    const model = state.model ?? {};
    const walls = new Map(), openings = new Map(), instances = new Map();
    for (const row of [...rows(model.levels),...rows(model.finishes),...rows(state.catalog?.assets)]) add(row.id);
    for (const room of rows(model.rooms)) {
      add(room.id,[room.id]);
      add(room.levelId,[room.id]);
      add(room.finishId,[room.id]);
    }
    for (const room of Object.keys(state.source?.build?.roomFingerprints ?? {})) add(room,[room]);
    for (const row of rows(model.calibrations)) add(row.id,index.get(row.levelId));
    for (const wall of rows(model.walls)) {
      const rooms = rows(wall.roomIds);
      walls.set(wall.id,rooms);
      add(wall.id,rooms);
      add(wall.finishId,rooms);
    }
    for (const opening of rows(model.openings)) {
      const rooms = walls.get(opening.wallId) ?? [];
      openings.set(opening.id,rooms);
      add(opening.id,rooms);
    }
    for (const row of rows(state.design?.instances)) {
      instances.set(row.id,row.roomId);
      add(row.id,[row.roomId]);
      add(row.assetRevision,[row.roomId]);
    }
    for (const rule of rows(model.constraints)) add(rule.id,rows(rule.instanceIds).map(key=>instances.get(key)));
    for (const mesh of rows(model.meshes)) {
      const ref = mesh.replaces;
      const rooms = ref?.group === 'rooms' ? [ref.id] : ref?.group === 'walls' ? walls.get(ref.id) :
        ref?.group === 'openings' ? openings.get(ref.id) : [];
      add(mesh.id,[mesh.roomId,...(rooms ?? [])]);
    }
    for (const row of rows(state.roomContext)) {
      if (row.assetRevision) add(row.meshId,[row.roomId]);
    }
    for (const row of rows(state.sourceObjects)) add(row.id,[row.roomId]);
  }
  return index;
}

export function objectRooms(state,objectId,objects = decisionObjects(state)) {
  if (objects.has(objectId)) return sorted(objects.get(objectId));
  // A source node discovered in a retained build may only have its parent
  // mesh in the revision. Its ID encodes that mesh, not a new room name.
  const match = /^source:([^:]+):(?:mesh|(?:item|declared|inferred):.+)$/.exec(objectId);
  if (!match) return [];
  let meshId;
  try { meshId = decodeURIComponent(match[1]); } catch { return []; }
  if (meshId.startsWith('source-room:')) {
    const room = meshId.slice('source-room:'.length);
    if (Object.hasOwn(state.source?.build?.roomFingerprints ?? {},room)) return [room];
  }
  if (!rows(state.model?.meshes).some(mesh=>mesh.id===meshId)) return [];
  return sorted(objects.get(meshId) ?? []);
}

// A compiled room fingerprint establishes that a room changed, but cannot
// establish which fixtures changed. Keep that distinction even in a proposal
// that also contains precise edits in another room.
export function decisionScope(before,after,diff,conflicts = [],...extraStates) {
  const states = [before,after,...extraStates];
  const objects = decisionObjects(...states);
  const {changes,roomIds} = reviewDesignChanges(before,after,diff);
  const rooms = new Set(roomIds), changed = new Set(), wide = new Set();
  const walls = new Set(), assets = new Set(), rules = new Set();
  function affect(group,key) {
    if (!id(key)) return;
    const broad = ['rooms','levels','calibrations'].includes(group);
    if (group === 'walls') walls.add(key);
    if (group === 'assets') assets.add(key);
    if (group === 'constraints') rules.add(key);
    if (!broad) changed.add(key);
    for (const room of objects.get(key) ?? []) {
      rooms.add(room);
      if (broad) wide.add(room);
    }
  }
  for (const change of changes) {
    if (!change.path) {
      for (const room of change.roomIds) wide.add(room);
      continue;
    }
    // Stable-ID paths may be nested, e.g. attachments on a wall. Scope the
    // decision to the model object that an agent can actually select.
    const [,component,group,segment] = change.path.split('/');
    if (!['model','catalog','design'].includes(component)) {
      for (const room of change.roomIds) wide.add(room);
      continue;
    }
    if (segment?.startsWith('@')) {
      affect(group,segment.slice(1).replaceAll('~1','/').replaceAll('~0','~'));
    } else if (!segment && group) {
      // A newly introduced optional collection is a single diff entry.
      for (const state of [before,after]) for (const row of rows(state[component]?.[group])) affect(group,row?.id);
    }
  }
  // At an unresolved conflict the candidate can still equal the target.
  for (const conflict of conflicts) {
    if (conflict.entities) {
      for (const entity of conflict.entities) affect(entity.group,entity.id);
    } else affect(conflict.path?.split('/')[2],conflict.entityId);
  }
  for (const state of states) {
    const model = state.model ?? {};
    for (const rule of rows(model.constraints)) {
      if (rules.has(rule.id)) for (const key of rows(rule.instanceIds)) affect('instances',key);
    }
    for (const opening of rows(model.openings)) if (walls.has(opening.wallId)) affect('openings',opening.id);
    for (const item of rows(state.design?.instances)) {
      if (assets.has(item.assetRevision) || walls.has(item.wallMount?.wallId)) affect('instances',item.id);
    }
  }
  for (const room of wide) rooms.add(room);
  return {roomIds:sorted(rooms), objectIds:sorted(changed), wideRoomIds:sorted(wide)};
}
