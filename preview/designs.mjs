import { isExistingConditionOption } from './project-options.mjs';
import { bundledAssetRevision } from '../shared/catalog.mjs';
import { importedPlacementAssets } from './catalog-runtime.mjs';
import { highlightDemolition } from './demolition-materials.mjs';
import { applyPlacement } from '../lib/frame.mjs';
import { FURNITURE_COLUMNS, isPlaceableAsset, parseFurniture, furnitureOptions, roomOptionIds, selectRoomOption, resolveFurniture, isPlaced, placeFromRow } from '../lib/furniture.mjs';
import project from 'virtual:turnkey-project';

const placementRooms = project.placementRooms ?? new Map();
const DRAWING_STATES = ['existing', 'demolition', 'proposed'];
const EMPTY_SCHEDULE = project.emptyFurnitureSchedule ?? FURNITURE_COLUMNS.join(',') + '\n';

const levelFiles = import.meta.glob('/house/levels/*/model/build.mjs');
const roomFiles = import.meta.glob('/rooms/*/model/build.mjs');
const roomMetadataFiles = import.meta.glob('/rooms/*/model/metadata.mjs', { eager: true });
const assetFiles = import.meta.glob('/assets/*/model/build.mjs');
const assetMetadata = import.meta.glob('/assets/*/model/metadata.mjs', { eager: true, import: 'catalogEntry' });
const furnitureFiles = import.meta.glob('/rooms/*/furniture.csv', { query: '?raw', import: 'default', eager: true });
const acceptedFiles = import.meta.glob('/rooms/*/accepted-target.json', { query:'?turnkey-public-target', import:'default', eager:true });

const galleryFiles = import.meta.glob(['/house/preview/gallery.mjs', '/house/levels/*/preview/gallery.mjs', '/rooms/*/preview/gallery.mjs', '/assets/*/preview/gallery.mjs'], { eager: true });

const roomCsv = new Map(Object.entries(furnitureFiles).map(([path, text]) => [path.split('/').at(-2), text]));

export function initialRoomCsv(roomId) {
  return roomCsv.get(roomId) ?? EMPTY_SCHEDULE;
}

export function setRoomCsv(roomId, csv) {
  roomCsv.set(roomId, csv);
  furnitureByRoom.set(roomId, parseFurniture(csv));
}

const assetModules = discover(assetFiles);

export async function loadPlacementAssets() {
  const entries = new Map();
  for (const [id, load] of assetModules) {
    const entry = assetMetadata[`/assets/${id}/model/metadata.mjs`] ?? (await load()).catalogEntry;
    if (!isPlaceableAsset(entry)) continue;
    entries.set(id, { id, asset_path: `assets/${id}/model/build.mjs`, entry,
      buildAsset: async options => (await load()).buildAsset(options) });
  }
  return entries;
}

export async function loadDesignAssets(geometryRevision) {
  const [bundled, imported] = await Promise.all([loadPlacementAssets(), importedPlacementAssets()]);
  const assets = new Map();
  for (const asset of bundled.values()) {
    const assetRevision = bundledAssetRevision(geometryRevision, asset.asset_path);
    assets.set(assetRevision, { ...asset, assetRevision });
  }
  for (const asset of imported) assets.set(asset.assetRevision, asset);
  return assets;
}

let designView;
export function setDesignSnapshot(snapshot, assets) {
  if (!snapshot) { designView = null; return; }
  const catalog = new Map([...assets.values()].map(asset => [asset.asset_path, asset.entry]));
  const byRoom = new Map();
  for (const instance of snapshot.instances) {
    if (!byRoom.has(instance.roomId)) byRoom.set(instance.roomId, []);
    byRoom.get(instance.roomId).push(instance);
  }
  designView = { assets, catalog, byRoom };
}

const GAP_M = 1; // space between unplaced rooms laid out beside the house

function discover(files) {
  return new Map(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)).map(
    ([path, load]) => {
      let pending;
      // Share in-flight imports between option discovery and model construction. A failed import can be retried.
      const cachedLoad = () => pending ??= Promise.resolve().then(load).catch(error => {
        pending = undefined;
        throw error;
      });
      return [path.split('/').at(-3), cachedLoad];
    }
  ));
}

function loadModules(entries) {
  return Promise.all([...entries].map(async ([id, load]) => [id, await load()]));
}

const furnitureByRoom = new Map([...roomCsv].map(([id, csv]) => [id, parseFurniture(csv)]));

async function buildGroup(module, builderName, id, context) {
  if (typeof module[builderName] !== 'function') {
    throw new Error(`${id}/model/build.mjs must export ${builderName}({ THREE }).`);
  }
  const group = await module[builderName](context);
  if (!group?.isGroup) throw new Error(`${id}: ${builderName} must return a THREE.Group.`);
  group.name = id;
  return group;
}

function roomOptionFor(roomId, option, module) {
  const supported = roomOptionIds(furnitureByRoom.get(roomId) ?? [], module);
  return selectRoomOption(supported, module, option);
}

function roomContext(THREE, roomId, option, module, withLevelShell) {
  const roomOption = roomOptionFor(roomId, option, module);
  return { THREE, option: roomOption, furniture: resolveFurniture(furnitureByRoom.get(roomId) ?? [], roomOption), withLevelShell };
}

/** A room group, plus its provisional shell when the room is shown without its level. */
async function buildRoomGroup(module, roomId, THREE, option, { withShell }) {
  const context = roomContext(THREE, roomId, option, module, !withShell);
  const design = designView;
  let furniture = context.furniture;
  if (design && project.isEditablePlacement) {
    furniture = furniture.filter(row => !project.isEditablePlacement(row, design.catalog));
  } else if (design && placementRooms.has(roomId)) {
    const editableIds = new Set((project.readPlacementRows?.(initialRoomCsv(roomId), design.catalog) ??
      furniture.filter(row => row.phase === 'proposed' && !row.option_id && design.catalog.has(row.asset_path)))
      .map(row => row.item_id));
    furniture = furniture.filter(row => row.phase !== 'proposed' || row.option_id || !editableIds.has(row.item_id));
  }
  // Independently authored fixtures continue through the room builder.
  const roomFurniture = furniture.filter(row => !assetFiles['/' + row.asset_path]);
  const room = await buildGroup(module, 'buildRoom', roomId, { ...context, furniture: roomFurniture });
  room.userData.roomId = roomId;
  room.userData.designOption = context.option;
  room.userData.placementRoomId = roomId;
  for (const row of furniture) {
    const load = assetFiles['/' + row.asset_path];
    if (!load || !isPlaced(row) || row.phase === 'demolition') continue;
    if ((isExistingConditionOption(context.option) || isExistingConditionOption(option)) && row.phase !== 'existing') continue;
    const assetModule = await load();
    const asset = await assetModule.buildAsset({ THREE });
    const entry = assetMetadata['/' + row.asset_path.replace(/build\.mjs$/, 'metadata.mjs')] ?? assetModule.catalogEntry;
    room.add(placeFromRow(asset, row, entry));
  }
  if (design && !isExistingConditionOption(context.option) && !isExistingConditionOption(option)) {
    for (const instance of design.byRoom.get(roomId) ?? []) {
      const asset = design.assets.get(instance.assetRevision);
      if (!asset) throw new Error('Missing furniture asset revision ' + instance.assetRevision);
      const object = await asset.buildAsset({ THREE });
      object.userData.itemId = instance.id;
      object.userData.furnitureName = instance.name || asset.entry?.name;
      object.userData.designAssetRevision = instance.assetRevision;
      object.name ||= instance.id;
      room.add(applyPlacement(object, instance));
    }
  }
  if (withShell && typeof module.buildProvisionalShell === 'function') {
    const shell = await module.buildProvisionalShell({ THREE, option: context.option });
    if (shell?.isObject3D) {
      shell.name = `${roomId}-provisional-shell`;
      shell.userData.provisional = true;
      room.add(shell);
    }
  }
  return room;
}

/** Lay groups out in a row along scene +X, starting beyond `startX`. */
function layOutInRow(THREE, groups, startX) {
  let x = startX;
  for (const group of groups) {
    const box = new THREE.Box3().setFromObject(group);
    if (box.isEmpty()) continue;
    group.position.x += x - box.min.x;
    x += box.max.x - box.min.x + GAP_M;
  }
}

export async function loadCatalog() {
  const levels = discover(levelFiles);
  const rooms = discover(roomFiles);
  const metadata = new Map(Object.entries(roomMetadataFiles).map(([path, module]) => [path.split('/').at(-3), module]));
  // Metadata is optional for new rooms: builders without it still work through the original import path.
  const roomDetails = new Map([...rooms].map(([id, load]) => [id, metadata.has(id) ? async () => metadata.get(id) : load]));
  const virtualRooms = new Set();
  if (project.placementRoomModule) {
    const byLevel = new Map();
    for (const record of placementRooms.values()) {
      if (rooms.has(record.id) || !levels.has(record.levelId)) continue;
      if (!byLevel.has(record.levelId)) byLevel.set(record.levelId, await project.levelPlan?.(record.levelId));
      const existingPlan = byLevel.get(record.levelId) ?? record.plan;
      const module = await project.placementRoomModule({ ...record, existingPlan });
      if (!module) continue;
      const loadRoom = async () => module;
      rooms.set(record.id, loadRoom);
      roomDetails.set(record.id, loadRoom);
      virtualRooms.add(record.id);
    }
  }
  const assets = assetModules;
  const scopes = [{ id: 'house', label: 'Whole house' }];
  const readableName = id => (id.charAt(0).toUpperCase() + id.slice(1)).replaceAll('-', ' ');
  for (const id of levels.keys()) scopes.push({ id: `level/${id}`, label: readableName(id), menuGroup: 'Floors' });
  const roomScopes = [...rooms.keys()].map(id => {
    const record = placementRooms.get(id);
    const level = metadata.get(id)?.levelId ?? record?.levelId;
    return { id: `room/${id}`, label: record?.label ?? readableName(id),
      menuGroup: levels.has(level) ? readableName(level) + ' rooms' : 'Other rooms' };
  });
  scopes.push(...roomScopes.sort((a, b) => a.menuGroup.localeCompare(b.menuGroup) || a.label.localeCompare(b.label)));
  for (const id of assets.keys()) {
    const entry = assetMetadata[`/assets/${id}/model/metadata.mjs`];
    scopes.push({ id: `asset/${id}`, label: entry?.name ?? readableName(id), menuGroup: 'Assets' });
  }

  /** Rooms whose model appears in a scope, in catalog order regardless of import completion order. */
  async function roomsInScope(scopeId) {
    const [kind, id] = scopeId.split('/');
    if (kind === 'room') return rooms.has(id) ? loadModules([[id, roomDetails.get(id)]]) : [];
    if (kind === 'asset') return [];
    return (await loadModules(roomDetails)).filter(([, module]) => kind === 'house' || module.levelId === id);
  }

  /** Design options available in a scope, from furniture.csv option_id values and each room's `options` export. */
  async function optionsFor(scopeId) {
    const [kind, id] = scopeId.split('/');
    // The viewer asks for options before building. Start shell downloads now so they overlap room discovery.
    // Preloading must not make option discovery fail; build() awaits the same imports and reports any failure.
    if (kind === 'house' || kind === 'level') {
      void loadModules([...levels].filter(([levelId]) => kind === 'house' || id === levelId)).catch(() => {});
    }
    const members = await roomsInScope(scopeId);
    const {target:accepted, targets} = selectOptions(members);
    if (accepted?.sole_design) return [{ id: accepted.option_id, label: accepted.display_name }];
    const found = new Map();
    for (const [roomId, module] of members) {
      if (targets.get(roomId)?.sole_design) continue;
      for (const id of furnitureOptions(furnitureByRoom.get(roomId) ?? [])) if (!found.has(id)) found.set(id, id);
      for (const option of module.options ?? []) {
        const id = typeof option === 'string' ? option : option.id;
        if (id) found.set(id, typeof option === 'string' ? option : option.label ?? id);
      }
    }
    return [...found].map(([id, label]) => ({ id, label }));
  }

  // A single room selection also drives legacy level shells. When several rooms
  // have recorded decisions, apply each one within its room and level.
  function selectOptions(members, requested) {
    const targets = new Map(), roomOptions = new Map(), levelOptions = new Map();
    for (const [roomId, module] of members) {
      const target = acceptedFiles[`/rooms/${roomId}/accepted-target.json`];
      if (target?.status !== 'accepted') continue;
      const supported = roomOptionIds(furnitureByRoom.get(roomId) ?? [], module);
      if (!supported.has(target.option_id)) continue;
      targets.set(roomId, target);
      const selected = !target.sole_design && requested && supported.has(requested) ? requested : target.option_id;
      roomOptions.set(roomId, selected);
      if (!levelOptions.has(module.levelId)) levelOptions.set(module.levelId, new Set());
      levelOptions.get(module.levelId).add(selected);
    }
    const target = targets.size === 1 ? targets.values().next().value : null;
    // An omitted selection lets each room use its own default. A room may
    // explicitly list the empty string as a choice. Keep level inputs strings.
    const roomOption = target?.sole_design ? target.option_id : requested ?? target?.option_id;
    const option = roomOption ?? '';
    return {
      targets, target, option,
      forRoom(roomId) { return targets.size > 1 ? roomOptions.get(roomId) ?? roomOption : roomOption; },
      forLevel(levelId) {
        const choices = levelOptions.get(levelId);
        if (targets.size <= 1 || !choices) return option;
        return choices.size === 1 ? choices.values().next().value : '';
      },
    };
  }

  async function acceptedTargetFor(scopeId) {
    return selectOptions(await roomsInScope(scopeId)).target;
  }

  async function defaultOptionFor(scopeId) {
    return (await acceptedTargetFor(scopeId))?.option_id ?? '';
  }

  // The library spans design options and frozen revisions independently of the selected model.
  function allPreviews() {
    const byUrl = new Map();
    for (const gallery of Object.values(galleryFiles)) {
      for (const entry of [...gallery.images, ...(gallery.additionalImages ?? [])]) {
        if (!byUrl.has(entry.url)) byUrl.set(entry.url, { ...entry, owner: gallery.owner });
      }
    }
    const order = { render: 0, existing: 1, model: 2, archive: 3 };
    return [...byUrl.values()].sort((a, b) => order[a.kind] - order[b.kind]);
  }

  /** Curated images follow the same room membership and effective design options as the model. */
  async function previewsFor(scopeId, { option, condition = 'design' } = {}) {
    if (!['design', 'existing'].includes(condition)) return [];
    const [kind, id] = scopeId.split('/');
    const members = await roomsInScope(scopeId);
    const selection = selectOptions(condition === 'design' ? members : [], option);
    const {target, option:selected} = selection;
    const images = [];
    function addGallery(directory, ownerOption) {
      const gallery = galleryFiles[`/${directory}/preview/gallery.mjs`];
      if (!gallery) return;
      const existing = condition === 'existing' || isExistingConditionOption(ownerOption);
      for (const entry of gallery.images) {
        if (existing !== (entry.kind === 'existing')) continue;
        if (entry.option !== undefined && entry.option !== ownerOption) continue;
        images.push({ ...entry, owner: gallery.owner });
      }
    }

    if (kind === 'asset') {
      addGallery(`assets/${id}`, selected);
    } else {
      if (kind === 'house') addGallery('house', selected);
      for (const levelId of levels.keys()) {
        if (kind === 'house' || (kind === 'level' && id === levelId)) addGallery(`house/levels/${levelId}`, selection.forLevel(levelId));
      }
      // Lead with the accepted room in an assembled design.
      if (target) members.sort(([a], [b]) => Number(b === target.room_id) - Number(a === target.room_id));
      for (const [roomId, module] of members) addGallery(`rooms/${roomId}`, roomOptionFor(roomId, selection.forRoom(roomId), module));
    }
    // Preserve each owner's order within each group while bringing photographic renders to the front.
    return images.sort((a, b) => Number(b.kind === 'render') - Number(a.kind === 'render'));
  }

  async function buildConditions(scopeId,THREE,{option,selection,assembly,condition}) {
    const [kind,id]=scopeId.split('/');
    if (kind==='asset') throw new Error('Condition drawings apply to a house, level or room. Choose Design for assets.');
    if (!DRAWING_STATES.includes(condition)) throw new Error(`Unknown condition ${condition}`);
    const root=new THREE.Group();
    const records = project.drawings.records;
    const scopedRooms=await roomsInScope(scopeId);
    const roomLevel=kind==='room' ? scopedRooms[0]?.[1].levelId : null;
    if (kind==='room') root.userData.levelId=roomLevel;
    for (const [levelId,load] of levels) {
      if ((kind==='level' && id!==levelId) || (kind==='room' && roomLevel!==levelId)) continue;
      const record=records?.level?.(levelId) ?? {blockers:[]};
      const inputs=[];
      const warnings=[`DRAFT ${condition}: incomplete evidence; missing geometry is omitted. Black retained; red removal (demolition); blue proposed; amber unresolved.`];
      warnings.push(...(record.blockers ?? []).map(b=>`${levelId}: ${b.description}`));
      // Use lightweight metadata to choose the rooms before loading builders for their placement exports.
      const selectedRooms=scopedRooms.filter(([roomId,detail])=>detail.levelId===levelId && !virtualRooms.has(roomId));
      const targets = selectedRooms.map(([roomId]) => records?.target?.(roomId)).filter(Boolean);
      const roomModules=await loadModules(selectedRooms.map(([roomId])=>[roomId,rooms.get(roomId)]));
      for (const [roomId,module] of roomModules) {
        const baseline=records?.baseline?.(roomId);
        const changes=records?.changes?.(roomId);
        if (!baseline || !changes) { warnings.push(`${roomId}: existing inventory missing; omitted`); continue; }
        const selected=roomOptionFor(roomId,selection ? selection.forRoom(roomId) : option,module);
        const p=module.placement;
        inputs.push({baseline,changes,furniture:furnitureByRoom.get(roomId)??[],option:selected,
          placement:p===undefined?{xMm:0,yMm:0,yawDeg:0}:p===null?null:{xMm:p.xMm,yMm:p.yMm,yawDeg:p.yawDeg}});
        warnings.push(...(baseline.blockers ?? []).map(b=>`${roomId}: ${b.description}`),...(changes.blockers ?? []).map(b=>`${roomId}: ${b.description}`));
      }
      const levelModule=await load();
      const plan=await project.levelPlan?.(levelId) ?? levelModule.plan;
      const model=project.drawings.buildLevel({plan, levelRecord:record, rooms:inputs, state:condition, targets, warnings});
      if (kind==='room') model.warnings.unshift('Room condition drawing shown with its level shell for context.');
      const group=project.drawings.buildPreview({THREE,model});
      if (scopeId==='house') group.position.y=(levelModule.elevationMm??0)/1000;
      // A standalone room design uses its own origin. Keep the level linework in
      // that same frame so a camera parked on a fixture stays there across phases.
      const roomPlacement = kind === 'room' && roomModules[0]?.[1].placement;
      if (roomPlacement) {
        const frame = applyPlacement(new THREE.Object3D(), roomPlacement);
        frame.updateMatrix();
        group.applyMatrix4(frame.matrix.invert());
      }
      root.add(group);
    }
    if (scopeId==='house' && assembly==='compare') {
      let cursor=0;
      for (const group of root.children) {
        const box=new THREE.Box3().setFromObject(group);
        group.position.x+=cursor-box.min.x; group.position.y=0; cursor+=box.max.x-box.min.x+2;
      }
    }
    return root;
  }

  async function build(scopeId, THREE, { option, assembly = 'stacked', condition = 'design', view = 'perspective' } = {}) {
    if (condition !== 'design' && !DRAWING_STATES.includes(condition)) throw new Error(`Unknown condition ${condition}`);
    if (condition === 'proposed' && isExistingConditionOption(option)) option = undefined;
    const before = condition === 'existing' || condition === 'demolition';
    const selection = before ? null : selectOptions(await roomsInScope(scopeId), option);
    if (selection) option = selection.option;
    if (condition !== 'design' && view === 'plan' && project.drawings) return buildConditions(scopeId,THREE,{option,selection,assembly,condition});
    const [kind, id] = scopeId.split('/');
    const warnings = [];
    async function roomForView(module, roomId, withShell) {
      if (!before) return buildRoomGroup(module, roomId, THREE, selection.forRoom(roomId), { withShell });
      const builder = condition === 'demolition' && module.buildDemolitionRoom ? 'buildDemolitionRoom' : 'buildExistingRoom';
      if (typeof module[builder] === 'function') {
        const context = roomContext(THREE, roomId, option, module, !withShell);
        return buildGroup(module, builder, roomId, { THREE, withLevelShell: !withShell, option: context.option });
      }
      const group = new THREE.Group();
      group.userData.warnings = [`${roomId}: existing interior geometry has not been recorded.`];
      return group;
    }
    function finishModel(group) {
      group.userData.condition = condition;
      return condition === 'demolition' ? highlightDemolition(THREE, group) : group;
    }
    if (kind === 'room' && rooms.has(id)) {
      const module = await rooms.get(id)();
      const room = await roomForView(module, id, true);
      if (!levels.has(module.levelId)) {
        warnings.push(`${id}: no parent level yet (levelId ${JSON.stringify(module.levelId ?? '')}). Shown in its own frame.`);
      }
      room.userData.warnings = [...warnings, ...(room.userData.warnings ?? [])];
      room.userData.levelId = module.levelId;
      return finishModel(room);
    }
    if (kind === 'asset' && assets.has(id)) {
      if (condition !== 'design') throw new Error('Choose a house, level or room to compare renovation conditions.');
      const module = await assets.get(id)();
      const asset = await buildGroup(module, 'buildAsset', id, { THREE });
      if (!isPlaceableAsset(module.catalogEntry)) {
        asset.userData.warnings = [...(asset.userData.warnings ?? []), 'To place this asset, add catalogEntry with its name, anchor and dimensions in millimetres to its model builder.'];
      }
      return asset;
    }
    if (scopeId !== 'house' && !(kind === 'level' && levels.has(id))) {
      throw new Error(`Unknown preview scope: ${scopeId}`);
    }

    const root = new THREE.Group();
    root.name = scopeId;
    const floorGroups = new Map();
    // Fetch independent modules together, but build sequentially: imported builders can hold shared state.
    const [levelModules, roomModules] = await Promise.all([
      loadModules([...levels].filter(([levelId]) => kind !== 'level' || id === levelId)),
      kind === 'house' ? loadModules(rooms) : roomsInScope(scopeId).then(entries =>
        loadModules(entries.map(([roomId]) => [roomId, rooms.get(roomId)]))),
    ]);
    for (const [levelId, module] of levelModules) {
      const floor = await buildGroup(module, 'buildLevel', levelId, { THREE, option:selection?.forLevel(levelId) ?? option, scope:scopeId, condition });
      if (kind === 'house') {
        // The exterior view should not have detached floor titles floating over the entrance.
        if (assembly !== 'compare') {
          floor.traverse(node => { if (node.userData.levelTitle) node.visible = false; });
        }
        if (Number.isFinite(module.elevationMm)) {
          floor.position.y = module.elevationMm / 1000;
        } else if (levels.size > 1) {
          warnings.push(`${levelId}: elevationMm is not set, so the floor is drawn at house Z=0. Set it in house/levels/${levelId}/model/build.mjs to align the house.`);
        }
      }
      floorGroups.set(levelId, floor);
      floor.userData.levelId = levelId;
      floor.userData.elevationMm = module.elevationMm;
      floor.userData.walkFloorY = 0;
      root.add(floor);
    }

    const unplaced = [];
    for (const [roomId, module] of roomModules) {
      const floor = floorGroups.get(module.levelId);
      if (floor) {
        if (condition !== 'design' && module.placement === null) {
          warnings.push(`${roomId}: placement in ${module.levelId} is unknown; interior omitted.`);
          continue;
        }
        const room = await roomForView(module, roomId, false);
        room.userData.roomId ??= roomId;
        if (module.placement === undefined || module.placement) {
          applyPlacement(room, module.placement ?? {});
        } else {
          warnings.push(`${roomId}: placement in ${module.levelId} is unknown (placement = null). Shown at the level origin.`);
        }
        floor.add(room);
      } else if (kind === 'house') {
        unplaced.push(await roomForView(module, roomId, true));
        warnings.push(`${roomId}: not in a level yet, so it is shown beside the house. Set levelId and placement in rooms/${roomId}/model/build.mjs.`);
      }
    }
    if (unplaced.length) {
      const group = new THREE.Group();
      group.name = 'unplaced-rooms';
      group.userData.unplaced = true;
      for (const room of unplaced) group.add(room);
      const houseBox = new THREE.Box3().setFromObject(root);
      layOutInRow(THREE, unplaced, houseBox.isEmpty() ? 0 : houseBox.max.x + GAP_M * 2);
      root.add(group);
    }
    if (scopeId === 'house' && floorGroups.size > 1) {
      const traced = [...floorGroups.values()].filter(f => f.userData.planNotice);
      if (traced.length && project.tracedHouseNotice) {
        for (const floor of traced) floor.userData.warnings = (floor.userData.warnings ?? []).filter(w => w !== floor.userData.planNotice);
        warnings.push(project.tracedHouseNotice);
      }
    }
    if (scopeId === 'house' && assembly === 'compare') {
      // Review layout only. The builders' X/Y alignment and elevation inputs stay intact.
      const ordered = [...floorGroups.values()].sort((a, b) => (a.userData.elevationMm ?? 0) - (b.userData.elevationMm ?? 0));
      let cursor = 0;
      for (const floor of ordered) {
        const box = new THREE.Box3().setFromObject(floor);
        if (box.isEmpty()) continue;
        floor.position.x += cursor - box.min.x;
        floor.position.y = 0;
        cursor += box.max.x - box.min.x + 2;
      }
      warnings.push('Compare floors: levels are spread horizontally for review. Choose Stacked to inspect provisional alignment.');
    }
    root.userData.warnings = warnings;
    return finishModel(root);
  }

  return { scopes, build, optionsFor, acceptedTargetFor, defaultOptionFor, previewsFor, allPreviews };
}
