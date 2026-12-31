// Benchmark only. A host may pass the returned proposal to the same pinned
// room.evaluate() as an agent. Never infer save intent or draw unchecked poses.
import {parseEdit} from './input-variants.mjs';

const phrase=/^[Mm]ove ([A-Za-z0-9_-]+) ([1-9]\d{0,8}) mm toward ([A-Za-z0-9_-]+)(?:, keeping at least ([1-9]\d{0,8}) mm clear)?\.?$/;

function uniquePiece(furniture,id) {
  // A different piece's name or case variant could also match the typed ID.
  const matches=furniture.filter(item=>[item.id,item.name].some(
    value=>value?.trim().toLowerCase()===id.toLowerCase()));
  const piece=matches[0];
  if (matches.length!==1 || piece.id!==id || piece.placementEnvelope!=='measured' ||
      piece.support!=='floor' || piece.wallMount || piece.supportInstanceId || piece.bounds || piece.offsetMm ||
      ![piece.xMm,piece.yMm,piece.zMm,piece.yawDeg].every(Number.isFinite) ||
      ![piece.widthMm,piece.depthMm,piece.heightMm].every(n=>Number.isFinite(n)&&n>0)) return null;
  return piece;
}

export function fastPreview(context,request,options) {
  if (options?.enabled!==true || typeof request!=='string' || request.length>256) return null;
  const match=phrase.exec(request);
  if (!match) return null;
  const [,id,distance,target,minimum]=match;
  try {
    if (context.schemaVersion!==1 || context.units!=='millimeters' || context.coordinates.furniture!=='room-local' ||
        ![context.projectId,context.branch,context.revisionId,context.roomId].every(v=>typeof v==='string'&&v.trim()) ||
        context.room.id!==context.roomId || !context.room.polygonMm ||
        (context.headRevisionId!==undefined && context.headRevisionId!==context.revisionId) ||
        context.selection || context.openings.length || context.constraints.length || context.relatedDecisions.length ||
        context.recordedDecisions?.length || context.unchecked.some(v=>!['camera_direction','door_swings','walking_paths'].includes(v)))
      return null;
    const from=uniquePiece(context.furniture,id), to=uniquePiece(context.furniture,target);
    if (!from || !to || Number(distance)>=Math.hypot(to.xMm-from.xMm,to.yMm-from.yMm)) return null;
    // The shared decoder checks room eligibility, exact IDs and the action schema.
    const guard=minimum===undefined?'':' '+minimum;
    return parseEdit(`toward ${id} ${target} ${distance}, gap ${id} ${target}${guard}`,'short',context);
  } catch {
    return null;
  }
}
