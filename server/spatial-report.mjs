import {equal} from '../shared/project.mjs';
import {constraintResults} from '../shared/project-model.mjs';
import {queryGeometry, spatialDiagnostics} from '../shared/spatial-queries.mjs';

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
