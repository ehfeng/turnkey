import {sameJson} from '../shared/project.mjs';
import {roomBatch} from '../shared/room-batch.mjs';
import {queryGeometry} from '../shared/spatial-queries.mjs';
import {isCompleteRoomContext} from './room-agent-context.mjs';

const id=value=>typeof value==='string'&&!!value.trim()&&value.length<=1024&&!/[\u0000-\u001f\u007f]/.test(value);
const label=value=>typeof value==='string'&&/^[\p{L}\p{N}][\p{L}\p{N} ._'-]{0,99}$/u.test(value)&&value.trim()===value;
function pieceLabel({id,name}){
  if(!label(id))return null;
  return label(name)&&name.toLowerCase()!==id.toLowerCase()?name+' ('+id+')':id;
}

// The context omits individual solids of compound envelopes. Remeasure only
// when the bounds describe the entire measured box, including its anchor.
function measure(context,furniture,query){
  const instances=query.instanceIds.map(id=>furniture.find(piece=>piece.id===id));
  if(instances.some(item=>item.solidCount!==undefined))return null;
  const assets=instances.map(({id,support,bounds,widthMm:w,depthMm:d,heightMm:h})=>({
    id,placementEnvelope:{support,minMm:bounds?bounds.minMm:[-w/2,-d/2,0],maxMm:bounds?bounds.maxMm:[w/2,d/2,h]},
  }));
  const measurement=queryGeometry({
    model:{rooms:[context.room]},catalog:{assets},
    design:{instances:instances.map(item=>({...item,roomId:context.roomId,assetRevision:item.id}))},
  },query);
  return measurement.status==='measured'?measurement.distanceMm:null;
}

function describe({context,input,result,save}){
  if(typeof save!=='boolean'||!isCompleteRoomContext(context,save)||!isCompleteRoomContext(result.context,save)||
    result.contextUnavailable||result.schemaVersion!==1||result.scope!=='native_static_geometry'||result.units!=='mm'||
    result.truncated!==false||!sameJson(result.warnings,[])||!sameJson(result.constraints,[])||
    context.constraints.length||!id(context.room.levelId)||(save&&!id(input.operationId))||
    result.baseRevisionId!==context.revisionId||
    !['projectId','roomId','branch'].every(k=>result[k]===context[k]))return null;

  const {roomId,furniture}=context;
  const state={model:{rooms:[context.room]},design:{instances:furniture.map(item=>({...item,roomId}))}};
  const {edits,queries}=roomBatch(state,{roomId,actions:input.actions,clearances:input.clearances});
  const poses=new Map(edits.map(e=>[e.id,e.pose]));
  const candidate=furniture.map(item=>({...item,...poses.get(item.id)}));
  if(!sameJson(result.edits,edits)||!sameJson(result.affectedObjectIds,[...poses.keys()])||
    sameJson(candidate,furniture)||!Array.isArray(result.clearances)||result.clearances.length!==queries.length)return null;

  const gaps=[],failures=[];
  for(const [i,query] of queries.entries()){
    const {instanceIds,minimumMm}=input.clearances[i];
    const gap=result.clearances[i];
    const {distanceMm,previousDistanceMm}=gap;
    const measured=measure(context,candidate,query);
    // Defer fractional measurements that need a rounding or precision choice.
    if(!sameJson(gap.instanceIds,instanceIds)||gap.minimumMm!==minimumMm||
      gap.status!=='measured'||gap.levelId!==context.room.levelId||!Number.isSafeInteger(distanceMm)||distanceMm<0||
      measured===null||Math.abs(measured-distanceMm)>1e-7||
      (previousDistanceMm!==undefined&&previousDistanceMm!==measure(context,furniture,query))||
      gap.met!==(minimumMm===undefined?undefined:distanceMm>=minimumMm))return null;
    if(gap.met===false)failures.push(gap);
    const names=instanceIds.map(id=>pieceLabel(furniture.find(piece=>piece.id===id)));
    if(!names.every(Boolean))return null;
    gaps.push(names.join('–')+' '+distanceMm+' mm'+(gap.met===false?' (below the '+minimumMm+' mm minimum)':''));
  }

  const blocked=failures.length>0,saved=save&&!blocked;
  if(!sameJson(result.counts,{issues:failures.length,warnings:0,constraints:0})||
    !Array.isArray(result.issues)||result.issues.length!==failures.length||
    !failures.every((gap,i)=>result.issues[i].kind==='minimum_clearance'&&
      ['instanceIds','minimumMm','distanceMm'].every(k=>sameJson(result.issues[i][k],gap[k])))||
    result.status!==(blocked?'blocked':'pass')||result.saved!==saved||
    result.displayMode!==(blocked?'unchanged':saved?'saved':'preview'))return null;

  // Match the persisted room, including the other furniture and decisions.
  // Preview and blocked responses must still describe the original layout.
  const expected={...context};
  if(saved){
    if(!id(result.revisionId)||result.headRevisionId!==result.revisionId||result.revisionId===context.revisionId)return null;
    expected.revisionId=result.revisionId;
    expected.furniture=candidate;
  }else if(result.revisionId!==undefined||result.headRevisionId!==undefined)return null;
  const {headRevisionId,...actual}=result.context;
  delete expected.headRevisionId;
  if(!sameJson(expected,actual))return null;

  const outcome=saved?'Changes saved.':blocked?'Nothing was saved.':'Preview only. Nothing was saved.';
  if(!gaps.length)return outcome;
  return outcome+(gaps.length===1?' The proposed gap was ':' The proposed gaps were ')+
    new Intl.ListFormat('en').format(gaps)+'.';
}

// Plain text for hosts that only need an outcome and the ordered, requested
// gaps. A null result leaves the original response with the caller for review.
// It neither reports a failure nor authorizes retrying an uncertain write.
export function roomEditConfirmation(options){
  try{return describe(options);}
  catch{return null;}
}
