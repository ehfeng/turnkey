import {copy, equal, hasProjectSource, projectError} from '../shared/project.mjs';
import {constraintResults} from '../shared/project-model.mjs';
import {queryGeometry, spatialDiagnostics} from '../shared/spatial-queries.mjs';
import {roomFloorMetrics} from './measure-geometry.mjs';
import {prepareInitialState} from './project-board-tools.mjs';

function invalid(message) {
  throw projectError(400,'invalid_arguments',message,{documentationTopic:'spatial'});
}

// Constrain each list independently. Issues can contain several related entities.
// Summaries always use the full counts, including failures outside the page.
export function spatialReport(state,queries,issues,before) {
  const results=queries.map(query=>{
    const result={query,...queryGeometry(state,query)};
    if (before && query.type==='clearance') {
      const previous=queryGeometry(before,query);
      if (previous.status==='measured') result.previousDistanceMm=previous.distanceMm;
    }
    return result;
  });
  const constraints=constraintResults(state);
  const warnings=spatialDiagnostics(state);
  if (before) warnings.push(...wallWarnings(before,state));
  if (state.model.meshes?.length) warnings.push({
    kind:'unverified_meshes',message:'Retained meshes are not tested as obstacles. Only modeled walls and measured placement solids are checked.'
  });
  for (const rule of constraints) {
    if (rule.priority!=='preferred' || rule.status==='pass') continue;
    warnings.push({kind:rule.status==='unknown'?'constraint_unknown':'constraint_violation',
      constraintId:rule.id,instanceIds:rule.instanceIds,minimumMm:rule.minimumMm,measurement:rule.measurement,source:rule.source,
      message:'A preferred clearance is unmet or could not be measured.'});
  }
  const incomplete=results.some(r=>r.status==='unknown' || r.truncated) ||
    constraints.some(r=>r.status==='unknown') ||
    warnings.some(w=>['missing_placement_geometry','unverified_meshes','incomplete_geometry','diagnostics_truncated'].includes(w.kind));
  return {schemaVersion:1,units:'mm',scope:'native_static_geometry',
    status:issues.length?'blocked':incomplete?'incomplete':warnings.length?'warning':'pass',
    results,issues:issues.slice(0,100),warnings:warnings.slice(0,100),constraints:constraints.slice(0,100),
    counts:{issues:issues.length,warnings:warnings.length,constraints:constraints.length},
    truncated:results.some(r=>r.truncated) || [issues,warnings,constraints].some(list=>list.length>100) || warnings.some(w=>w.kind==='diagnostics_truncated')};
}

export function queryRevision(store,{revisionId,queries}) {
  const {state,completeness}=store.getRevision(revisionId,{includeState:true});
  if (state && hasProjectSource(state)) throw projectError(409,'source_build_required','Spatial queries require a native model.');
  if (!state?.model || !state.design || (completeness && completeness!=='complete')) throw projectError(409,'editable_model_required','Select a complete native model.');
  return {projectId:store.projectId,revisionId,...spatialReport(state,queries,[])};
}

// A room ID on a wall expresses adjacency only. An unattached room polygon
// cannot safely be moved or certified just because a wall endpoint changed.
function wallWarnings(before,after) {
  const previous=new Map(before.model.walls.map(wall=>[wall.id,wall]));
  const warnings=[];
  for (const wall of after.model.walls) {
    const prior=previous.get(wall.id);
    if (!prior || (equal(prior.startMm,wall.startMm) && equal(prior.endMm,wall.endMm) && prior.thicknessMm===wall.thicknessMm)) continue;
    const roomIds=wall.roomIds.filter(id=>!wall.boundaryAttachments?.some(a=>a.roomId===id));
    if (roomIds.length) warnings.push({kind:'unverified_boundary',wallId:wall.id,roomIds,
      message:'The wall moved without a recorded boundary attachment for these rooms. Check their footprints explicitly.'});
  }
  return warnings;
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
