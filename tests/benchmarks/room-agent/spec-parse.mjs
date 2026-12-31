// A host may opt into this benchmark parser for a warm, authorized room.
// It only proposes actions and checks. Save authorization stays with the host.
import {roomBatch} from '../../../server/room-edits.mjs';
import {parseEdit} from './input-variants.mjs';

const move=/^(?:move|slide|bring|shift) (?:the )?([a-z][\w-]*) (\d+(?:\.\d+)? ?(?:mm|cm|m)) (?:straight )?towards? (?:the )?([a-z][\w-]*)(?: center)?$/i;
const turn=/^(?:turn|rotate) (?:the )?([a-z][\w-]*) (?:by )?([+-][1-9]\d{0,2}) degrees$/i;
const guard=/^(?:the )?(.+?) is at least (\d+(?:\.\d+)? ?(?:mm|cm|m))$/i;
const pair=/^([a-z][\w-]*)[–—]([a-z][\w-]*) gap$/i;
const simplePair=/^([a-z]\w*)-([a-z]\w*) gap$/i;
const between=/^gap between (?:the )?([a-z][\w-]*) and (?:the )?([a-z][\w-]*)$/i;

function millimeters(raw){
  // Shift decimal digits exactly. Do not round either a move or a guard.
  const [,whole,fraction='',unit]=/^(0|[1-9]\d{0,8})(?:\.(\d+))? ?(mm|cm|m)$/.exec(raw);
  const digits={mm:0,cm:1,m:3}[unit];
  if(/[1-9]/.test(fraction.slice(digits)))throw Error('Fractional millimeter');
  return Number(whole+fraction.slice(0,digits).padEnd(digits,'0'));
}

function parseAction(clause){
  const rotation=turn.exec(clause);
  if(rotation){
    const [,id,value]=rotation,degrees=Number(value);
    if(Math.abs(degrees)>=360)throw Error('Unsupported rotation');
    return {type:'rotate_by',id,degrees};
  }
  const [,id,amount,targetId]=move.exec(clause);
  return {type:'move_toward',id,targetId,distanceMm:millimeters(amount)};
}

function parseGuard(clause){
  const [,objects,amount]=guard.exec(clause);
  const [,a,b]=pair.exec(objects)??simplePair.exec(objects)??between.exec(objects);
  return {instanceIds:[a,b],minimumMm:millimeters(amount)};
}

function eligible(context){
  const {room,coordinates,projectId,branch,roomId,revisionId,headRevisionId}=context;
  return context.schemaVersion===1 && context.units==='millimeters' && coordinates.furniture==='room-local' &&
    coordinates.polygonAndWalls==='level-local' && [projectId,branch,roomId,revisionId].every(v=>typeof v==='string'&&v.trim()) &&
    (headRevisionId===undefined||headRevisionId===revisionId) && room.id===roomId &&
    Array.isArray(room.polygonMm) && room.polygonMm.length>=3 && context.selection===null &&
    !context.workingCopyId && [context.openings,context.constraints,context.relatedDecisions,context.recordedDecisions??[]]
      .every(list=>Array.isArray(list)&&!list.length) &&
    context.unchecked.every(v=>['camera_direction','door_swings','walking_paths'].includes(v)) &&
    context.furniture.every(f=>f.placementEnvelope==='measured' && f.support==='floor' && !f.wallMount &&
      !f.supportInstanceId && !f.bounds && !f.offsetMm && !f.solidCount &&
      [f.xMm,f.yMm,f.zMm,f.yawDeg].every(Number.isFinite) &&
      [f.widthMm,f.depthMm,f.heightMm].every(n=>Number.isFinite(n)&&n>0));
}

export function compileProposal(context,request){
  if(typeof request!=='string'||request.length>1024||/[\r\n]/.test(request))return null;
  try{
    if(!eligible(context))return null;
    // Require the entire request to parse, including the conjunction between
    // the two guards. A trailing qualification cannot be silently dropped.
    const [instructions,condition,report,...extra]=request.trim().replace(/\.$/,'').split('. ');
    if(extra.length || (report!==undefined&&!/^report both proposed gaps in that order$/i.test(report)))return null;
    const [,count,rules]=/^save (both|the pair|all (?:two|three|four))(?: together)? only if (.+)$/i.exec(condition);
    const parts=instructions.split(/,? and /i);
    if(parts.length!==2)return null;
    const actions=[...parts[0].split(', '),parts[1]].map(parseAction);
    if(actions.length!==({both:2,'the pair':2,'all two':2,'all three':3,'all four':4})[count.toLowerCase()] ||
      new Set(actions.map(a=>a.id)).size!==actions.length)return null;
    const moved=new Set(actions.filter(a=>a.type==='move_toward').map(a=>a.id));
    if(actions.some(a=>moved.has(a.targetId)))return null;
    const clearances=rules.split(/ and (?=(?:the )?(?:gap between |[\w–—-]+ gap is ))/i).map(parseGuard);
    if(clearances.length!==2||clearances[0].instanceIds.every(id=>clearances[1].instanceIds.includes(id)))return null;

    // The decoder checks the native scope, freshness, write access, complete
    // inventory, exact IDs, action schema and bounds on all distances.
    const proposal=parseEdit(JSON.stringify({actions,clearances}),'json',context);
    const refs=new Set([...actions.flatMap(a=>[a.id,a.targetId].filter(Boolean)),...clearances.flatMap(g=>g.instanceIds)]);
    for(const id of refs){
      const matches=context.furniture.filter(f=>[f.id,f.name].some(v=>v?.trim().toLowerCase()===id.toLowerCase()));
      if(matches.length!==1||/^(?:it|this|that|them|not|never|unless|except|no)$/i.test(id))return null;
    }
    // Resolve on a copy to reject any move reaching or crossing its target,
    // including cases where rounding a diagonal move would overshoot.
    const {room,roomId,furniture}=context;
    roomBatch({model:{rooms:[room]},design:{instances:furniture.map(f=>({...f,roomId}))}},{roomId,...proposal});
    return proposal;
  }catch{
    return null;
  }
}
