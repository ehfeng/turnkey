import {projectError} from './project.mjs';

function invalid(message,path) {
  throw projectError(400,'invalid_arguments',message,{path});
}

// Resolve references against the running poses. Only the final batch needs to
// fit, so coupled moves can pass through an occupied position without writing it.
export function roomBatch(state,{roomId,actions,clearances=[]}) {
  if (!state.model.rooms.some(room=>room.id===roomId))
    throw projectError(404,'room_not_found','Select a room from the base revision.',{roomId});
  if (!Array.isArray(actions)||!actions.length||actions.length>16)
    invalid('Supply one to sixteen room actions.','/actions');
  if (!Array.isArray(clearances)||clearances.length>16)
    invalid('Supply up to sixteen clearance checks.','/clearances');
  const instances=new Map(state.design.instances.filter(i=>i.roomId===roomId).map(i=>[i.id,{...i}]));
  function instance(id,path) {
    const item=instances.get(id);
    if (!item) invalid('Select a furniture instance in this room.',path);
    return item;
  }
  const edits=new Map();
  actions.forEach((action,index)=>{
    const path='/actions/'+index;
    const item=instance(action?.id,path+'/id');
    const {type,id}=action;
    let pose;
    if (type==='move_by') {
      const {dxMm=0,dyMm=0}=action;
      if (!Number.isSafeInteger(dxMm)||!Number.isSafeInteger(dyMm)||(!dxMm&&!dyMm))
        invalid('Supply a nonzero translation in whole millimeters.',path);
      pose={...(dxMm && {xMm:item.xMm+dxMm}),...(dyMm && {yMm:item.yMm+dyMm})};
    } else if (type==='rotate_by') {
      if (!Number.isSafeInteger(action.degrees)||!action.degrees)
        invalid('Supply a nonzero rotation in whole degrees.',path+'/degrees');
      pose={yawDeg:item.yawDeg+action.degrees};
    } else if (type==='move_toward'||type==='move_away') {
      const target=instance(action.targetId,path+'/targetId');
      const dx=target.xMm-item.xMm, dy=target.yMm-item.yMm;
      const span=Math.hypot(dx,dy), {distanceMm}=action;
      if (!span||!Number.isFinite(span)) invalid('Use distinct furniture origins to define a direction.',path+'/targetId');
      if (!Number.isSafeInteger(distanceMm)||distanceMm<=0||(type==='move_toward'&&distanceMm>=span))
        invalid('Move a positive whole number of millimeters without reaching or crossing the target origin.',path+'/distanceMm');
      const sign=type==='move_toward'?1:-1;
      const delta=v=>sign*Math.sign(v)*Math.round(Math.abs(v)/span*distanceMm);
      const x=delta(dx), y=delta(dy);
      // Project the remaining vector onto the original direction. Squaring
      // hypot can round upward and let a move end exactly at its target.
      if (type==='move_toward'&&(dx-x)*dx+(dy-y)*dy<=0)
        invalid('Rounding the move to whole millimeters would reach or cross the target origin.',path+'/distanceMm');
      pose={...(x && {xMm:item.xMm+x}),...(y && {yMm:item.yMm+y})};
    } else invalid('Unknown room action.',path+'/type');
    Object.assign(item,pose);
    if (!edits.has(id)) edits.set(id,{type:'move_furniture',id,pose:{}});
    Object.assign(edits.get(id).pose,pose);
  });
  const queries=clearances.map((rule,index)=>{
    const path='/clearances/'+index, ids=rule?.instanceIds;
    if (!Array.isArray(ids)||ids.length!==2||ids[0]===ids[1])
      invalid('Select two distinct furniture instances.',path+'/instanceIds');
    ids.forEach((id,i)=>instance(id,path+'/instanceIds/'+i));
    if (rule.minimumMm!==undefined&&(!Number.isSafeInteger(rule.minimumMm)||rule.minimumMm<0))
      invalid('Supply a nonnegative minimum in whole millimeters.',path+'/minimumMm');
    return {type:'clearance',instanceIds:ids};
  });
  return {edits:[...edits.values()],queries};
}
