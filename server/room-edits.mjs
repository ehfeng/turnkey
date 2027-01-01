import {spatialReport} from './spatial-report.mjs';
import {roomBatch} from '../shared/room-batch.mjs';
export {roomBatch};

// Use the same model, placement and host checks as evaluate_project_edits.
// The caller publishes only this exact candidate, inside the store transaction.
export function planRoomEdit(projectId,input,{base,evaluate}) {
  const {branch,roomId,baseRevisionId}=input;
  const {edits,queries}=roomBatch(base.state,input);
  const {state,issues,affectedObjectIds}=evaluate(edits);
  const checked=checkRoomClearances(spatialReport(state,queries,issues,base.state),input.clearances);
  return {state,result:{projectId,branch,roomId,baseRevisionId,saved:false,edits,affectedObjectIds,...checked}};
}

// Match the rounding tolerance for persistent minimum_clearance rules.
export function meetsRoomMinimum(distanceMm,minimumMm) {
  return distanceMm+Math.min(1e-7,minimumMm*1e-12)>=minimumMm;
}

export function checkRoomClearances({results,...report},requested) {
  const clearances=results.map(({query:{instanceIds},...measurement},i)=>{
    const {minimumMm}=requested[i];
    const result={instanceIds,...measurement};
    if (minimumMm===undefined) return result;
    result.minimumMm=minimumMm;
    if (result.status!=='measured') return result;
    result.met=meetsRoomMinimum(result.distanceMm,minimumMm);
    if (!result.met) {
      report.status='blocked';
      report.counts.issues++;
      if (report.issues.length<100) report.issues.push({kind:'minimum_clearance',
        message:'The proposed gap is below the requested minimum.',instanceIds,minimumMm,distanceMm:result.distanceMm});
      else report.truncated=true;
    }
    return result;
  });
  if (report.status==='pass'&&report.truncated) report.status='incomplete';
  return {...report,clearances};
}

export function roomEdit(store,input,actor,save) {
  if (save) return store.applyRoomEdit({...input,actor});
  return planRoomEdit(store.projectId,input,store.createEditEvaluator({...input,actor})).result;
}
