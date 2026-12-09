// SQLite owns draft visibility and accepted design heads. Write immutable Git
// objects and render outputs first; recheck each precondition inside the final
// synchronous transaction after the asynchronous preparation has completed.
import { canonical, equal, hasProjectSource, normalizeProjectState, projectError } from '../shared/project.mjs';
import { mergeProjectStates } from '../shared/project-merge.mjs';
import { applyModelOperations, modelRelationships } from '../shared/project-model.mjs';
import { reviewDesignChanges, validateRevisionAnnotation } from '../shared/revision-annotation.mjs';
import { editorIdentity } from './project-api.mjs';
import { readSourceText, sourceOid, sourcePath } from './source-paths.mjs';

const error = (status,code,message,details={}) => { throw projectError(status,code,message,details); };
const notFound = () => error(404,'working_copy_not_found','The working copy or version is unavailable.');
export function guardSourcePublication(authoring,state,parent,context) {
  if (authoring) return authoring.guard(state,parent,context);
  if ((hasProjectSource(state) || hasProjectSource(parent)) && !equal(state,parent??null)) {
    error(409,'source_build_required','This installation needs the project source build service to publish this change.');
  }
}
function enforcePhysicalCoverage(state) {
  return state.model ? {...state,model:{...state.model,placementValidationVersion:1}} : state;
}
function builtState(state,ready) {
  if (ready.draftPreview || ready.diagnostics?.length) error(409,'placement_validation_failed','A strict build is required for publication.',{diagnostics:ready.diagnostics??[]});
  const {outputId,viewerUrl,roomFingerprints,sharedFingerprint,spatial,runtimeDigest,sceneFingerprint}=ready;
  if(typeof outputId!=='string' || !outputId || typeof viewerUrl!=='string' || !viewerUrl) throw new Error('A verified source build must return its output ID and viewer URL.');
  return {...state,source:{...state.source,build:{outputId,viewerUrl,...(roomFingerprints?{roomFingerprints}:{}),...(sharedFingerprint?{sharedFingerprint}:{}),...(spatial?{spatial}:{}),...(runtimeDigest?{runtimeDigest}:{}),...(sceneFingerprint?{sceneFingerprint}:{})}}};
}

export function createSourceWorkingCopies({store, sql, transaction, repository, build, runtimeDigest, retainedSceneFingerprint, makeId=()=>crypto.randomUUID()}) {
  const projectId=store.projectId;
  if (!repository?.id || !sourceOid(repository.initialCommit) || typeof build !== 'function') throw new TypeError('A project-scoped Git repository and verified build provider are required.');
  sql.exec('CREATE TABLE IF NOT EXISTS source_drafts (project TEXT, id TEXT, owner TEXT, branch TEXT, base TEXT, version INTEGER, PRIMARY KEY(project,id))');
  sql.exec('CREATE TABLE IF NOT EXISTS source_versions (project TEXT, draft TEXT, version INTEGER, document TEXT NOT NULL, PRIMARY KEY(project,draft,version))');
  sql.exec('CREATE TABLE IF NOT EXISTS source_receipts (project TEXT, operation TEXT, request TEXT, result TEXT, PRIMARY KEY(project,operation))');
  sql.exec('CREATE TABLE IF NOT EXISTS source_builds (project TEXT, draft TEXT, version INTEGER, view TEXT, result TEXT, PRIMARY KEY(project,draft,version,view))');
  sql.exec('CREATE TABLE IF NOT EXISTS source_reports (project TEXT, draft TEXT, version INTEGER, id TEXT, document TEXT NOT NULL, PRIMARY KEY(project,draft,version))');
  sql.exec('CREATE TABLE IF NOT EXISTS source_merge_builds (project TEXT,plan TEXT,candidate TEXT NOT NULL,PRIMARY KEY(project,plan))');
  const first=(query,...args)=>Array.from(sql.exec(query,projectId,...args))[0];
  const selectHead=branch=>store.listBranches().find(row=>row.name===branch)?.headRevisionId;
  function currentHead(branch,expected) {
    const actual=selectHead(branch);
    if (!actual || actual!==expected) error(409,'branch_conflict','Reconcile with the current branch head.',{branch,expectedHeadRevisionId:expected,currentHeadRevisionId:actual??null});
  }
  function ownerOf(context) {
    const owner=editorIdentity(context.actor);
    if (!owner) error(403,'actor_required','Sign in as the owner of this working copy.');
    return owner;
  }
  function draft(id,owner) {
    const row=first('SELECT id,branch,base,version FROM source_drafts WHERE project=? AND id=? AND owner=?',id,owner);
    return row ?? notFound();
  }
  function version(row,n) {
    const entry=first('SELECT document FROM source_versions WHERE project=? AND draft=? AND version=?',row.id,n);
    return entry ? JSON.parse(entry.document) : notFound();
  }
  function expect(row,n) {
    if (row.version!==n) error(409,'draft_conflict','The working copy has advanced.',{currentDraftVersion:row.version,expectedDraftVersion:n});
  }
  function putVersion(id,n,value) {
    sql.exec('INSERT INTO source_versions VALUES(?,?,?,?)',projectId,id,n,canonical(value));
  }
  function newDraft(owner,branch,base,value) {
    const id=makeId();
    sql.exec('INSERT INTO source_drafts VALUES(?,?,?,?,?,0)',projectId,id,owner,branch,base);
    putVersion(id,0,value);
    return describe({id,branch,base,version:0},value);
  }
  function advance(row,value) {
    const n=row.version+1;
    putVersion(row.id,n,value);
    sql.exec('UPDATE source_drafts SET version=? WHERE project=? AND id=? AND version=?',n,projectId,row.id,row.version);
    return describe({...row,version:n},value);
  }
  sql.exec('CREATE TABLE IF NOT EXISTS source_seeds (project TEXT,repository TEXT,commit_id TEXT NOT NULL,PRIMARY KEY(project,repository))');
  sql.exec('INSERT OR IGNORE INTO source_seeds VALUES(?,?,?)',projectId,repository.id,repository.initialCommit);
  const seed=first('SELECT commit_id FROM source_seeds WHERE project=? AND repository=?',repository.id).commit_id;
  const sourceOf = state => {
    if (state.source && state.source.repositoryId!==repository.id) error(409,'source_repository_mismatch','The revision belongs to a different source repository.');
    const commit=state.source?.commit??state.importProvenance?.sourceBindings?.baselineCommit??seed;
    if (!sourceOid(commit)) error(409,'invalid_source_commit','The revision has no usable source commit.');
    return commit;
  };
  function entrypoints(state) {
    if(state.source?.entrypoints?.length) return state.source.entrypoints;
    const parts=state.importProvenance?.sourceBindings?.parts;
    return parts?.length ? [...new Set(parts.map(part=>part.path))] : repository.entrypoints??[];
  }
  const baseInputs=(row,v)=>({...store.getRevision(row.base).state,...v.inputs});
  const describe=(row,v)=>({workingCopyId:row.id,branch:row.branch,baseRevisionId:row.base,draftVersion:row.version,sourceCommit:v.commit,changedPaths:v.changedPaths,
    entrypoints:entrypoints(baseInputs(row,v)),selection:v.selection??null});
  function workingState(row,v) {
    const state=baseInputs(row,v);
    return enforcePhysicalCoverage({...state,source:{repositoryId:repository.id,commit:v.commit,entrypoints:entrypoints(state)}});
  }
  function saved(operationId,payload) {
    const prior=first('SELECT request,result FROM source_receipts WHERE project=? AND operation=?',operationId);
    if (!prior) return;
    if (prior.request!==payload) error(409,'operation_reused','The operation ID identifies different arguments or another editor.');
    return JSON.parse(prior.result);
  }
  async function mutate(tool,input,context,prepare) {
    const owner=ownerOf(context), {operationId}=input;
    if (typeof operationId!=='string' || !operationId.trim() || operationId.length>1024) error(400,'invalid_operation','A retry operation ID is required.');
    const payload=canonical({tool,input,owner});
    const existing=saved(operationId,payload);
    if (existing) return existing;
    const apply=await prepare(owner);
    return transaction(()=>{
      const replay=saved(operationId,payload);
      if (replay) return replay;
      const result=apply();
      sql.exec('INSERT INTO source_receipts VALUES(?,?,?,?)',projectId,operationId,payload,canonical(result));
      return result;
    });
  }
  function onAncestry(base,head) {
    const queue=[head],seen=new Set();
    while(queue.length) {
      const id=queue.pop();
      if(id===base) return true;
      if(seen.has(id)) continue;
      seen.add(id);
      queue.push(...store.getRevision(id,{includeState:false}).parentRevisionIds);
    }
    return false;
  }
  function open(input,ctx) {
    return mutate('open',input,ctx,async owner=>{
      const base=store.getRevision(input.fromRevisionId);
      if(base.completeness!=='complete') error(409,'incomplete_revision','An incomplete imported revision must be reconstructed before editing.');
      // Only the host can register a migration binding for this immutable base.
      const binding=hasProjectSource(base.state)?null:await repository.bindingForRevision?.(base.id);
      const inputs=binding?{importProvenance:{...base.state.importProvenance,sourceBindings:binding}}:{};
      const commit=sourceOf({...base.state,...inputs});
      return ()=>{
        const head=selectHead(input.branch);
        if (!head || !onAncestry(input.fromRevisionId,head)) error(409,'divergent_base','Choose a revision on the selected branch ancestry.');
        return newDraft(owner,input.branch,base.id,{commit,baseCommit:commit,inputs,changedPaths:[]});
      };
    });
  }
  async function edit(input,ctx) {
    return mutate('edit',input,ctx,async owner=>{
      const row=draft(input.workingCopyId,owner);
      expect(row,input.expectedDraftVersion);
      const previous=version(row,row.version), commit=await repository.edit(previous.commit,input.edits);
      if (!sourceOid(commit)) throw new Error('Source writer returned an invalid commit.');
      const changedPaths=await repository.changes(previous.baseCommit??sourceOf(store.getRevision(row.base).state),commit);
      return ()=>{
        expect(draft(row.id,owner),row.version);
        return advance(row,{...previous,commit,changedPaths});
      };
    });
  }
  function readInput(input,ctx) {
    const row=draft(input.workingCopyId,ownerOf(ctx));
    const state=workingState(row,version(row,input.draftVersion));
    const component=input.component;
    if(!['model','design','catalog','records'].includes(component)) error(400,'invalid_working_inputs','Unknown design component.');
    const value=state[component]??null;
    if(!input.group && !input.id) return {component,value,draftVersion:input.draftVersion};
    if(!value || !input.group || !Object.hasOwn(value,input.group) || !Array.isArray(value[input.group])) error(404,'input_group_missing','The working copy does not contain this collection.');
    const group=value[input.group],found=input.id ? group.find(record=>record.id===input.id) : group;
    if(found===undefined) error(404,'input_record_missing','The working copy does not contain this record.');
    return {component,group:input.group,value:found,draftVersion:input.draftVersion};
  }
  function replaceInputs(input,ctx) {
    return mutate('replace_inputs',input,ctx,owner=>()=>{
      const row=draft(input.workingCopyId,owner);
      expect(row,input.expectedDraftVersion);
      const components=input.components;
      const keys=Object.keys(components??{});
      if(!keys.length || keys.some(k=>!['model','design','catalog','records'].includes(k) ||
          !components[k] || typeof components[k]!=='object' || Array.isArray(components[k]))) {
        error(400,'invalid_working_inputs','Supply one or more model, design, catalog or records components.');
      }
      const previous=version(row,row.version);
      return advance(row,{...previous,inputs:{...previous.inputs,...components}});
    });
  }
  function updateModel(input,ctx) {
    return mutate('edit_model',input,ctx,owner=>()=>{
      const row=draft(input.workingCopyId,owner);
      expect(row,input.expectedDraftVersion);
      const v=version(row,row.version),before=workingState(row,v),after=applyModelOperations(before,input.edits,[]);
      const inputs={...v.inputs};
      for(const key of ['model','design','records']) if(!equal(before[key]??null,after[key]??null)) inputs[key]=after[key];
      return advance(row,{...v,inputs,...(input.selection?{selection:input.selection}:{})});
    });
  }
  function get(input,ctx) {
    const row=draft(input.workingCopyId,ownerOf(ctx));
    return describe(row,version(row,row.version));
  }
  async function list(input,ctx) {
    const row=draft(input.workingCopyId,ownerOf(ctx)), v=version(row,input.draftVersion);
    const directory=sourcePath(input.directory??'',true);
    const items=await repository.list(v.commit,directory);
    let cursor=[row.id,input.draftVersion,directory,0];
    try {if(input.cursor!==undefined) cursor=JSON.parse(input.cursor);} catch {error(400,'invalid_cursor','Invalid file listing cursor.');}
    if (!Array.isArray(cursor)||cursor.length!==4||cursor[0]!==row.id||cursor[1]!==input.draftVersion||cursor[2]!==directory||!Number.isSafeInteger(cursor[3])||cursor[3]<0||cursor[3]>items.length) error(400,'invalid_cursor','A cursor must match this directory and draft version.');
    const offset=cursor[3];
    return {entries:items.slice(offset,offset+100),nextCursor:offset+100<items.length?JSON.stringify([row.id,input.draftVersion,directory,offset+100]):null};
  }
  async function read(input,ctx) {
    const row=draft(input.workingCopyId,ownerOf(ctx)),v=version(row,input.draftVersion),path=sourcePath(input.path);
    const bytes=await repository.read(v.commit,path),value=readSourceText(bytes);
    const start=input.startLine??1,limit=input.maxLines??200;
    if(value===null) return {path,binary:true,byteLength:bytes.length};
    const lines=value.split('\n'), slice=lines.slice(start-1,start-1+limit);
    return {path,sourceCommit:v.commit,startLine:start,text:slice.join('\n'),totalLines:lines.length};
  }
  const building=new Map();
  async function preview(input,ctx,draftPreview=true) {
    const row=draft(input.workingCopyId,ownerOf(ctx)),v=version(row,input.draftVersion);
    // The default camera on a private preview can show invalid geometry.
    // Review must never reuse that response as its strict build receipt.
    const view=canonical({draftPreview,view:input.view??{},...(runtimeDigest?{runtimeDigest}:{})}),key=canonical([row.id,input.draftVersion,view]);
    const prior=first('SELECT result FROM source_builds WHERE project=? AND draft=? AND version=? AND view=?',row.id,input.draftVersion,view);
    if(prior) return JSON.parse(prior.result);
    if(building.has(key)) return building.get(key);
    const task=(async()=>{
      const state=workingState(row,v);
      const raw=await build({projectId,repositoryId:repository.id,sourceCommit:v.commit,state,draftPreview,workingCopyId:row.id,draftVersion:input.draftVersion,view:input.view??{}});
      if(!['ready','failed','pending'].includes(raw?.status)) throw new Error('The source builder returned an invalid build result.');
      if(raw.status==='ready' && (!raw.outputId||typeof raw.viewerUrl!=='string')) throw new Error('The builder did not return retained render output.');
      if (input.view?.roomId && !state.model?.rooms?.some(room=>room.id===input.view.roomId)) error(400,'invalid_view','Select a room in this working copy.');
      const scoped=raw.viewerUrl && input.view?.roomId ? {viewerUrl:raw.viewerUrl+(raw.viewerUrl.includes('?')?'&':'?')+new URLSearchParams({scope:'room/'+input.view.roomId})} : {};
      const result={...raw,...scoped,previewId:raw.previewId??makeId(),draftVersion:input.draftVersion};
      if(raw.status==='ready' && (draftPreview || (!raw.draftPreview && !raw.diagnostics?.length))) {
        sql.exec('INSERT OR IGNORE INTO source_builds VALUES(?,?,?,?,?)',projectId,row.id,input.draftVersion,view,canonical(result));
      }
      return result;
    })();
    building.set(key,task);
    try{return await task;} finally{building.delete(key);}
  }
  async function reviewed(input,ctx) {
    const row=draft(input.workingCopyId,ownerOf(ctx)),v=version(row,input.draftVersion);
    const ready=await preview({workingCopyId:row.id,draftVersion:input.draftVersion},ctx,false);
    if(ready.status!=='ready') error(409,'source_build_incomplete','A successful build is required for review.',{status:ready.status,diagnostics:ready.diagnostics??[]});
    const state=builtState(workingState(row,v),ready);
    const report=reviewDesignChanges(store.getRevision(row.base).state,state);
    report.diagnostics=state.model ? modelRelationships(state.model,state.records,state.design,state.catalog) : [];
    const reportId=makeId();
    if(runtimeDigest) report.runtimeDigest=runtimeDigest;
    sql.exec(`INSERT INTO source_reports VALUES(?,?,?,?,?)
      ON CONFLICT(project,draft,version) DO UPDATE SET id=excluded.id,document=excluded.document
      WHERE json_extract(source_reports.document,'$.runtimeDigest') IS NOT json_extract(excluded.document,'$.runtimeDigest')`,
      projectId,row.id,input.draftVersion,reportId,canonical(report));
    const retained=first('SELECT id,document FROM source_reports WHERE project=? AND draft=? AND version=?',row.id,input.draftVersion);
    return {state,report:JSON.parse(retained.document),reportId:retained.id};
  }
  async function review(input,ctx) {
    const {report,reportId,state}=await reviewed(input,ctx);
    return {...report,reportId,draftVersion:input.draftVersion,viewerUrl:state.source.build.viewerUrl};
  }
  let approved=null;
  function withApproval(state, publish) {
    const previous = approved;
    approved = canonical(state);
    try { return publish(); }
    finally { approved = previous; }
  }
  function guard(state,parent,context) {
    if (!hasProjectSource(state) && !hasProjectSource(parent)) return;
    if (approved===canonical(state)) return;
    if(context.kind==='project.merged' && (!runtimeDigest || state.source?.build?.runtimeDigest===runtimeDigest) &&
      first('SELECT 1 FROM source_merge_builds WHERE project=? AND plan=? AND candidate=?',context.mergePlanId,canonical(state))) return;
    if (parent && equal(state,parent)) return;
    error(409,'source_build_required','Publish source and model changes from a verified working copy.');
  }
  async function preparePinSave(state, parent, operationId) {
    const sourceCommit = sourceOf(state);
    const inputs = normalizeProjectState(enforcePhysicalCoverage({...state,source:{repositoryId:repository.id,
      commit:sourceCommit,entrypoints:entrypoints(state)}}));
    const ready = await build({projectId,repositoryId:repository.id,sourceCommit,state:structuredClone(inputs),
      workingCopyId:'save-pins-'+operationId,draftVersion:0,view:{},draftPreview:false});
    if (ready?.status !== 'ready') {
      error(409,'source_build_incomplete','Saving these references requires a successful verified build.',
        {status:ready?.status??'failed',diagnostics:ready?.diagnostics??[]});
    }
    const candidate = normalizeProjectState(builtState(inputs,ready));
    const {roomIds,byRoom,shared,globalChanges,coverage} = reviewDesignChanges(parent.state,candidate);
    const intent = 'Save the selected references to the project board';
    const summaries = roomIds.map(roomId => ({roomId,text:byRoom[roomId].join('. ').slice(0,2048)}));
    if (shared) summaries.push({roomId:null,text:globalChanges.join('. ').slice(0,2048) || intent});
    const annotation = {intent,summaries};
    const sourceReview = {outputId:candidate.source.build.outputId,roomIds,shared,coverage};
    return publish => withApproval(candidate,()=>publish(candidate,annotation,{sourceReview}));
  }
  async function restore(input,ctx) {
    const parent=store.getRevision(input.expectedHeadRevisionId).state;
    const desired=store.getRevision(input.revisionId);
    if(!hasProjectSource(parent) && !hasProjectSource(desired.state)) return store.revert(input);
    return mutate('restore',input,ctx,async ()=>{
      currentHead(input.branch,input.expectedHeadRevisionId);
      if(desired.completeness!=='complete') error(409,'incomplete_revision','Restore a complete historical design.');
      const target=desired.state;
      // A pre-source revision can have a different repository tree from the
      // installation seed. Require a retained historical pin for this revision.
      const historical=target.source ? sourceOf(target) :
        (target.importProvenance?.sourceBindings?.baselineCommit ??
          (sourceOid(target.repository?.commit) && target.repository.commit===seed ? seed : await repository.historicalCommit?.(desired.id)));
      if(!sourceOid(historical)) error(409,'source_history_unbound','Bind this historical design to its retained source commit before restoring it.');
      const state=enforcePhysicalCoverage({...target,source:{repositoryId:repository.id,commit:historical,entrypoints:entrypoints(target)}});
      const ready=await build({projectId,repositoryId:repository.id,sourceCommit:historical,state,workingCopyId:'restore-'+input.operationId,draftVersion:0,view:{},draftPreview:false});
      if(ready?.status!=='ready') error(409,'source_build_incomplete','The restored design needs a verified build.',{diagnostics:ready?.diagnostics??[]});
      const candidate=builtState(state,ready);
      if (target.source && target.source.build?.outputId!==ready.outputId) {
        // Viewer code may have upgraded since this revision. Compare the
        // frozen serialized scene, which pins every material and mesh digest.
        const oldScene=target.source.build?.sceneFingerprint ?? await retainedSceneFingerprint?.(target.source.build?.outputId);
        if(!oldScene || oldScene!==ready.sceneFingerprint) error(409,'source_rebuild_mismatch','The rebuilt scene differs from the historical revision.');
      }
      const diagnostics=candidate.model ? modelRelationships(candidate.model,candidate.records,candidate.design,candidate.catalog) : [];
      if(diagnostics.length) error(409,'placement_validation_failed','The restored design failed placement validation.',{diagnostics});
      return ()=>withApproval(candidate,()=>store.revert(input,candidate));
    });
  }
  function commit(input,ctx) {
    return mutate('commit',input,ctx,async owner=>{
      const row=draft(input.workingCopyId,owner);
      expect(row,input.expectedDraftVersion);
      if(row.base!==input.expectedHeadRevisionId) error(409,'draft_base_mismatch','Reconcile the working copy before accepting a different head.');
      currentHead(row.branch,row.base);
      const {report,reportId,state}=await reviewed({workingCopyId:row.id,draftVersion:row.version},ctx);
      if(input.reportId!==reportId) error(409,'stale_review','The review belongs to another working-copy version.',{reportId});
      if(report.diagnostics.length) error(409,'placement_validation_failed','Resolve the reported placement and model issues before publishing.',{diagnostics:report.diagnostics});
      const annotation=validateRevisionAnnotation(input,report);
      return ()=>{
        expect(draft(row.id,owner),row.version);
        currentHead(row.branch,row.base);
        return withApproval(state,()=>{
          const receipt=store.commit({actor:ctx.actor,branch:row.branch,expectedHeadRevisionId:row.base,operationId:input.operationId,state,
            message:annotation.intent,...annotation,reportId});
          return {...receipt,sourceCommit:state.source.commit,previewUrl:state.source.build.viewerUrl};
        });
      };
    });
  }
  function reconcile(input,ctx) {
    return mutate('reconcile',input,ctx,async owner=>{
      const row=draft(input.workingCopyId,owner),v=version(row,input.draftVersion);
      currentHead(row.branch,input.ontoRevisionId);
      const base=store.getRevision(row.base).state,newBase=store.getRevision(input.ontoRevisionId).state;
      if (!onAncestry(row.base,input.ontoRevisionId)) error(409,'divergent_base','Reconcile only with a descendant of the draft base.');
      const merged=await repository.merge(v.baseCommit??sourceOf(base),sourceOf(newBase),v.commit);
      if(merged.conflicts?.length) error(409,'source_merge_conflict','Resolve the overlapping source edits.',{conflicts:merged.conflicts});
      const side=state=>Object.fromEntries(Object.entries(state).filter(([k])=>k!=='source'));
      const {candidate,conflicts}=mergeProjectStates(side(base),side(newBase),side(workingState(row,v)));
      if(conflicts.length) error(409,'draft_merge_conflict','Dependent design records have changed.',{conflicts});
      const inputs=Object.fromEntries(Object.entries(candidate).filter(([key,value])=>!equal(value,newBase[key]??null)));
      const changedPaths=await repository.changes(sourceOf(newBase),merged.commit);
      return ()=>{
        currentHead(row.branch,input.ontoRevisionId);
        return newDraft(owner,row.branch,input.ontoRevisionId,{commit:merged.commit,baseCommit:sourceOf(newBase),inputs,changedPaths});
      };
    });
  }
  async function prepareMerge(input,ctx,resolving=false) {
    const prior=resolving?store.getMergePlan(input.planId):null;
    const targetId=prior?.targetHeadRevisionId??input.expectedTargetHeadRevisionId;
    const sourceId=prior?.sourceHeadRevisionId??input.expectedSourceHeadRevisionId;
    const target=store.getRevision(targetId).state, source=store.getRevision(sourceId).state;
    const method=resolving?'resolveMerge':'prepareMerge';
    if(!hasProjectSource(target) && !hasProjectSource(source)) return store[method](input);
    return mutate(method,input,ctx,async ()=>{
      const base=store.getRevision(prior?.baseRevisionId??store.commonBase(targetId,sourceId)).state;
      const side=state=>Object.fromEntries(Object.entries(state).filter(([key])=>key!=='source'));
      const resolutions={...prior?.resolutions,...input.resolutions};
      const sourceChoice=resolutions['/source/commit'];
      delete resolutions['/source/commit'];
      const merged=mergeProjectStates(side(base),side(target),side(source),resolutions);
      let gitMerge;
      if(sourceChoice) {
        const sides={base,target,source};
        if(!Object.hasOwn(sides,sourceChoice.choice)) error(400,'invalid_resolution','Choose a retained source side.');
        gitMerge={commit:sourceOf(sides[sourceChoice.choice])};
      } else gitMerge=await repository.merge(sourceOf(base),sourceOf(target),sourceOf(source));
      if(gitMerge.conflicts?.length) merged.conflicts.push({id:'/source/commit',path:'/source/commit',kind:'source',entityId:null,
        paths:gitMerge.conflicts.map(c=>c.path),choices:['base','target','source'],base:sourceOf(base),target:sourceOf(target),source:sourceOf(source)});
      let preview={status:'not-generated',revisionIds:[targetId,sourceId]};
      if(!merged.conflicts.length) {
        const selectedSource=sourceChoice ? {base,target,source}[sourceChoice.choice].source : target.source??source.source;
        const state=enforcePhysicalCoverage({...merged.candidate,source:{repositoryId:repository.id,commit:gitMerge.commit,entrypoints:entrypoints({...merged.candidate,source:selectedSource})}});
        const ready=await build({projectId,repositoryId:repository.id,sourceCommit:gitMerge.commit,state,view:{},draftPreview:false,workingCopyId:'merge-'+input.operationId,draftVersion:0});
        if(ready?.status!=='ready') error(409,'source_build_incomplete','The merged design needs a successful verified build.',{status:ready?.status??'failed',diagnostics:ready?.diagnostics??[]});
        merged.candidate=builtState(state,ready);
        preview={status:'ready',viewerUrl:ready.viewerUrl,outputId:ready.outputId,revisionIds:[targetId,sourceId]};
      } else merged.candidate.source=target.source??source.source;
      return ()=>withApproval(merged.candidate,()=>{
        const plan=store[method](input,{merged,preview});
        if(plan.validation.valid) sql.exec('INSERT OR IGNORE INTO source_merge_builds VALUES(?,?,?)',projectId,plan.id,canonical(plan.candidate));
        return plan;
      });
    });
  }
  function canView(outputId,ctx) {
    if(first("SELECT 1 FROM project_components WHERE project=? AND kind='source' AND json_extract(content,'$.build.outputId')=? LIMIT 1",outputId)) return true;
    const owner=editorIdentity(ctx.actor);
    if(!owner) return false;
    if(first("SELECT 1 FROM source_builds b JOIN source_drafts d ON b.project=d.project AND b.draft=d.id WHERE b.project=? AND d.owner=? AND json_extract(b.result,'$.outputId')=? LIMIT 1",owner,outputId)) return true;
    return Boolean(first("SELECT 1 FROM source_merge_builds b JOIN project_merge_plans p ON b.project=p.project AND b.plan=p.id WHERE b.project=? AND json_extract(b.candidate,'$.source.build.outputId')=? AND json_extract(p.document,'$.actor')=? LIMIT 1",outputId,typeof ctx.actor==='string'?ctx.actor:canonical(ctx.actor)));
  }
  return {projectId,guard,open,get,list,read,edit,readInput,replaceInputs,updateModel,preview,review,reconcile,commit,restore,prepareMerge,preparePinSave,canView};
}
