import {normalizeDesignSnapshot} from '../shared/design.mjs';
import {modelRelationships} from '../shared/project-model.mjs';
import {hasProjectSource,projectError} from '../shared/project.mjs';
import {validPlacementEnvelope} from '../shared/placement-geometry.mjs';

const inputKinds=['model','design','catalog','records'];
const sourceKinds=['source','importProvenance'];
const pick=(row,keys)=>Object.fromEntries(keys.filter(key=>row[key]!==undefined).map(key=>[key,row[key]]));

// Keep whole objects and IDs intact. A large room needs a full read before inferring
// that an object is unique or a rule is absent.
function bounded(rows,key,omitted,remaining=6000) {
  let i=0;
  for (const row of rows) {
    remaining-=JSON.stringify(row).length;
    if (remaining<0) break;
    i++;
  }
  if (i===rows.length) return rows;
  omitted[key]=rows.length-i;
  return rows.slice(0,i);
}

function furnitureFacts(instance,asset,source) {
  const facts=pick(instance,['id','assetRevision','xMm','yMm','zMm','yawDeg','supportInstanceId','wallMount']);
  if (typeof asset?.name==='string') facts.name=asset.name;
  const envelope=asset?.placementEnvelope;
  const measured=validPlacementEnvelope(envelope);
  facts.placementEnvelope=measured ? (source?'declared':'measured') : 'unknown';
  for (const [axis,key] of ['widthMm','depthMm','heightMm'].entries()) {
    const size=asset?.[key];
    facts[key]=Number.isFinite(size) && size>0 ? size : measured ? envelope.maxMm[axis]-envelope.minMm[axis] : null;
  }
  if (asset?.offsetMm) facts.offsetMm=asset.offsetMm;
  if (measured) {
    facts.support=envelope.support;
    // Preserve off-center anchors and flag multi-solid envelopes.
    const min=[-facts.widthMm/2,-facts.depthMm/2,0],max=[facts.widthMm/2,facts.depthMm/2,facts.heightMm];
    if (envelope.solids || envelope.minMm.some((v,i)=>v!==min[i]) || envelope.maxMm.some((v,i)=>v!==max[i])) {
      facts.bounds=pick(envelope,['minMm','maxMm']);
      if (envelope.solids) facts.solidCount=envelope.solids.length;
    }
  }
  return facts;
}

function decisionFacts(row) {
  const fields=['id','summary','rationale','objectIds'];
  const result=pick(row,[...fields,'outcome','partialChoices']);
  if (row.choices) result.choices=row.choices.map(choice=>pick(choice,fields));
  return result;
}

// Older custom adapters expose only the individual read_working_input calls.
// Check the current version after fetching them so a concurrent edit is visible.
async function adapterSnapshot({workingCopyId,draftVersion},{sourceAuthoring,actor}) {
  if (!sourceAuthoring?.get || !sourceAuthoring.readInput)
    throw projectError(409,'source_authoring_unavailable','This installation cannot read private drafts.');
  const inputs=await Promise.all(inputKinds.map(component=>
    sourceAuthoring.readInput({workingCopyId,draftVersion,component},{actor})));
  const draft=await sourceAuthoring.get({workingCopyId},{actor});
  if (inputs.some((row,i)=>row.component!==inputKinds[i] || row.draftVersion!==draftVersion))
    throw projectError(409,'draft_conflict','The working inputs do not match this draft version.');
  return {draft,state:Object.fromEntries(inputs.map(({component,value})=>[component,value]))};
}

async function draftInputs({workingCopyId,draftVersion,branch,revisionId},{sourceAuthoring,actor}) {
  if (workingCopyId===undefined || draftVersion===undefined)
    throw projectError(400,'invalid_arguments','Pass workingCopyId and draftVersion together.');
  const input={workingCopyId,draftVersion};
  const {draft,state,revision}=sourceAuthoring?.roomEditSnapshot
    ? await sourceAuthoring.roomEditSnapshot(input,{actor})
    : await adapterSnapshot(input,{sourceAuthoring,actor});
  if (draft.branch!==branch || (revisionId!==undefined && draft.baseRevisionId!==revisionId) ||
      draft.draftVersion!==draftVersion || (revision && revision.id!==draft.baseRevisionId))
    throw projectError(409,'draft_conflict','Read the current working copy and use its branch, base revision and draft version.');
  // set_working_inputs accepts incomplete snapshots. Reject malformed shapes
  // and flag unresolved relationships without requiring a build or a review.
  state.design=normalizeDesignSnapshot(state.design);
  const issues=modelRelationships(state.model,state.records??{},state.design,state.catalog);
  return {draft,state,revision,incomplete:issues.length>0};
}

export async function roomEditContext(store,input,options) {
  const {branch,roomId,workingCopyId,draftVersion}=input;
  const {writer,sourceAuthoring,geometryAssets,names}=options;
  const working=workingCopyId!==undefined || draftVersion!==undefined ? await draftInputs(input,options) : null;
  const headRevisionId=store.listBranches().find(row=>row.name===branch)?.headRevisionId;
  if (!headRevisionId) throw projectError(404,'not_found','Branch was not found.');
  const revisionId=input.revisionId??working?.draft.baseRevisionId??headRevisionId;
  const revision=working?.revision??store.getRevision(revisionId,{includeState:true,kinds:working?sourceKinds:[...sourceKinds,...inputKinds]});
  const source=Boolean(working || hasProjectSource(revision.state));
  const repositoryId=geometryAssets?.sourceRepository?.id;
  let editPath='unavailable';
  if (!revision.completeness || revision.completeness==='complete') {
    if (source) {
      if (sourceAuthoring && (!revision.state.source || !repositoryId || revision.state.source.repositoryId===repositoryId))
        editPath='working_copy';
    } else if (revision.state.model && names.has('apply_project_edits')) editPath='typed';
  }
  const stale=revisionId!==headRevisionId;
  const canEdit=Boolean(writer) && !stale && editPath!=='unavailable' && (store.allowsBranchWrite?.(branch,writer)??true);
  const {model,design,catalog,records}=working?.state??revision.state;
  if (!Array.isArray(model?.rooms) || !Array.isArray(design?.instances))
    throw projectError(409,'editable_model_required','Room editing context needs a typed model and furniture inventory.');
  const room=model.rooms.find(row=>row?.id===roomId);
  if (!room) throw projectError(404,'room_not_found','No room with that ID in these inputs.');
  const walls=(model.walls??[]).filter(w=>w.roomIds.includes(roomId));
  const wallIds=new Set(walls.map(w=>w.id));
  const openings=(model.openings??[]).filter(o=>wallIds.has(o.wallId));
  const meshes=(model.meshes??[]).filter(m=>m.roomId===roomId);
  const furniture=design.instances.filter(i=>i?.roomId===roomId);
  const placed=new Set(furniture.map(i=>i.id));
  const assets=new Map((catalog?.assets??[]).map(asset=>[asset.id,asset]));
  const constraints=(model.constraints??[]).filter(c=>c.instanceIds.some(id=>placed.has(id)));
  const ids=new Set([...walls,...openings,...meshes,...furniture,...constraints].map(row=>row.id));
  for (const surface of [room,...walls]) if (surface.finishId) ids.add(surface.finishId);
  const roomIds=[roomId];
  // Decisions can change independently of the saved head or draft version.
  const related=store.relatedDecisions({roomIds,wideRoomIds:roomIds,objectIds:[...ids]});
  ids.add(roomId);
  const recorded=(records?.decisions??[]).filter(d=>d.status!=='superseded' && (d.roomId===roomId ||
    d.roomIds?.includes(roomId) || [d.objectId,d.featureId,...(d.objectIds??[]),...(d.affectedObjectIds??[])].some(id=>ids.has(id))));
  const selection=working?.draft.selection;
  const selected=selection && selection.draftVersion===draftVersion && placed.has(selection.instanceId) &&
    (!selection.roomId || selection.roomId===roomId) ? {instanceId:selection.instanceId} : null;
  const omitted={};
  const context={
    schemaVersion:1,projectId:store.projectId,branch,roomId,revisionId,stale,...(stale && {headRevisionId}),canEdit,editPath,
    ...(working && {workingCopyId,draftVersion,validation:{draftVersion,status:working.draft.validation?.status??'unknown'}}),
    ...(working?.incomplete && {incomplete:true}),
    scope:source?'source_inputs':'native',units:'millimeters',coordinates:{furniture:'room-local',polygonAndWalls:'level-local'},
    room:{id:roomId,name:room.name,levelId:room.levelId,originMm:room.originMm??[0,0],yawDeg:room.yawDeg??0,polygonMm:room.polygonMm??null},
    selection:selected,
    furniture:bounded(furniture.map(i=>furnitureFacts(i,assets.get(i.assetRevision),source)),'furniture',omitted,16000),
    walls:bounded(walls.map(w=>pick(w,['id','startMm','endMm','heightMm','thicknessMm'])),'walls',omitted),
    openings:bounded(openings.map(o=>pick(o,['id','wallId','kind','offsetMm','widthMm','sillMm','heightMm'])),'openings',omitted),
    constraints:bounded(constraints.map(c=>pick(c,['id','type','instanceIds','minimumMm','priority','source'])),'constraints',omitted),
    relatedDecisions:bounded(related.map(decisionFacts),'relatedDecisions',omitted),
    ...(recorded.length && {recordedDecisions:bounded(recorded.map(d=>pick(d,['id','questionId','status','choice','objectId','objectIds','affectedObjectIds','featureId'])),'recordedDecisions',omitted)}),
    unchecked:['camera_direction','door_swings','walking_paths',...(source?['generated_geometry','source_objects']:[]),
      ...(meshes.length?['meshes']:[]),...(room.polygonMm?[]:['room_bounds'])],
  };
  if (Object.keys(omitted).length) Object.assign(context,{truncated:true,omitted});
  return context;
}
