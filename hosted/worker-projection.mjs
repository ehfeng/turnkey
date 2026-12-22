import {sourceFootprint} from '../shared/source-objects.mjs';
import {isSeatLabel, isWalkSeat} from '../shared/walk-seat.mjs';

// Public render data deliberately uses its own schema. House records and editable
// source metadata travel only through the authenticated project API.
const pick = (row, fields) => Object.fromEntries(fields.split(' ').filter(k=>Object.hasOwn(row,k)).map(k=>[k,row[k]]));
const fields = {
  levels:'id name elevationMm', finishes:'id color', rooms:'id name levelId finishId originMm polygonMm yawDeg',
  walls:'id levelId roomIds startMm endMm thicknessMm heightMm finishId',
  openings:'id kind wallId offsetMm widthMm sillMm heightMm',
};
const digest = value => /^(?:sha256:)?([a-f0-9]{64})$/.exec(value)?.[1];
function modelRow(group,row) {
  const result = pick(row,fields[group]);
  if(group==='openings' && row.kind==='door' && row.doorType==='inline-sliding') {
    result.doorType=row.doorType;
    if(row.faceSide==='left' || row.faceSide==='right') result.faceSide=row.faceSide;
  }
  if(group==='walls' && row.boundaryAttachments) result.boundaryAttachments = row.boundaryAttachments.map(a=>({
    ...pick(a,'id roomId edgeIndex fromMm toMm toleranceMm'), sourceRef:'published geometry'
  }));
  return result;
}
export function publicProjection(state) {
  const model = pick(state.model,'schemaVersion placementValidationVersion');
  for(const group of Object.keys(fields)) model[group] = (state.model[group] ?? []).map(r=>modelRow(group,r));
  const alias = new Map((state.catalog?.assets ?? []).map(a=>[a.id,digest(a.sha256)]));
  const ref = key => alias.get(key) ?? digest(key);
  const hashes = new Set();
  function include(key) {
    if (key == null) return key;
    const hash = ref(key);
    if(!hash) throw Error('Published geometry has an unresolved asset.');
    hashes.add(hash);
    return hash;
  }
  model.meshes = (state.model.meshes ?? []).map(row=>{
    const m = {...pick(row,'id levelId roomId positionMm yawDeg'),assetRevision:include(row.assetRevision),editableParameters:[]};
    if (row.replaces) {
      const r = row.replaces;
      m.replaces = {...pick(r,'group id finishColor finishMaterialIds'),record:modelRow(r.group,r.record)};
      if(r.wallFrame) m.replaces.wallFrame = pick(r.wallFrame,'startMm endMm thicknessMm');
      if(r.openings) m.replaces.openings = r.openings.map(o=>modelRow('openings',o));
    }
    return m;
  });
  // Opaque renderer-local aliases preserve individual assets with shared geometry.
  const used = new Set(state.design.instances.map(r=>r.assetRevision));
  const assets = (state.catalog?.assets ?? []).filter(a=>used.has(a.id));
  const names = new Map(assets.map(a=>[a.id,a.name]));
  const ids = new Map(assets.map((a,i)=>[a.id,'item-'+i]));
  const catalog = {schemaVersion:1, assets:assets.map(a=>{
    const c = {...pick(a,'widthMm depthMm heightMm offsetMm format'),id:ids.get(a.id),sha256:include(a.sha256)};
    if(a.placementEnvelope) {
      c.placementEnvelope = pick(a.placementEnvelope,'minMm maxMm support');
      if(a.placementEnvelope.solids) c.placementEnvelope.solids = a.placementEnvelope.solids.map(b=>pick(b,'minMm maxMm'));
    }
    return c;
  })};
  const design = {...pick(state.design,'schemaVersion geometryRevision'),instances:state.design.instances.map(row=>{
    const r={...pick(row,'id roomId xMm yMm zMm yawDeg supportInstanceId'),assetRevision:ids.get(row.assetRevision)};
    if(row.walkSeat===true || isSeatLabel(row.id,row.name,row.assetRevision,names.get(row.assetRevision))) r.walkSeat=true;
    if(row.wallMount) r.wallMount=pick(row.wallMount,'side wallId');
    return r;
  })};
  const roomContext = (state.roomContext ?? []).map(r=>({...pick(r,'roomId meshId'),assetRevision:include(r.assetRevision)}));
  const presentationAssets = {};
  for (const [from,to] of Object.entries(state.presentationAssets ?? {})) {
    if(hashes.has(from)) presentationAssets[from]=include(to);
  }
  const roomViewOptions = Object.fromEntries(Object.entries(state.roomViewOptions ?? {}).map(([id,opts])=>[id,pick(opts,'mixedSamples sampleRoomIds contentOnly')]));
  return {scene:{model,design,catalog,records:{},roomContext,roomViewOptions,presentationAssets},hashes};
}

// Only Three's rendering fields and the Turnkey interaction, cutaway and lighting hints
// needed by this viewer may cross from private object metadata to the public site.
function renderHints(data) {
  const out={};
  for(const k of ['roomId','wallId','wallRoomId','itemId','levelId','kind','entityId']) if(typeof data[k]==='string') out[k]=data[k];
  for(const k of ['roomSurface','roomRegion','ceiling','wallFinish','reviewLabel','demolitionHighlight','walkable']) if(typeof data[k]==='boolean') out[k]=data[k];
  const vector = (v,size) => Array.isArray(v) && v.length===size && v.every(Number.isFinite);
  if(data.roomRegion && vector(data.roomRegion.min,3) && vector(data.roomRegion.max,3)) {
    const {min,max,footprint}=data.roomRegion;
    out.roomRegion={min,max};
    if(Array.isArray(footprint) && footprint.every(p=>vector(p,2))) out.roomRegion.footprint=footprint;
  }
  if(data.wallPlane && vector(data.wallPlane.point,3) && vector(data.wallPlane.normal,3)) out.wallPlane=pick(data.wallPlane,'point normal');
  if(data.inlineSlidingLeaf===-1 || data.inlineSlidingLeaf===1) out.inlineSlidingLeaf=data.inlineSlidingLeaf;
  const door=data.inlineSlidingDoor;
  if(Number.isFinite(door?.position) && Math.abs(door.position)<=1 &&
      [door.widthMm,door.heightMm,door.thicknessMm,door.clearanceMm].every(n=>Number.isFinite(n) && n>0)) {
    out.inlineSlidingDoor=pick(door,'widthMm heightMm thicknessMm clearanceMm position');
  }
  const hinge=data.hingedDoor;
  if(hinge && Number.isFinite(hinge.position) && hinge.position>=0 && hinge.position<=1 &&
    Number.isFinite(hinge.angleRad) && Math.abs(hinge.angleRad)>0 && Math.abs(hinge.angleRad)<=Math.PI &&
    Number.isFinite(hinge.closedRotationY) && Math.abs(hinge.closedRotationY)<=2*Math.PI)
    out.hingedDoor=pick(hinge,'position angleRad closedRotationY');
  if(data.turnkeyRoomEnvironment) out.turnkeyRoomEnvironment=pick(data.turnkeyRoomEnvironment,'sigma matteScale reflectiveMetalness');
  return out;
}
export function publicGeometry(document) {
  if(!document.object || document.metadata?.type!=='Object') throw Error('Invalid Three.js geometry.');
  const result=pick(document,'metadata geometries materials textures images animations skeletons shapes object');
  function clean(value) {
    if(!value || typeof value!=='object') return;
    if(Array.isArray(value)) {
      if(value.length && typeof value[0]==='object') for(const v of value) clean(v);
      return;
    }
    const footprint = value.matrix && sourceFootprint(value);
    const data = value.userData ?? {};
    const seat = value.matrix && isWalkSeat({name:value.name,userData:data});
    if(Object.hasOwn(value,'userData')) value.userData=renderHints(data);
    if(footprint) {
      (value.userData ??= {}).sourceFootprint=true;
      // Preserve the room selected by inspectSourceObjects before discarding
      // private declarations. Subsequent projections keep the resolved room.
      const roomId=[data.turnkeyObject?.roomId,data.turnkeyPlacement?.roomId,data.roomId]
        .find(id=>typeof id==='string' && id.trim());
      if(roomId) value.userData.roomId=roomId;
    }
    if(seat) (value.userData ??= {}).walkSeat=true;
    delete value.name;
    for(const [k,v] of Object.entries(value)) if(k!=='userData') clean(v);
  }
  clean(result);
  return result;
}
