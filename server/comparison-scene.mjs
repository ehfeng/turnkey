import {normalizeDesignSnapshot} from '../shared/design.mjs';
import {validateProjectModel} from '../shared/project-model.mjs';

export const comparisonRoomId='room';
const maxBytes=80*1024;
const byId=rows=>new Map(rows.map(row=>[row.id,row]));
const fields=(row,keys)=>Object.fromEntries(keys.filter(key=>row[key]!==undefined).map(key=>[key,row[key]]));

// Even a catalog ID can be a private source path or a fetchable asset hash.
// Assign aliases in drawing order, independently of unrelated rooms.
function aliases(rows,prefix) {
  return new Map(rows.map(({id},i)=>[id,prefix+(i||'')]));
}

function measuredBox(id,asset) {
  if (!asset) return;
  let bounds=asset.placementEnvelope;
  if (!bounds) {
    // Older catalogs store a centered footprint and an optional anchor offset.
    const {widthMm:w,depthMm:d,heightMm:h}=asset;
    const [x,y]=asset.offsetMm??[0,0];
    if (![w,d,h,x,y].every(Number.isFinite)) return;
    bounds={support:'floor',minMm:[x-w/2,y-d/2,0],maxMm:[x+w/2,y+d/2,h]};
  }
  return {id,format:'turnkey-measured-box',placementEnvelope:fields(bounds,['support','minMm','maxMm'])};
}

// A continuous exterior wall can run past several rooms. An aperture farther
// down the wall belongs only to the room whose measured span it intersects.
function visibleOpenings(openings,walls,roomId) {
  const spans=new Map(walls.map(wall=>[wall.id,wall.boundaryAttachments?.filter(row=>row.roomId===roomId)]));
  return openings.filter(({wallId,offsetMm,widthMm})=>spans.has(wallId) &&
    (roomId===undefined || !spans.get(wallId)?.length ||
      spans.get(wallId).some(row=>offsetMm+widthMm>row.fromMm && offsetMm<row.toMm)));
}

function snapshot({state,completeness},roomId) {
  const {model,design,catalog}=state;
  if (completeness==='source-only' || model?.schemaVersion!==1) return;
  const rooms=model.rooms.filter(room=>roomId===undefined || room.id===roomId);
  if (!rooms.length || rooms.some(room=>!room.polygonMm?.length)) return;
  const roomIds=aliases(rooms,comparisonRoomId);
  const walls=model.walls.filter(wall=>roomId===undefined || wall.roomIds.includes(roomId));
  const wallIds=aliases(walls,'wall');
  const levels=model.levels.filter(level=>roomId===undefined || rooms[0].levelId===level.id);
  const levelIds=aliases(levels,'level');
  const finishes=byId(model.finishes??[]), colors=new Map();
  function finish({finishId}) {
    if (finishId==null) return {};
    const color=finishes.get(finishId).color.toLowerCase();
    if (!colors.has(color)) colors.set(color,{id:'finish'+colors.size,color});
    return {finishId:colors.get(color).id};
  }

  // Rebuild just the typed surfaces. Mesh revisions, attachments, boards,
  // names, records, source code and viewer options never enter the card.
  const geometry={
    schemaVersion:1,
    levels:levels.map(({id,elevationMm})=>({id:levelIds.get(id),name:levelIds.get(id),elevationMm})),
    rooms:rooms.map(room=>({
      id:roomIds.get(room.id),name:roomIds.get(room.id),levelId:levelIds.get(room.levelId),
      ...fields(room,['polygonMm','originMm','yawDeg','outdoor']),...finish(room),
    })),
    walls:walls.map(wall=>({
      id:wallIds.get(wall.id),roomIds:wall.roomIds.filter(id=>roomIds.has(id)).map(id=>roomIds.get(id)),
      ...(wall.levelId!=null && {levelId:levelIds.get(wall.levelId)}),
      ...fields(wall,['startMm','endMm','thicknessMm','heightMm','classification']),...finish(wall),
    })),
    openings:visibleOpenings(model.openings,walls,roomId).map((row,i)=>({
      id:'opening'+i,wallId:wallIds.get(row.wallId),
      ...fields(row,['kind','offsetMm','sillMm','widthMm','heightMm','doorType','faceSide']),
    })),
    finishes:[...colors.values()],
  };

  const items=(design?.instances??[]).filter(row=>roomIds.has(row.roomId));
  const itemIds=aliases(items,'item'), source=byId(catalog?.assets??[]), assets=new Map();
  const instances=[];
  for (const item of items) {
    const {id,roomId,assetRevision,wallMount,supportInstanceId}=item;
    if (!assets.has(assetRevision)) {
      const box=measuredBox('box'+assets.size,source.get(assetRevision));
      if (!box) return;
      assets.set(assetRevision,box);
    }
    instances.push({
      id:itemIds.get(id),roomId:roomIds.get(roomId),assetRevision:assets.get(assetRevision).id,
      ...fields(item,['xMm','yMm','zMm','yawDeg']),
      ...(wallMount && {wallMount:{wallId:wallIds.get(wallMount.wallId),side:wallMount.side}}),
      ...(supportInstanceId && {supportInstanceId:itemIds.get(supportInstanceId)}),
    });
  }
  return {
    model:geometry,design:normalizeDesignSnapshot({schemaVersion:1,geometryRevision:'preview',instances}),
    catalog:{schemaVersion:1,assets:[...assets.values()]},
  };
}

// Never substitute a partial scene for an unavailable side. The caller can
// still supply a schematic or the saved comparison link for historical data.
export function comparisonScene(a,b,roomId) {
  try {
    const pair=[snapshot(a,roomId),snapshot(b,roomId)];
    if (!pair[0] || !pair[1]) return;
    const [left,right]=pair.map(state=>JSON.stringify(state));
    // Validated fields are numbers, ASCII enums, hex colors and local aliases.
    if (left===right || left.length+right.length+3>maxBytes) return;
    for (const {model,design,catalog} of pair) validateProjectModel(model,undefined,design,catalog);
    return pair;
  } catch {
    return undefined;
  }
}
