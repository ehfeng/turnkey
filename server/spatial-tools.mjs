import {copy, equal, hasProjectSource, projectError} from '../shared/project.mjs';
import {spatialReport} from './spatial-report.mjs';
import {roomFloorMetrics} from './measure-geometry.mjs';
import {prepareInitialState} from './project-board-tools.mjs';

export {spatialReport};

function invalid(message) {
  throw projectError(400,'invalid_arguments',message,{documentationTopic:'spatial'});
}

export function queryRevision(store,{revisionId,queries}) {
  const {state,completeness}=store.getRevision(revisionId,{includeState:true});
  if (state && hasProjectSource(state)) throw projectError(409,'source_build_required','Spatial queries require a native model.');
  if (!state?.model || !state.design || (completeness && completeness!=='complete')) throw projectError(409,'editable_model_required','Select a complete native model.');
  return {projectId:store.projectId,revisionId,...spatialReport(state,queries,[])};
}

export function evaluateProject(store,input,actor,boardTools) {
  const {branch,baseRevisionId,edits,queries=[],floorPlan}=input;
  if (input.state!==undefined) {
    if (branch!==undefined || baseRevisionId!==undefined || edits!==undefined)
      invalid('Supply either initial state or a revision-pinned edit batch.');
    const draft=copy(input.state);
    prepareInitialState(draft,floorPlan,boardTools);
    const {state,issues}=store.evaluateInitialState(draft);
    return {projectId:store.projectId,baseRevisionId:null,...spatialReport(state,queries,issues)};
  }
  if (!branch || !baseRevisionId || !edits || floorPlan!==undefined)
    invalid('Supply branch, baseRevisionId and edits, or the state for an empty project.');
  const {state,issues,affectedObjectIds,baseState}=store.evaluateEdits({branch,baseRevisionId,edits,actor});
  const original=new Map(baseState.model.rooms.map(room=>[room.id,room.polygonMm]));
  const changedRooms=[];
  for (const {id,polygonMm} of state.model.rooms) {
    const previous=original.get(id);
    if (!equal(previous??null,polygonMm) || !original.has(id)) {
      changedRooms.push({roomId:id,beforeAreaMm2:roomFloorMetrics(previous)?.areaMm2??null,
        afterAreaMm2:roomFloorMetrics(polygonMm)?.areaMm2??null});
    }
  }
  return {projectId:store.projectId,branch,baseRevisionId,affectedObjectIds,changedRooms,
    ...spatialReport(state,queries,issues,baseState)};
}
