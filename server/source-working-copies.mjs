// SQLite owns draft visibility and accepted design heads. Write immutable Git
// objects and render outputs first; recheck each precondition inside the final
// synchronous transaction after the asynchronous preparation has completed.
import {elapsedMs,logPerformance} from './performance-log.mjs';
import { checkDesignFields } from '../shared/design.mjs';
import { canonical, equal, hasProjectSource, normalizeProjectState, recordsOnly, projectError } from '../shared/project.mjs';
import { withoutProjectExtensions } from '../shared/project-extensions.mjs';
import { diffProjectStates, mergeProjectStates } from '../shared/project-merge.mjs';
import { applyModelOperations, modelRelationships, validateProjectRecords } from '../shared/project-model.mjs';
import { reviewDesignChanges, validateRevisionAnnotation } from '../shared/revision-annotation.mjs';
import { searchSourceFiles } from './source-search.mjs';
import { editorIdentity, projectError as publicError } from './project-api.mjs';
import { isAncestor } from './project-store.mjs';
import { readSourceText, sourceOid, sourcePath } from './source-paths.mjs';
import { sourceReadBatchSize } from './source-tools.mjs';
import { createPreviewReuse, previewVerifier } from './source-preview-reuse.mjs';

const error = (status,code,message,details={}) => { throw projectError(status,code,message,details); };
const inputKinds=['model','design','catalog','records'];
const notFound = () => error(404,'working_copy_not_found','The working copy or version is unavailable.');
export function guardSourcePublication(authoring,state,parent,context) {
  if (authoring) return authoring.guard(state,parent,context);
  if ((hasProjectSource(state) || hasProjectSource(parent)) && !equal(state,parent??null)) {
    error(409,'source_build_required','This installation needs the project source build service to publish this change.');
  }
}
function enforcePhysicalCoverage(state) {
  if (!state.model || state.model.placementValidationVersion===1) return state;
  // Use the same key order before and after the store persists a first
  // build. A subsequent clean check compares serialized scene bytes.
  const model={...state.model,placementValidationVersion:1};
  return {...state,model:Object.fromEntries(Object.keys(model).sort().map(key=>[key,model[key]]))};
}
function builtState(state,ready) {
  if (ready.draftRoomId!==undefined || ready.draftPreview || ready.diagnostics?.length) error(409,'placement_validation_failed','A strict build is required for publication.',{diagnostics:ready.diagnostics??[]});
  const {outputId,viewerUrl,roomFingerprints,sharedFingerprint,spatial,runtimeDigest,sceneFingerprint}=ready;
  if(typeof outputId!=='string' || !outputId || typeof viewerUrl!=='string' || !viewerUrl) throw new Error('A verified source build must return its output ID and viewer URL.');
  return {...state,source:{...state.source,build:{outputId,viewerUrl,...(roomFingerprints?{roomFingerprints}:{}),...(sharedFingerprint?{sharedFingerprint}:{}),...(spatial?{spatial}:{}),...(runtimeDigest?{runtimeDigest}:{}),...(sceneFingerprint?{sceneFingerprint}:{})}}};
}

// Builders receive the catalog and could use collision metadata to change
// visible meshes. Compare published geometry fingerprints, since scene.json
// itself necessarily changes when it includes a replacement envelope.
function verifyEnvelopeRender(before,after,diff) {
  const prior=before.source?.build, current=after.source.build;
  const changed=['roomFingerprints','sharedFingerprint'].some(key=>
    prior?.[key]!=null && !equal(prior[key],current[key]??null));
  if (!changed) return;
  // Review supplies missing legacy defaults. Neither those defaults nor
  // accompanying records establish an intentional change to a rendered mesh.
  const edits=(diff??diffProjectStates(before,after)).filter(({path})=>{
    if (/^\/(records|extensions|source\/build)(?:\/|$)/.test(path)) return false;
    if (path==='/model/placementValidationVersion' && before.model?.placementValidationVersion===undefined) return false;
    if (path==='/source/entrypoints' && !before.source.entrypoints?.length) return false;
    return true;
  });
  if (edits.length && edits.every(({path})=>/^\/catalog\/assets\/@[^/]+\/placementEnvelope(?:\/|$)/.test(path))) {
    error(409,'catalog_render_changed','A collision-only edit must preserve rendered geometry. Check whether a source builder uses placementEnvelope to draw the scene.');
  }
}

// Adapters may read multiple paths in a single repository session, omitting
// bytes over the limit. Limit simultaneous reads on older single-file adapters.
async function readSourceBatch(repository,commit,paths,limit) {
  if (typeof repository.readFiles==='function') return repository.readFiles(commit,paths,limit);
  const files=[];
  for(let i=0;i<paths.length;i+=4) {
    const batch=await Promise.allSettled(paths.slice(i,i+4).map(async path=>{
      const bytes=await repository.read(commit,path);
      return {byteLength:bytes.byteLength,bytes:bytes.byteLength<=limit?bytes:undefined};
    }));
    for(const result of batch) {
      if(result.status==='rejected') throw result.reason;
      files.push(result.value);
    }
  }
  return files;
}

export function createSourceWorkingCopies({store, sql, transaction, repository, build:compileSource, renderStill, prewarm, waitUntil, runtimeDigest, retainedSceneFingerprint, retainedSceneWithRecords, verifyRetainedPreview, previewInputScope,
  shareUnrenderedPreviews=false,roomDrafts=false,draftDetail,requireEditChanges=false,logSourcePerformance=false,makeId=()=>crypto.randomUUID()}) {
  const projectId=store.projectId;
  if (!repository?.id || !sourceOid(repository.initialCommit) || typeof compileSource !== 'function') throw new TypeError('A project-scoped Git repository and verified build provider are required.');
  const build=input=>compileSource({...input,state:withoutProjectExtensions(input.state)});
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
  function newDraft(owner,branch,base,value,baseState) {
    const id=makeId();
    sql.exec('INSERT INTO source_drafts VALUES(?,?,?,?,?,0)',projectId,id,owner,branch,base);
    putVersion(id,0,value);
    return describe({id,branch,base,version:0},value,baseState);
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
  const sourceRevision=id=>store.getRevision(id,{kinds:['source','importProvenance']});
  const describe=(row,v,baseState=sourceRevision(row.base).state)=>({workingCopyId:row.id,branch:row.branch,baseRevisionId:row.base,draftVersion:row.version,sourceCommit:v.commit,changedPaths:v.changedPaths,
    entrypoints:entrypoints({...baseState,...v.inputs}),selection:v.selection??null});
  function workingInputs(row,v) {
    const state=baseInputs(row,v);
    return {...state,source:{repositoryId:repository.id,commit:v.commit,entrypoints:entrypoints(state)}};
  }
  const workingState=(row,v)=>enforcePhysicalCoverage(workingInputs(row,v));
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
    let hint=false;
    const committed=transaction(()=>{
      const replay=saved(operationId,payload);
      if (replay) return replay;
      const result=apply(()=>{hint=true;});
      sql.exec('INSERT INTO source_receipts VALUES(?,?,?,?)',projectId,operationId,payload,canonical(result));
      return result;
    });
    // A failed transaction or replay must not schedule speculative work.
    if(hint) warmCompute();
    return committed;
  }
  // A startup hint carries no project data or Git credentials. Ordinary work
  // always takes the normal readiness path, even if the hint fails or expires.
  let warming, lastHint=-Infinity;
  function warmCompute() {
    if(!prewarm || !waitUntil || warming || Date.now()-lastHint<60_000) return;
    lastHint=Date.now();
    warming=Promise.resolve().then(()=>prewarm()).catch(()=>{}).finally(()=>{warming=null;});
    try {waitUntil(warming);} catch {} // A closed request cannot prevent an edit.
  }
  async function open(input,ctx) {
    return mutate('open',input,ctx,async owner=>{
      const base=sourceRevision(input.fromRevisionId);
      if(base.completeness!=='complete') error(409,'incomplete_revision','An incomplete imported revision must be reconstructed before editing.');
      // Only the host can register a migration binding for this immutable base.
      const binding=hasProjectSource(base.state)?null:await repository.bindingForRevision?.(base.id);
      const inputs=binding?{importProvenance:{...base.state.importProvenance,sourceBindings:binding}}:{};
      const commit=sourceOf({...base.state,...inputs});
      return warmAfterCommit=>{
        const head=selectHead(input.branch);
        if (!head || !isAncestor(store,input.fromRevisionId,head)) error(409,'divergent_base','Choose a revision on the selected branch ancestry.');
        warmAfterCommit();
        return newDraft(owner,input.branch,base.id,{commit,baseCommit:commit,inputs,changedPaths:[]},base.state);
      };
    });
  }
  async function edit(input,ctx) {
    return mutate('edit',input,ctx,async owner=>{
      const row=draft(input.workingCopyId,owner);
      expect(row,input.expectedDraftVersion);
      const previous=version(row,row.version);
      // Hosted Git uses the same compiler. Overlap startup with repository
      // lookup and token issuance after checking ownership and version.
      warmCompute();
      const changesFrom=previous.baseCommit??sourceOf(sourceRevision(row.base).state);
      const combined=typeof repository.editWithChanges==='function';
      const result=combined
        ? await repository.editWithChanges(previous.commit,input.edits,changesFrom)
        : {commit:await repository.edit(previous.commit,input.edits)};
      const commit=result?.commit;
      if (!sourceOid(commit)) throw new Error('Source writer returned an invalid commit.');
      // Older Git workers return only a commit. A host that guarantees a
      // combined response can reject incomplete results without a second job.
      let changedPaths=result.changedPaths;
      if (changedPaths==null && (!combined || !requireEditChanges)) changedPaths=await repository.changes(changesFrom,commit);
      if (!Array.isArray(changedPaths) || !changedPaths.every(path=>typeof path==='string')) throw new Error('Source writer returned an invalid changed path list.');
      // Only these two measurements may cross the repository boundary into
      // the edit receipt. Keep them out of the versioned working copy.
      const {fetchedPackBytes,reusedGitRepository}=result.profile??{};
      const profile=Number.isSafeInteger(fetchedPackBytes) && fetchedPackBytes>=0 && typeof reusedGitRepository==='boolean'
        ? {fetchedPackBytes,reusedGitRepository} : null;
      return ()=>{
        expect(draft(row.id,owner),row.version);
        const updated=advance(row,{...previous,commit,changedPaths});
        return profile ? {...updated,profile} : updated;
      };
    });
  }
  // Internal preload. Pin one owned, immutable version and read only the base
  // components it inherits. Unlike get(), inspection never starts compute.
  function roomEditSnapshot({workingCopyId,draftVersion},ctx) {
    const row=draft(workingCopyId,ownerOf(ctx));
    expect(row,draftVersion);
    const v=version(row,row.version);
    const inherited=inputKinds.filter(key=>!Object.hasOwn(v.inputs??{},key));
    const revision=store.getRevision(row.base,{kinds:['source','importProvenance',...inherited]});
    const metadata=describe(row,v,revision.state);
    const validation=validationStatus(row.id,row.version);
    if (validation) metadata.validation=validation;
    const merged={...revision.state,...v.inputs};
    const state=Object.fromEntries(inputKinds.map(key=>[key,merged[key]??null]));
    return {draft:metadata,state:enforcePhysicalCoverage(state),revision};
  }
  function readInput(input,ctx) {
    const row=draft(input.workingCopyId,ownerOf(ctx));
    const {inputs}=version(row,input.draftVersion);
    const component=input.component;
    if(!inputKinds.includes(component)) error(400,'invalid_working_inputs','Unknown design component.');
    const state=Object.hasOwn(inputs??{},component) ? inputs : store.getRevision(row.base,{kinds:[component]}).state;
    const value=enforcePhysicalCoverage(state)[component]??null;
    if(!input.group && !input.id) return {component,value,draftVersion:input.draftVersion};
    if(!value || !input.group || !Object.hasOwn(value,input.group) || !Array.isArray(value[input.group])) error(404,'input_group_missing','The working copy does not contain this collection.');
    const group=value[input.group],found=input.id ? group.find(record=>record.id===input.id) : group;
    if(found===undefined) error(404,'input_record_missing','The working copy does not contain this record.');
    return {component,group:input.group,value:found,draftVersion:input.draftVersion};
  }
  function replaceInputs(input,ctx) {
    return mutate('replace_inputs',input,ctx,owner=>warmAfterCommit=>{
      const row=draft(input.workingCopyId,owner);
      expect(row,input.expectedDraftVersion);
      const components=input.components;
      const keys=Object.keys(components??{});
      if(!keys.length || keys.some(k=>!inputKinds.includes(k) ||
          !components[k] || typeof components[k]!=='object' || Array.isArray(components[k]))) {
        error(400,'invalid_working_inputs','Supply one or more model, design, catalog or records components.');
      }
      if (components.design) checkDesignFields(components.design);
      const previous=version(row,row.version);
      if(keys.some(key=>key!=='records')) warmAfterCommit();
      return advance(row,{...previous,inputs:{...previous.inputs,...components}});
    });
  }
  function updateModel(input,ctx) {
    return mutate('edit_model',input,ctx,owner=>warmAfterCommit=>{
      const row=draft(input.workingCopyId,owner);
      expect(row,input.expectedDraftVersion);
      const v=version(row,row.version),before=workingState(row,v);
      // A draft from an earlier installation can predate replaceInputs checks.
      checkDesignFields(before.design);
      const after=applyModelOperations(before,input.edits,[]);
      const inputs={...v.inputs};
      for(const key of inputKinds) if(!equal(before[key]??null,after[key]??null)) {
        inputs[key]=after[key];
        if(key!=='records') warmAfterCommit();
      }
      return advance(row,{...v,inputs,...(input.selection?{selection:input.selection}:{})});
    });
  }
  function get(input,ctx) {
    const row=draft(input.workingCopyId,ownerOf(ctx));
    const validation=validationStatus(row.id,row.version);
    const result=describe(row,version(row,row.version));
    // Resume drafts on the current runtime without waking compute for
    // validation polling. Old runtime reports do not cover this version.
    if(!validation) warmCompute();
    return validation ? {...result,validation} : result;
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
  async function readBatch(input,ctx) {
    const row=draft(input.workingCopyId,ownerOf(ctx)),v=version(row,input.draftVersion);
    if (!Array.isArray(input.paths) || !input.paths.length || input.paths.length>sourceReadBatchSize ||
        new Set(input.paths).size!==input.paths.length) {
      error(400,'invalid_source_batch','Supply up to 16 distinct source file paths.');
    }
    const paths=input.paths.map(path=>sourcePath(path));
    const encoder=new TextEncoder(),limit=16*1024;
    const contents=await readSourceBatch(repository,v.commit,paths,limit);
    const files=contents.map(({byteLength,bytes},i)=>{
      const metadata={path:paths[i],byteLength};
      if (bytes && byteLength<=limit) {
        const text=readSourceText(bytes);
        if(text===null) return {...metadata,binary:true};
        const file={...metadata,text};
        // Escapes and path metadata count against the same per-file budget.
        if(encoder.encode(JSON.stringify(file)).length<=limit) return file;
      }
      return {...metadata,readIndividually:true};
    });
    return {sourceCommit:v.commit,files};
  }
  async function search(input,ctx) {
    const row=draft(input.workingCopyId,ownerOf(ctx)),v=version(row,input.draftVersion);
    return searchSourceFiles(repository,v.commit,input);
  }
  const building=new Map();
  const reuseDraft=shareUnrenderedPreviews && createPreviewReuse({
    sql,projectId,repositoryId:repository.id,runtimeDigest,verifyRetainedPreview,previewInputScope,makeId
  });
  // Local builds have no deployment digest. Only reuse a published output
  // without one if this very builder has already validated it.
  const localOutputs=new Set();
  const buildRuntime=runtimeDigest ? {runtimeDigest} : {session:crypto.randomUUID()};
  async function publishedPreview(row,state,verify) {
    const base=store.getRevision(row.base).state;
    const saved=base.source?.build;
    if(!saved?.outputId || !saved.viewerUrl || !saved.sceneFingerprint || (!verify && !retainedSceneFingerprint) ||
       saved.runtimeDigest!==runtimeDigest || (!runtimeDigest && !localOutputs.has(saved.outputId))) return;
    // A reconcile can create version zero with new inputs or a different tree.
    if(!equal(base,{...state,source:{...state.source,build:saved}})) return;
    try {
      if(verify) {
        if(await verify(saved)!==true) return;
      } else if(await retainedSceneFingerprint(saved.outputId)!==saved.sceneFingerprint) return;
    } catch {return;} // A missing or unreadable manifest requires a fresh build.
    return {...saved,status:'ready',draftPreview:true,profile:{reusedBuildFrom:'revision'}};
  }
  // The artifact belongs to an accepted revision, even across a compiler
  // upgrade. Reuse its exact provenance, never issue a new build attestation.
  // Recheck availability on commit and keep it out of the strict build cache.
  const independentVersions=new Set();
  async function recordArtifact(base,state,verify,versionKey) {
    const saved=base.source?.build;
    if (!saved?.outputId || !saved.sceneFingerprint || !saved.viewerUrl || !verify) return;
    // Older revisions omit entrypoints. Compare the effective list but
    // publish the exact original source component, including its defaults.
    if (!recordsOnly({...state,source:{...state.source,build:saved}},
        {...base,source:{...base.source,entrypoints:entrypoints(base)}})) return;
    validateProjectRecords(state.model,state.records);
    const binding=state.importProvenance?.sourceBindings;
    const capturedOnly=binding?.version===1 && Array.isArray(binding.parts) &&
      binding.baselineCommit===state.source.commit && !binding.pendingPlacements?.length;
    try {
      // Draft versions pin both inputs and the base revision. Cache only
      // the dependency decision, never the presence of the retained files.
      if (!capturedOnly && !independentVersions.has(versionKey)) {
        if (await repository.recordsIndependent?.(withoutProjectExtensions(state),base.records)!==true) return;
        if (versionKey) {
          independentVersions.add(versionKey);
          if (independentVersions.size>128) independentVersions.delete(independentVersions.values().next().value);
        }
      }
      if (await verify(saved)===true) return saved;
    } catch { /* Uncertain dependencies or missing files require a strict build. */ }
  }
  const inherited=Symbol('accepted record-only artifact');
  const buildViewKey=(draftPreview,view,cleanBuild=false,draftRoomId)=>canonical({draftPreview,view,
    ...buildRuntime,...(draftRoomId?{draftRoomId,...(draftDetail?{draftDetail}:{})}:{}),...(cleanBuild?{cleanRequest:makeId()}:{})});
  const strictView=buildViewKey(false,{});
  // A clean build can finish before the corresponding interactive preview.
  // Keep its output for comparison and backup, never for reuse.
  const cleanEvidence=canonical({...buildRuntime,cleanValidated:true});
  function cachedBuild(row,draftVersion,view) {
    const prior=first('SELECT result FROM source_builds WHERE project=? AND draft=? AND version=? AND view=?',row.id,draftVersion,view);
    return prior && JSON.parse(prior.result);
  }
  function hasBuildEvidence(row,version) {
    return first('SELECT 1 FROM source_builds WHERE project=? AND draft=? AND version=? AND view IN (?,?) LIMIT 1',
      row.id,version,strictView,cleanEvidence);
  }
  const rejectMismatch=()=>error(409,'source_rebuild_mismatch','The builds differ for this exact draft.');
  function markMismatch(row,draftVersion,sourceCommit) {
    const mismatch={sourceCommit,...buildRuntime,rebuildMismatch:true};
    sql.exec('INSERT OR REPLACE INTO source_reports VALUES(?,?,?,?,?)',
      projectId,row.id,draftVersion,makeId(),canonical(mismatch));
    rejectMismatch();
  }
  function retainValidatedScene(row,draftVersion,raw,share) {
    if(!runtimeDigest) {
      localOutputs.add(raw.outputId);
      if(localOutputs.size>128) localOutputs.delete(localOutputs.values().next().value);
    }
    if(!share) return;
    // Keep the unscoped scene only. Review still computes the diff, checks
    // the model and issues its own report for this version.
    const {still,...scene}=raw;
    sql.exec('INSERT OR IGNORE INTO source_builds VALUES(?,?,?,?,?)',projectId,row.id,draftVersion,
      strictView,canonical({...scene,profile:{reusedBuildFrom:'preview'}}));
  }
  function scopedPreview(result,{roomId,orbitDeg}) {
    if(!result.viewerUrl || !roomId) return result;
    const separator=result.viewerUrl.includes('?')?'&':'?';
    const params=new URLSearchParams({scope:'room/'+roomId});
    if(orbitDeg) params.set('orbitDeg',orbitDeg);
    return {...result,viewerUrl:result.viewerUrl+separator+params};
  }
  // A renderer can add pixels and timing information, never a validation
  // receipt. A null response asks for the older combined build path.
  async function renderPreview(scene,{roomId,orbitDeg},cacheOwner,reused,metrics) {
    const started=performance.now();
    metrics.still='render';
    try {
      warmCompute();
      const image=await renderStill({outputId:scene.outputId,roomId,orbitDeg,cacheOwner});
      if(image===null) return null;
      const {data,mimeType,width,height}=image;
      if(mimeType!=='image/jpeg' || typeof data!=='string' || !data ||
         !Number.isSafeInteger(width) || width<=0 || !Number.isSafeInteger(height) || height<=0)
        throw Error('Invalid preview image.');
      const profile=reused ? {reusedBuildFrom:'preview'} : {...scene.profile};
      if(image.profile) profile.render=image.profile;
      return scopedPreview({...scene,previewId:makeId(),still:{data,mimeType,width,height},
        ...(Object.keys(profile).length?{profile}:{})},{roomId,orbitDeg});
    } catch {
      return {status:'failed',previewId:makeId(),draftVersion:scene.draftVersion,
        diagnostics:[{message:'Could not render the preview image.'}]};
    } finally {metrics.renderMs=elapsedMs(started);}
  }
  // Background checks share the strict compile and report with review. Keep
  // only running jobs and a bounded set of failure notices in memory. A lost
  // job after restart is retried on the next preview or explicit review.
  const validating=new Map(),failures=new Map();
  // Only callers joining the same fresh build see the same result object.
  // Keep its private continuation out of SQL, logs and preview responses.
  const continuations=new WeakMap();
  let validationTail=Promise.resolve();
  const validationKey=(id,n)=>JSON.stringify([id,n]);
  function validationStatus(id,n) {
    const key=validationKey(id,n);
    const row=first(`SELECT json_extract(document,'$.rebuildMismatch') AS mismatch,
      json_array_length(document,'$.diagnostics') AS issues FROM source_reports
      WHERE project=? AND draft=? AND version=?
      AND json_extract(document,'$.runtimeDigest') IS ?
      AND json_extract(document,'$.session') IS ?`,id,n,runtimeDigest??null,buildRuntime.session??null);
    if(row?.mismatch) return {status:'failed',code:'source_rebuild_mismatch'};
    if(row?.issues) return {status:'failed',code:'placement_validation_failed'};
    if(row) return {status:'passed'};
    return validating.has(key) ? {status:'pending'} : failures.get(key);
  }
  function validateLater({workingCopyId,draftVersion},{actor},continuationId) {
    const prior=validationStatus(workingCopyId,draftVersion);
    if(prior) return prior;
    const key=validationKey(workingCopyId,draftVersion);
    // Run one speculative build at a time per project. An explicit review
    // can still start immediately or join a running strict compile.
    const task=validationTail.then(()=>new Promise(resolve=>setTimeout(resolve,0)))
      .then(async()=>{
        // An explicit review may have completed while this version waited.
        if(validationStatus(workingCopyId,draftVersion)?.status==='pending')
          await reviewed({workingCopyId,draftVersion},{actor},true);
      })
      .catch(err=>{
        const {code,message,details}=publicError(err).error;
        const issue=details?.diagnostics?.[0];
        failures.set(key,{status:'failed',code,message:String(issue?.message??issue??message).slice(0,1500)});
        if(failures.size>128) failures.delete(failures.keys().next().value);
      }).finally(()=>validating.delete(key));
    validationTail=task;
    validating.set(key,{task,continuationId});
    try {waitUntil?.(task);} catch {} // Review can always resume an interrupted check.
    return {status:'pending'};
  }
  async function preview(input,ctx,draftPreview=true,background=false) {
    const fast=draftPreview && input.view?.backgroundValidation===true;
    if(input.view?.reuseHouseScene!==undefined &&
       (typeof input.view.reuseHouseScene!=='boolean' || (input.view.reuseHouseScene &&
        (!draftPreview || !input.view.roomId || input.view.includeStill!==true || input.view.cleanBuild)))) {
      error(400,'invalid_view','House scene reuse requires a room still without a clean build.');
    }
    if(fast && input.view.cleanBuild) error(400,'invalid_view','Choose background validation or a clean build.');
    const started=performance.now();
    // Measure this request's path. Stored profiles describe the original
    // build and may be replayed by both cached and concurrent requests.
    const metrics={mode:draftPreview?(fast?'deferred':'preview'):(background?'background':'review'),
      cleanBuild:input.view?.cleanBuild===true,roomDraft:false,includeStill:input.view?.includeStill===true,
      scene:'none',still:'none',outcome:'error'};
    try {
      const result=await buildPreview(input,ctx,draftPreview,fast,metrics);
      // A verified cross-draft hit skips the compile or render callback.
      if(result.status==='ready') {
        if(metrics.scene==='none') metrics.scene='draft';
        if(metrics.includeStill && metrics.still==='none') metrics.still='draft';
      }
      const reply=fast && result.status==='ready' ? {...result,draftPreview:true,
        validation:validateLater(input,ctx,continuations.get(result))} : result;
      if(['ready','failed','pending'].includes(result.status)) metrics.outcome=result.status;
      return reply;
    } finally {
      if(logSourcePerformance) logPerformance('source_preview',started,metrics);
    }
  }
  async function buildPreview(input,ctx,draftPreview,deferValidation,metrics) {
    const cacheOwner=ownerOf(ctx),row=draft(input.workingCopyId,cacheOwner),v=version(row,input.draftVersion);
    const {cleanBuild=false,backgroundValidation,reuseHouseScene,...requestedView}=input.view??{};
    const buildView=shareUnrenderedPreviews && !requestedView.includeStill ? {} : requestedView;
    const {roomId,orbitDeg}=requestedView;
    if(orbitDeg!==undefined && (!roomId || !Number.isFinite(orbitDeg) || Math.abs(orbitDeg)>360)) {
      error(400,'invalid_view','Use orbitDeg from -360 to 360 with a roomId.');
    }
    let state;
    if(roomId) {
      state=workingState(row,v);
      if(!state.model?.rooms?.some(room=>room.id===roomId)) error(400,'invalid_view','Select a room in this working copy.');
    }
    // A room draft has a different inventory. Only camera changes can share
    // it, and only within that room. Clean checks always use the full scene.
    const draftRoomId=roomDrafts && draftPreview && !cleanBuild ? roomId : undefined;
    metrics.roomDraft=!!draftRoomId;
    const previewKey=(options,room=draftRoomId)=>buildViewKey(draftPreview,deferValidation?{...options,backgroundValidation:true}:options,cleanBuild,room);
    const view=previewKey(buildView);
    const keyFor=value=>canonical([row.id,input.draftVersion,value]);
    const reply=result=>buildView.roomId ? result : scopedPreview(result,requestedView);
    if(view===strictView && shareUnrenderedPreviews) {
      // Concurrent review may join a preview, but only an explicit strict
      // receipt below can save it a build.
      const pending=building.get(keyFor(buildViewKey(true,{})));
      if(pending) {
        const started=performance.now();
        try {await pending;} finally {metrics.previewWaitMs=elapsedMs(started);}
      }
    }
    // Both the scene and each requested image are private to this draft,
    // version, runtime and inventory. Only completed results persist in SQL.
    async function cachedOrRun(viewKey,run) {
      const prior=cachedBuild(row,input.draftVersion,viewKey);
      const key=keyFor(viewKey);
      if(prior || building.has(key)) {
        metrics.scene=prior?'cache':'join';
        if(viewKey===view && metrics.includeStill) metrics.still=metrics.scene;
        return prior || building.get(key);
      }
      const task=run();
      building.set(key,task);
      try{return await task;} finally{building.delete(key);}
    }
    const verify=previewVerifier(verifyRetainedPreview);
    if (!cleanBuild && !draftRoomId && Object.hasOwn(v.inputs,'records') &&
        !hasBuildEvidence(row,input.draftVersion)) {
      // Compare before upgrading the validation version. A records edit
      // must not stamp a legacy model as having passed newer geometry checks.
      const inputs=workingInputs(row,v),base=store.getRevision(row.base).state;
      const saved=await recordArtifact(base,inputs,verify,keyFor(row.base));
      // A concurrent clean build takes precedence even if it finished
      // while checking the retained inventory.
      if (saved && !hasBuildEvidence(row,input.draftVersion)) {
        metrics.scene='revision';
        const scene={...saved,status:'ready',draftVersion:input.draftVersion,previewId:makeId(),
          profile:{reusedBuildFrom:'revision'},...(draftPreview?{draftPreview:true}:{[inherited]:{...inputs,source:base.source}})};
        if (!requestedView.includeStill) return scopedPreview(scene,requestedView);
        if (renderStill) {
          const rendered=await renderPreview(scene,requestedView,cacheOwner,false,metrics);
          if (rendered) return rendered;
        }
      }
    }
    async function compile(viewKey,options) {
      state??=workingState(row,v);
      const share=draftPreview && shareUnrenderedPreviews && !cleanBuild && !draftRoomId;
      const published=share && !options.includeStill && input.draftVersion===0 ? await publishedPreview(row,state,verify) : null;
      metrics.scene=published?'revision':'build';
      if(options.includeStill) metrics.still='combined';
      if(!published) warmCompute();
      // Only pair a fresh house preview with a future strict compile. A
      // validated scene can already supply that compile before review runs.
      const pairReview=deferValidation && !roomId && !published && !building.has(keyFor(strictView)) &&
        !validationStatus(row.id,input.draftVersion) && !first(
          'SELECT 1 FROM source_builds WHERE project=? AND draft=? AND version=? AND view=?',
          row.id,input.draftVersion,strictView);
      // An immediate review may start the strict build before the background
      // job. Consume once, so retries and clean rebuilds run independently.
      const pending=viewKey===strictView ? validating.get(validationKey(row.id,input.draftVersion)) : undefined;
      const continuationId=pairReview ? crypto.randomUUID() : pending?.continuationId;
      if(pending) pending.continuationId=undefined;
      const {strictValidated,continuationId:ignored,skipHandoff:ignoredSkip,...raw}=published ?? await build({
        projectId,repositoryId:repository.id,sourceCommit:v.commit,state,draftPreview,workingCopyId:row.id,
        ...(deferValidation?{deferValidation:true}:{}),
        ...(deferValidation && !pairReview?{skipHandoff:true}:{}),
        ...(continuationId?{continuationId}:{}),
        ...(separateStill && !options.includeStill?{prepareStill:true}:{}),
        draftVersion:input.draftVersion,view:draftRoomId?{...options,roomId:draftRoomId}:options,cacheOwner,cleanBuild});
      if(!['ready','failed','pending'].includes(raw?.status)) throw new Error('The source builder returned an invalid build result.');
      if(raw.status==='ready' && (raw.draftRoomId!==draftRoomId || (draftRoomId && (raw.draftPreview!==true || strictValidated)))) {
        error(502,'source_build_scope_mismatch','The builder returned a different preview scope than requested.');
      }
      if(raw.status==='ready' && (!raw.outputId||typeof raw.viewerUrl!=='string')) throw new Error('The builder did not return retained render output.');
      const result=scopedPreview({...raw,...(draftPreview && strictValidated?{draftPreview:true}:{}),
        previewId:raw.previewId??makeId(),draftVersion:input.draftVersion},options);
      if(raw.status==='ready' && (draftPreview || (!raw.draftPreview && !raw.diagnostics?.length))) {
        // Only the compiler can attest to passing every strict check. A
        // diagnostic-free response from an older provider is insufficient.
        const attested=!deferValidation && strictValidated===true && !raw.draftPreview && !raw.diagnostics?.length && raw.runtimeDigest===runtimeDigest;
        const compare=shareUnrenderedPreviews && (!draftPreview || attested);
        if(compare && first(`SELECT 1 FROM source_builds WHERE project=? AND draft=? AND version=?
            AND view IN (?,?) AND json_extract(result,'$.outputId') IS NOT ? LIMIT 1`,
            row.id,input.draftVersion,strictView,cleanEvidence,raw.outputId)) {
          markMismatch(row,input.draftVersion,v.commit);
        }
        if(attested) retainValidatedScene(row,input.draftVersion,raw,share);
        const evidenceOnly=compare && cleanBuild;
        sql.exec('INSERT OR IGNORE INTO source_builds VALUES(?,?,?,?,?)',projectId,row.id,input.draftVersion,
          evidenceOnly?cleanEvidence:viewKey,canonical(evidenceOnly?{status:'ready',outputId:raw.outputId}:result));
        if(deferValidation && continuationId) continuations.set(result,continuationId);
      }
      return result;
    }
    // Older providers and clean builds retain the combined build path. Only
    // camera settings may differ between requests for the same scene.
    const previewOnly=draftPreview && !cleanBuild && shareUnrenderedPreviews &&
      Object.keys(requestedView).every(key=>['includeStill','roomId','orbitDeg'].includes(key));
    const separateStill=previewOnly && typeof renderStill==='function' && requestedView.includeStill===true;
    const reuse=previewOnly && reuseDraft && (!requestedView.includeStill||separateStill)
      ? reuseDraft({owner:cacheOwner,draft:row.id,version:input.draftVersion,commit:v.commit,draftRoomId,verify,
          state:()=>withoutProjectExtensions(state??=workingState(row,v))})
      : (_,run)=>run();
    if(!separateStill) return reply(await cachedOrRun(view,()=>reuse(view,()=>compile(view,buildView))));
    async function renderAndSave(scene,key,reused) {
      const result=await renderPreview(scene,requestedView,cacheOwner,reused,metrics);
      if(result?.status==='ready') {
        sql.exec('INSERT OR IGNORE INTO source_builds VALUES(?,?,?,?,?)',projectId,row.id,input.draftVersion,key,canonical(result));
        if(!roomId && continuations.has(scene)) continuations.set(result,continuations.get(scene));
      }
      return result;
    }
    // A full-detail camera keeps the house output, warnings and navigation.
    // Never index its JPEG as a partial (possibly reduced-detail) room draft.
    if(reuseHouseScene && draftRoomId && verify) {
      const house=cachedBuild(row,input.draftVersion,previewKey({},null));
      if(house?.status==='ready' && house.draftPreview===true && !house.strictValidated &&
         house.draftRoomId===undefined && !house.still && house.runtimeDigest===runtimeDigest &&
         house.draftVersion===input.draftVersion && house.sceneFingerprint &&
         validationStatus(row.id,input.draftVersion)?.code!=='source_rebuild_mismatch' &&
         await verify(house).catch(()=>false)===true) {
        const camera=canonical({houseScene:house.outputId,view});
        metrics.scene='cache';
        metrics.roomDraft=false;
        const rendered=await cachedOrRun(camera,()=>renderAndSave(house,camera,true));
        // A concurrent clean check can invalidate the house while we await
        // verification or capture. Keep that image out of the response.
        if(rendered!==null && validationStatus(row.id,input.draftVersion)?.code!=='source_rebuild_mismatch') {
          if(metrics.still==='none') metrics.still=metrics.scene;
          return rendered;
        }
        metrics.roomDraft=true;
        metrics.scene=metrics.still='none';
      }
    }
    return cachedOrRun(view,async()=>{
      const sceneView=previewKey({});
      let compiled=false;
      const scene=await cachedOrRun(sceneView,()=>{
        compiled=true;
        return reuse(sceneView,()=>compile(sceneView,{}));
      });
      if(scene.status!=='ready') return scene;

      return reuse(view,async()=>await renderAndSave(scene,view,!compiled) ?? compile(view,buildView),scene);
    });
  }
  async function reviewed(input,ctx,background=false) {
    const row=draft(input.workingCopyId,ownerOf(ctx)),v=version(row,input.draftVersion);
    const reportForVersion=()=>first('SELECT id,document FROM source_reports WHERE project=? AND draft=? AND version=?',row.id,input.draftVersion);
    const priorForBuild=()=>{
      const retained=reportForVersion(), report=retained&&JSON.parse(retained.document);
      // A local restart may change the viewer bytes even for an identical
      // scene. Compare reports and mismatches in the same scope as builds.
      if(report?.sourceCommit===v.commit && report.runtimeDigest===buildRuntime.runtimeDigest &&
         report.session===buildRuntime.session) return report;
    };
    if(priorForBuild()?.rebuildMismatch) rejectMismatch();
    const ready=await preview({workingCopyId:row.id,draftVersion:input.draftVersion,...(input.cleanBuild?{view:{cleanBuild:true}}:{})},ctx,false,background);
    if(ready.status!=='ready') error(409,'source_build_incomplete','A successful build is required for review.',{
      status:ready.status,diagnostics:ready.diagnostics??[],...(ready.profile?{profile:ready.profile}:{})
    });
    let prior=priorForBuild();
    if(prior?.rebuildMismatch) rejectMismatch();
    // A fresh build serializes the latest records into scene.json. Compare
    // the geometry against the inherited scene with exactly those records.
    if (prior?.reusedGeometry && prior.outputId!==ready.outputId) {
      let expected;
      try {expected=await retainedSceneWithRecords?.(prior,workingState(row,v).records);}
      catch { /* A damaged historical scene cannot attest to a match. */ }
      if (!expected || expected!==ready.sceneFingerprint) markMismatch(row,input.draftVersion,v.commit);
      prior=priorForBuild();
      if (prior?.rebuildMismatch) rejectMismatch();
    }
    if (ready[inherited] && hasBuildEvidence(row,input.draftVersion)) {
      error(409,'stale_review','A build finished during review. Review the working copy again.');
    }
    const cached=cachedBuild(row,input.draftVersion,strictView);
    if((prior?.outputId && !prior.reusedGeometry && prior.outputId!==ready.outputId) || (cached && cached.outputId!==ready.outputId)) {
      markMismatch(row,input.draftVersion,v.commit);
    }
    const state=ready[inherited] ?? builtState(workingState(row,v),ready);
    const base=store.getRevision(row.base).state, diff=diffProjectStates(base,state);
    verifyEnvelopeRender(base,state,diff);
    const report=reviewDesignChanges(base,state,diff);
    if (ready[inherited]) report.reusedGeometry=true;
    report.diagnostics=state.model && !ready[inherited] ? modelRelationships(state.model,state.records,state.design,state.catalog) : [];
    if (ready.renderWarnings?.length) report.renderWarnings=ready.renderWarnings;
    report.sourceCommit=v.commit;
    report.outputId=ready.outputId;
    if(ready.sceneFingerprint) report.sceneFingerprint=ready.sceneFingerprint;
    const reportId=makeId();
    sql.exec(`INSERT INTO source_reports VALUES(?,?,?,?,?)
      ON CONFLICT(project,draft,version) DO UPDATE SET id=excluded.id,document=excluded.document
      WHERE ? OR json_extract(source_reports.document,'$.runtimeDigest') IS NOT json_extract(excluded.document,'$.runtimeDigest')
        OR json_extract(source_reports.document,'$.session') IS NOT json_extract(excluded.document,'$.session')
        OR json_extract(source_reports.document,'$.reusedGeometry') IS NOT json_extract(excluded.document,'$.reusedGeometry')
        OR json_extract(source_reports.document,'$.sourceCommit') IS NOT json_extract(excluded.document,'$.sourceCommit')
        OR json_extract(source_reports.document,'$.outputId') IS NOT json_extract(excluded.document,'$.outputId')`,
      projectId,row.id,input.draftVersion,reportId,canonical({...report,...buildRuntime}),input.cleanBuild?1:0);
    const retained=reportForVersion();
    const {session,...savedReport}=JSON.parse(retained.document);
    return {state,report:savedReport,reportId:retained.id,profile:ready.profile};
  }
  async function review(input,ctx) {
    const {report,reportId,state,profile}=await reviewed(input,ctx);
    failures.delete(validationKey(input.workingCopyId,input.draftVersion));
    return {...report,reportId,draftVersion:input.draftVersion,viewerUrl:state.source.build.viewerUrl,...(profile?{profile}:{})};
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
    if(context.kind==='project.merged' && (!runtimeDigest || state.source?.build?.runtimeDigest===runtimeDigest || recordsOnly(state,parent)) &&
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
    if (runtimeDigest && ready.runtimeDigest!==runtimeDigest) {
      error(409,'source_runtime_mismatch','Saving references requires the configured source runtime.');
    }
    const candidate = normalizeProjectState(builtState(inputs,ready));
    const diagnostics = candidate.model ? modelRelationships(candidate.model,candidate.records,candidate.design,candidate.catalog) : [];
    if (diagnostics.length) error(409,'placement_validation_failed','Resolve model issues before saving references.',{diagnostics});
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
      const inputs={...target,source:{repositoryId:repository.id,commit:historical,entrypoints:entrypoints(target)}};
      if (recordsOnly(target,parent) && await recordArtifact(parent,inputs,previewVerifier(verifyRetainedPreview))) {
        return ()=>withApproval(target,()=>store.revert(input));
      }
      const state=enforcePhysicalCoverage(inputs);
      const ready=await build({projectId,repositoryId:repository.id,sourceCommit:historical,state,workingCopyId:'restore-'+input.operationId,draftVersion:0,view:{},draftPreview:false});
      if(ready?.status!=='ready') error(409,'source_build_incomplete','The restored design needs a verified build.',{diagnostics:ready?.diagnostics??[]});
      const candidate=builtState(state,ready);
      if (target.source && target.source.build?.outputId!==ready.outputId) {
        // Viewer code may have upgraded since this revision. Compare the
        // frozen serialized scene, which pins every material and mesh digest.
        let oldScene=target.source.build?.sceneFingerprint ?? await retainedSceneFingerprint?.(target.source.build?.outputId);
        // Only an immutable revision that inherited its parent's exact build
        // can have newer records than the scene. Keep every other field pinned.
        const [parentId]=desired.parentRevisionIds;
        if (oldScene && oldScene!==ready.sceneFingerprint && retainedSceneWithRecords && parentId &&
            recordsOnly(desired.components,store.getRevision(parentId,{includeState:false}).components)) {
          try {oldScene=await retainedSceneWithRecords(target.source.build,target.records);}
          catch {oldScene=null;}
        }
        if(!oldScene || oldScene!==ready.sceneFingerprint) error(409,'source_rebuild_mismatch','The rebuilt scene differs from the historical revision.');
      }
      const diagnostics=candidate.model ? modelRelationships(candidate.model,candidate.records,candidate.design,candidate.catalog) : [];
      if(diagnostics.length) error(409,'placement_validation_failed','The restored design failed placement validation.',{diagnostics});
      return ()=>withApproval(candidate,()=>store.revert(input,candidate));
    });
  }
  function commit(input,ctx,{beforePublish,afterPublish}={}) {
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
        const retained=first('SELECT id,document FROM source_reports WHERE project=? AND draft=? AND version=?',row.id,row.version);
        if (!retained || retained.id!==reportId || JSON.parse(retained.document).rebuildMismatch ||
            (report.reusedGeometry && hasBuildEvidence(row,row.version))) {
          error(409,'stale_review','Review this exact working-copy version again before publishing.');
        }
        beforePublish?.();
        return withApproval(state,()=>{
          const receipt=store.commit({actor:ctx.actor,branch:row.branch,expectedHeadRevisionId:row.base,operationId:input.operationId,state,
            message:annotation.intent,...annotation,reportId});
          afterPublish?.(receipt);
          return {...receipt,sourceCommit:state.source.commit,previewUrl:state.source.build.viewerUrl};
        });
      };
    });
  }
  // Merge repository history separately from structured project inputs.
  const side=({source,...inputs})=>inputs;
  function reconcile(input,ctx) {
    return mutate('reconcile',input,ctx,async owner=>{
      const row=draft(input.workingCopyId,owner),v=version(row,input.draftVersion);
      currentHead(row.branch,input.ontoRevisionId);
      const base=store.getRevision(row.base).state,newBase=store.getRevision(input.ontoRevisionId).state;
      if (!isAncestor(store,row.base,input.ontoRevisionId)) error(409,'divergent_base','Reconcile only with a descendant of the draft base.');
      const merged=await repository.merge(v.baseCommit??sourceOf(base),sourceOf(newBase),v.commit);
      if(merged.conflicts?.length) error(409,'source_merge_conflict','Resolve the overlapping source edits.',{conflicts:merged.conflicts});
      const {candidate,conflicts}=mergeProjectStates(side(base),side(newBase),side(workingInputs(row,v)));
      if(conflicts.length) error(409,'draft_merge_conflict','Dependent design records have changed.',{conflicts});
      const inputs=Object.fromEntries(Object.entries(candidate).filter(([key,value])=>!equal(value,newBase[key]??null)));
      const changedPaths=await repository.changes(sourceOf(newBase),merged.commit);
      return ()=>{
        currentHead(row.branch,input.ontoRevisionId);
        return newDraft(owner,row.branch,input.ontoRevisionId,{commit:merged.commit,baseCommit:sourceOf(newBase),inputs,changedPaths},newBase);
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
    const receipt=await mutate(method,input,ctx,async ()=>{
      const base=store.getRevision(prior?.baseRevisionId??store.commonBase(targetId,sourceId)).state;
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
        const inputs={...merged.candidate,source:{repositoryId:repository.id,commit:gitMerge.commit,entrypoints:entrypoints({...merged.candidate,source:selectedSource})}};
        const saved=await recordArtifact(target,inputs,previewVerifier(verifyRetainedPreview));
        const state=saved ? inputs : enforcePhysicalCoverage(inputs);
        const ready=saved ? {...saved,status:'ready'} : await build({projectId,repositoryId:repository.id,sourceCommit:gitMerge.commit,state,view:{},draftPreview:false,workingCopyId:'merge-'+input.operationId,draftVersion:0});
        if(ready?.status!=='ready') error(409,'source_build_incomplete','The merged design needs a successful verified build.',{status:ready?.status??'failed',diagnostics:ready?.diagnostics??[]});
        merged.candidate=saved ? {...state,source:target.source} : builtState(state,ready);
        verifyEnvelopeRender(target,merged.candidate);
        preview={status:'ready',viewerUrl:ready.viewerUrl,outputId:ready.outputId,revisionIds:[targetId,sourceId]};
      } else merged.candidate.source=target.source??source.source;
      return ()=>withApproval(merged.candidate,()=>{
        const plan=store[method](input,{merged,preview});
        if(plan.validation.valid) sql.exec('INSERT OR IGNORE INTO source_merge_builds VALUES(?,?,?)',projectId,plan.id,canonical(plan.candidate));
        // Keep the build receipt stable. Review context may change independently.
        const {relatedDecisions,...pinned}=plan;
        return pinned;
      });
    });
    return {...receipt,relatedDecisions:store.relatedDecisions(receipt)};
  }
  function canView(outputId,ctx) {
    if(first("SELECT 1 FROM project_components WHERE project=? AND kind='source' AND json_extract(content,'$.build.outputId')=? LIMIT 1",outputId)) return true;
    const owner=editorIdentity(ctx.actor);
    if(!owner) return false;
    if(first("SELECT 1 FROM source_builds b JOIN source_drafts d ON b.project=d.project AND b.draft=d.id WHERE b.project=? AND d.owner=? AND json_extract(b.result,'$.outputId')=? LIMIT 1",owner,outputId)) return true;
    return Boolean(first("SELECT 1 FROM source_merge_builds b JOIN project_merge_plans p ON b.project=p.project AND b.plan=p.id WHERE b.project=? AND json_extract(b.candidate,'$.source.build.outputId')=? AND json_extract(p.document,'$.actor')=? LIMIT 1",outputId,typeof ctx.actor==='string'?ctx.actor:canonical(ctx.actor)));
  }
  return {projectId,guard,open,get,list,read,readBatch,drainValidations:()=>Promise.all(Array.from(validating.values(),job=>job.task)),...(typeof repository.readLimited==='function'?{search}:{}),edit,readInput,roomEditSnapshot,replaceInputs,updateModel,preview,review,reconcile,commit,restore,prepareMerge,preparePinSave,canView};
}
