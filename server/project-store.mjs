import {decisionScope} from './decision-scope.mjs';
import {proposalHistory} from './proposal-history.mjs';
import {checkProjectExtensions,extensionComponents} from '../shared/project-extensions.mjs';
import {createExtensionRegistry} from './project-extensions.mjs';
import { PROJECT_SCHEMA_VERSION, canonical, sameJson, copy, equal, evaluateProjectState, hasProjectSource, normalizeProjectState, projectError, required } from '../shared/project.mjs';
import { diffProjectStates, mergeProjectStates } from '../shared/project-merge.mjs';

import { modelEditTypes } from '../shared/project-model.mjs';
import { applyTypedBatch, editConflict, evaluateTypedBatch, furnitureEditTypes } from './project-edits.mjs';
import { planRoomEdit } from './room-edits.mjs';
import { projectChangeGroups } from '../shared/project-change-groups.mjs';
import { reviewDesignChanges, validateRevisionAnnotation } from '../shared/revision-annotation.mjs';
import { createProjectRenovation } from './project-renovation.mjs';
import { createProjectPermits } from './project-permits.mjs';
import { projectBranchSync } from './project-branch-sync.mjs';

// Legacy history imports predate schemaVersion. Never label an explicitly
// different format as v1 when importing it or opening an existing database.
function checkRevisionSchema({id, schemaVersion = PROJECT_SCHEMA_VERSION}) {
  if (schemaVersion !== PROJECT_SCHEMA_VERSION) {
    throw projectError(409,'unsupported_revision_schema','Migrate this revision before opening it.',{
      revisionId:id, receivedVersion:schemaVersion, supportedVersion:PROJECT_SCHEMA_VERSION, documentationTopic:'revisions',
    });
  }
}

function readRevisionDocument(row) {
  const revision=JSON.parse(row.document);
  checkRevisionSchema(revision);
  revision.schemaVersion=PROJECT_SCHEMA_VERSION;
  return revision;
}

// Import resolved component values into this store's own component namespace.
// Preserve the provenance written by publish(), including historical plan IDs.
const provenanceFields = ['source','sourceReview','mergePlanId','decisionId','resolutions','restoredRevisionId',
  'reconstruction','jobId','roomId','originEventId','sourceBranch','sourceRevisionId'];

// An edit's base is usually at or just behind the head, so load one revision at
// a time and stop when it is found. A revision counts as its own ancestor.
export function isAncestor({getRevision},id,headId) {
  const seen=new Set(),queue=[headId];
  while(queue.length) {
    const next=queue.pop();
    if(next===id) return true;
    if(seen.has(next)) continue;
    seen.add(next);
    queue.push(...getRevision(next,{includeState:false}).parentRevisionIds);
  }
  return false;
}

// Both node:sqlite and Durable Object SQLite supply synchronous transactions.
// The caller authenticates every request. Actors below are trusted server values,
// never identities taken directly from an HTTP/MCP payload.
export function createProjectStore({sql,transaction,projectId,validateState,mainOwner,canWriteMain,editTypes={},projectExtensions,onBranchAdvance,changeRetention=2048,makeId=()=>crypto.randomUUID(),now=()=>new Date().toISOString()}) {
  required(projectId,'project ID');
  if (mainOwner !== undefined) required(mainOwner,'main owner');
  // All head changes, including restores and reviewed source publications,
  // pass through this store with the server-authenticated actor.
  function allowsBranchWrite(branch, actor) {
    if (branch !== 'main' || mainOwner === undefined) return true;
    return canWriteMain ? canWriteMain(actor) === true : actor?.id === mainOwner;
  }
  function checkWriter(branch, actor) {
    if (!allowsBranchWrite(branch,actor))
      throw projectError(403,'protected_branch','Only a project owner can update protected main.');
  }
  const rows=(q,...args)=>Array.from(sql.exec(q,...args));
  const first=(q,...args)=>rows(q,...args)[0];
  sql.exec('CREATE TABLE IF NOT EXISTS project_components (project TEXT NOT NULL,id TEXT NOT NULL,kind TEXT NOT NULL,content TEXT NOT NULL,PRIMARY KEY(project,id),UNIQUE(project,kind,content))');
  sql.exec('CREATE TABLE IF NOT EXISTS project_revisions (ordinal INTEGER PRIMARY KEY,project TEXT NOT NULL,id TEXT NOT NULL,document TEXT NOT NULL,UNIQUE(project,id))');
  sql.exec('CREATE TABLE IF NOT EXISTS project_branches (project TEXT NOT NULL,name TEXT NOT NULL,head TEXT NOT NULL,PRIMARY KEY(project,name))');
  sql.exec('CREATE TABLE IF NOT EXISTS project_operations (project TEXT NOT NULL,id TEXT NOT NULL,request TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(project,id))');
  sql.exec('CREATE TABLE IF NOT EXISTS project_merge_plans (project TEXT NOT NULL,id TEXT NOT NULL,document TEXT NOT NULL,PRIMARY KEY(project,id))');
  sql.exec('CREATE TABLE IF NOT EXISTS project_events (ordinal INTEGER PRIMARY KEY,project TEXT NOT NULL,id TEXT NOT NULL,document TEXT NOT NULL,UNIQUE(project,id))');
  // Imported projects may have no initialization event. Keep that absence
  // cheap to check even when the project has years of edits.
  sql.exec("CREATE INDEX IF NOT EXISTS project_initialization ON project_events(project,ordinal) WHERE json_extract(document,'$.type')='project.initialized'");
  const missing=what=>projectError(404,'not_found',what+' was not found.');
  const head=name=>first('SELECT head FROM project_branches WHERE project=? AND name=?',projectId,name)?.head;
  const prepareOutsideTransaction = Symbol();
  sql.exec('CREATE TABLE IF NOT EXISTS project_checkpoints (project TEXT NOT NULL,id TEXT NOT NULL,document TEXT NOT NULL,PRIMARY KEY(project,id))');
  const proposals = proposalHistory({sql,projectId,makeId,now,first,rows,missing,checkWriter,getRevision,getMergePlan});
  const extensions=createExtensionRegistry(projectExtensions,editTypes);
  // A room workflow can propose model changes but never manage private extensions.
  const proposalHandlers=new Map(Object.entries({...modelEditTypes,...furnitureEditTypes,...editTypes}));
  const handlers=new Map([...proposalHandlers,...Object.entries(extensions.editTypes)]);
  const sync = projectBranchSync({sql, rows, first, projectId, head, getRevision, getPatch, transaction, retention:changeRetention});
  // A caller can name the component kinds it needs, such as only the boards.
  function getRevision(id,{includeState=true,kinds}={}) {
    required(id,'revision ID');
    const row=first('SELECT document FROM project_revisions WHERE project=? AND id=?',projectId,id);
    if(!row) throw missing('Project revision');
    const rev=readRevisionDocument(row);
    if(includeState) rev.state=readComponents(rev,kinds && (kind=>kinds.includes(kind)));
    return rev;
  }
  function readComponents(revision, includes = () => true) {
    const state = {};
    const entries = Object.entries(revision.components).filter(([kind,id])=>includes(kind,id));
    if (!entries.length) return state;
    // Keep one primary key lookup per requested component, but cross the SQL
    // boundary only once. A dangling or mismatched reference must still fail.
    const batch = entries.length>1 && new Map(rows(`SELECT c.kind,c.content
      FROM json_each(?) ref CROSS JOIN project_components c
      WHERE c.project=? AND c.id=ref.value AND c.kind=ref.key`,JSON.stringify(Object.fromEntries(entries)),projectId)
      .map(row=>[row.kind,row]));
    for (const [kind,id] of entries) {
      const component = batch ? batch.get(kind) : first('SELECT content FROM project_components WHERE project=? AND id=? AND kind=?',projectId,id,kind);
      if (!component) throw projectError(500,'missing_component','A retained revision references a missing component.',{revisionId:revision.id,componentId:id});
      state[kind] = JSON.parse(component.content);
      if (kind==='extensions') checkProjectExtensions(copy({extensions:state[kind]}).extensions);
    }
    return state;
  }
  function getPatch({previousRevisionId,revisionId}) {
    const revision = getRevision(revisionId,{includeState:false});
    const previous = previousRevisionId ? getRevision(previousRevisionId,{includeState:false}) : null;
    const before = previous ? readComponents(previous,(kind,id) => id !== revision.components[kind]) : {};
    const after = readComponents(revision,(kind,id) => id !== previous?.components[kind]);
    return {revision,changes:diffProjectStates(before,after)};
  }
  // Compare normalized components once. Keep the complete states for
  // validation and room attribution, and diff only the changed values.
  function componentDiff(parent,state) {
    const before={...parent.state}, after={...state}, reused={};
    for (const [kind,id] of Object.entries(parent.components)) {
      if (!sameJson(before[kind],after[kind])) continue;
      reused[kind]=id;
      delete before[kind];
      delete after[kind];
    }
    return {changes:diffProjectStates(before,after),reused,after};
  }
  function storeComponents(state) {
    return Object.fromEntries(Object.entries(state).map(([kind,value])=>{
      const content=canonical(value), prior=first('SELECT id FROM project_components WHERE project=? AND kind=? AND content=?',projectId,kind,content);
      const id=prior?.id??makeId();
      if(!prior) sql.exec('INSERT INTO project_components VALUES (?,?,?,?)',projectId,id,kind,content);
      return [kind,id];
    }));
  }
  function assertComplete(revision) {
    if(revision.completeness!=='complete') throw projectError(409,'incomplete_revision','This imported revision lacks recorded application state; complete its migration before editing or merging.',{revisionId:revision.id});
  }
  function checkHead(branch,expected) {
    required(branch,'branch'); required(expected,'expected head');
    const current=head(branch);
    if(current!==expected) throw projectError(409,'branch_conflict','The branch moved or is unavailable.',{branch,currentHeadRevisionId:current??null,expectedHeadRevisionId:expected});
  }
  function validate(state,parent,context={},mergeSource,edits) {
    if (context.kind!=='project.source_imported') {
      for (const key of new Set([...Object.keys(state),...Object.keys(parent??{})])) {
        if (key!=='extensions' && !extensionComponents.includes(key) && !sameJson(state[key],parent?.[key])) {
          throw projectError(409,'unsupported_component','Preserve historical components and use a registered extension for new project data.',{component:key,documentationTopic:'extensions'});
        }
      }
      extensions.validate(state,parent,context.kind,mergeSource,edits);
    }
    if (state.model?.constraints?.length && hasProjectSource(state)) {
      throw projectError(409,'source_constraints_unsupported','Clearance constraints require a native model.',{documentationTopic:'spatial'});
    }
    const permits = Array.isArray(state.records?.permits) ? state.records.permits : [];
    const releases = new Map(permits.filter(permit=>permit?.frozenRelease).map(permit=>[permit.id,permit.frozenRelease]));
    // Only revert() sources the complete candidate from an immutable revision.
    // A release absent from that historical design survives on the parent.
    const parentsToPreserve = context.kind==='project.reverted' ? [] : [parent,mergeSource];
    const nextWalls = new Map((state.model?.walls??[]).map(wall=>[wall.id,wall]));
    const inherited = new Set();
    for (const previous of parentsToPreserve) {
      if (previous?.model?.constraints?.length && state.model?.constraints===undefined) {
        throw projectError(409,'constraint_update_required','Keep model.constraints or supply an explicit replacement list. Use an empty list to remove all constraints.',{documentationTopic:'spatial'});
      }
      for (const wall of previous?.model?.walls??[]) {
        const next=nextWalls.get(wall.id);
        if (wall.boundaryAttachments?.length && next && !Object.hasOwn(next,'boundaryAttachments')) {
          throw projectError(409,'boundary_attachment_update_required','Keep the wall’s recorded boundary attachments, or explicitly supply a replacement list. Use an empty list to remove them.',{entityId:wall.id});
        }
      }
      if (!Array.isArray(previous?.records?.permits)) continue;
      for (const permit of previous.records.permits) {
        if (!permit?.frozenRelease) continue;
        inherited.add(permit.id);
        if (!equal(permit.frozenRelease,releases.get(permit.id)??null)) {
          throw projectError(409,'frozen_release_changed','A frozen release is immutable. Record a new permit revision that supersedes it.',{entityId:permit.id});
        }
      }
    }
    // A restore or a fork from an older revision may precede the original
    // submission. Never let a new freeze reuse that ID for different bytes.
    for (const [id,release] of releases) {
      if (context.kind==='project.reverted' || inherited.has(id)) continue;
      const different=first(`SELECT 1 FROM project_components c,json_each(c.content,'$.permits') p
        WHERE c.project=? AND c.kind='records' AND p.type='object' AND json_extract(p.value,'$.id')=?
          AND json_type(p.value,'$.frozenRelease')='object' AND json_extract(p.value,'$.frozenRelease')<>? LIMIT 1`,
        projectId,id,canonical(release));
      if (different) throw projectError(409,'frozen_release_changed','This ID already belongs to a retained frozen release. Use a new permit ID.',{entityId:id});
    }
    if (state.model) {
      for (const result of state.records?.validations ?? []) if (result.inputRevisionId) getRevision(result.inputRevisionId,{includeState:false});
      for (const permit of permits) {
        if (permit.frozenRelease) getRevision(permit.frozenRelease.revisionId,{includeState:false});
      }
    }
    if(parent && !validateState && (!equal(state.repository ?? null,parent.repository ?? null)||(!state.model && state.design.geometryRevision!==parent.design.geometryRevision))) {
      throw projectError(409,'geometry_validation_required','Repository or geometry changes require project validation.');
    }
    if (!validateState && (hasProjectSource(state) || hasProjectSource(parent))) {
      throw projectError(409,'source_build_required','Configure a verified source build service before publishing a source-backed design.');
    }
    if(!validateState) return;
    let result;
    try { result=validateState(copy(state),parent?copy(parent):null,context); }
    catch(error) { if(error.status && error.code) throw error; throw projectError(400,'validation_failed',error.message || 'Project validation failed.'); }
    if(result?.then) throw projectError(500,'async_validator','Project validators must finish before the synchronous publication transaction.');
    if(result===false||result?.valid===false) throw projectError(400,'validation_failed','Project validation failed.',{errors:result?.errors??[]});
  }
  function emit(type,operationId,actor,branch,previousRevisionId,revisionId,extra={}) {
    const event={id:makeId(),schemaVersion:PROJECT_SCHEMA_VERSION,type,createdAt:now(),projectId,operationId,actor,branch,previousRevisionId,revisionId,...extra};
    sql.exec('INSERT INTO project_events(project,id,document) VALUES(?,?,?)',projectId,event.id,canonical(event));
  }
  function revisionFields(input) {
    const message=input.message??'', affectedObjectIds=input.affectedObjectIds??[];
    if(typeof message!=='string'||!Array.isArray(affectedObjectIds)||new Set(affectedObjectIds).size!==affectedObjectIds.length) throw projectError(400,'invalid_revision','Revision message must be text and affectedObjectIds must be a unique ID list.');
    affectedObjectIds.forEach(id=>required(id,'affected object ID'));
    const fields={message,affectedObjectIds};
    if (input.intent!==undefined || input.summaries!==undefined) {
      // Archive replay retains the original approval scopes. Publication also
      // checks this annotation against the trusted, freshly measured changes.
      const ids=Array.isArray(input.summaries) ? input.summaries.map(row=>row?.roomId) : [];
      if (ids.some(id=>id!==null && (typeof id!=='string' || !id))) throw projectError(400,'invalid_summary','Identify a room by ID or use null for shared changes.');
      Object.assign(fields,validateRevisionAnnotation(input,{roomIds:ids.filter(id=>id!==null),shared:ids.includes(null)}));
    }
    return fields;
  }
  function operation(kind,input,fn,legacyReceipt,prepared) {
    const op=copy(input); required(op.operationId,'operation ID');
    // JSON copying drops the request-bound identity used by the owner check.
    // Preserve it through deferred preparation and the final publication check.
    if (canWriteMain?.(input.actor) === true) op.actor=input.actor;
    if(op.projectId!==undefined&&op.projectId!==projectId) throw projectError(400,'project_mismatch','Operation project disagrees with the bound store.');
    if(op.actor===undefined||op.actor===null) throw projectError(401,'actor_required','A trusted actor is required for new operations.');
    const request=canonical({kind,input:op});
    let advance, prepare;
    const receipt = transaction(()=>{
      const prior=first('SELECT request,result FROM project_operations WHERE project=? AND id=?',projectId,op.operationId);
      if(prior) {
        if(prior.request!==request && legacyReceipt) {
          const recovered = legacyReceipt(JSON.parse(prior.request),JSON.parse(prior.result),op);
          if (recovered) return recovered;
        }
        if(prior.request!==request) throw projectError(409,'operation_reused','This operation ID identifies a different request or actor.');
        return JSON.parse(prior.result);
      }
      const result=fn(op,prepared);
      if (result?.[prepareOutsideTransaction]) {
        prepare = result[prepareOutsideTransaction];
        return null;
      }
      if (onBranchAdvance && result.revisionId && result.branch) {
        const revision = getRevision(result.revisionId,{includeState:false});
        if (revision.operationId === op.operationId) advance = {projectId,branch:result.branch,revisionId:revision.id};
      }
      sql.exec('INSERT INTO project_operations VALUES(?,?,?,?)',projectId,op.operationId,request,canonical(result));
      return copy(result);
    });
    // A source build must run outside SQLite. Re-enter with the same request
    // to recheck its receipt and pinned head before publishing the candidate.
    if (prepare) return prepare().then(value=>operation(kind,op,fn,legacyReceipt,value));
    // Outer host transactions may still roll back after a nested store call.
    // The wake is advisory. Defer past the transaction and verify publication.
    if (advance) queueMicrotask(() => {
      try {
        if (first('SELECT id FROM project_operations WHERE project=? AND id=?',projectId,op.operationId)) {
          Promise.resolve(onBranchAdvance(advance)).catch(() => {});
        }
      } catch { /* Durable catch-up remains available even if notification fails. */ }
    });
    return receipt;
  }
  // An edit made directly on the head supplies normalizedParent, the revision it
  // already loaded and normalized the candidate against.
  function publish(input,state,parents,{type='project.revision_committed',extra={},allowIncompleteParent=false,eventDetails={},normalizedParent,edits}={}) {
    checkWriter(input.branch,input.actor);
    const parent=normalizedParent ?? getRevision(parents[0]); if(!allowIncompleteParent) assertComplete(parent);
    if(!normalizedParent) state=normalizeProjectState(state,{validatedParent:parent.completeness==='complete' ? parent.state : undefined});
    const mergeSource=parents[1] ? getRevision(parents[1]).state : undefined;
    validate(state,parent.state,{...extra,kind:type,parentRevisionIds:parents},mergeSource,edits);
    const id=makeId();
    const fields = revisionFields(input);
    const {changes:diff,reused,after} = componentDiff(parent,state);
    const annotated = state.source || parent.state.source || input.intent !== undefined || input.summaries !== undefined;
    const impact = annotated ? reviewDesignChanges(parent.state,state,diff) : null;
    if (impact) Object.assign(fields,validateRevisionAnnotation(input,impact));
    // The review attributes built geometry to room IDs. Raw build metadata
    // only records fingerprint changes and lacks the corresponding object IDs.
    const groups = impact?.changes ?? projectChangeGroups(parent.state,state,diff);
    fields.affectedObjectIds = [...new Set([...fields.affectedObjectIds,...groups.map(group=>group.objectId).filter(Boolean)])];
    const roomIds = [...new Set([...(eventDetails.roomIds ?? []),...(impact?.roomIds ?? groups.flatMap(group=>group.roomIds))])].sort();
    const components={...reused,...storeComponents(after)};
    const rev={schemaVersion:PROJECT_SCHEMA_VERSION,id,projectId,parentRevisionIds:parents,createdAt:now(),actor:input.actor,...fields,operationId:input.operationId,completeness:'complete',components,...extra};
    sql.exec('INSERT INTO project_revisions(project,id,document) VALUES(?,?,?)',projectId,id,canonical(rev));
    sql.exec('UPDATE project_branches SET head=? WHERE project=? AND name=? AND head=?',id,projectId,input.branch,parents[0]);
    sync.append(input.branch,parents[0],id,input.operationId,rev.affectedObjectIds,roomIds);
    emit(type,input.operationId,input.actor,input.branch,parents[0],id,{...eventDetails,affectedObjectIds:rev.affectedObjectIds,roomIds});
    return {projectId,branch:input.branch,headRevisionId:id,revisionId:id};
  }
  function listBranches({includeCompleteness=false,includeComparison=false}={}) {
    // The change log carries measured rooms for native edits without annotations.
    // Retained source summaries include rooms identified by build fingerprints.
    // Keep this a single indexed query, without loading any design components.
    if (includeComparison) return rows(`SELECT b.name,b.head AS headRevisionId,
      json_extract(r.document,'$.completeness') AS completeness,
      json_extract(r.document,'$.createdAt') AS createdAt,
      coalesce(
        (SELECT json_extract(c.document,'$.roomIds') FROM project_branch_changes c
         WHERE c.project=b.project AND c.branch=b.name ORDER BY c.sequence DESC LIMIT 1),
        (SELECT json_group_array(json_extract(s.value,'$.roomId')) FROM json_each(r.document,'$.summaries') s
         WHERE json_extract(s.value,'$.roomId') IS NOT NULL)
      ) AS roomIds
      FROM project_branches b JOIN project_revisions r ON r.project=b.project AND r.id=b.head
      WHERE b.project=? ORDER BY b.name`,projectId)
      .map(({name,headRevisionId,completeness,createdAt,roomIds})=>({
        name,headRevisionId,completeness,comparison:{createdAt,roomIds:JSON.parse(roomIds)}
      }));
    if (!includeCompleteness) return rows('SELECT name,head AS headRevisionId FROM project_branches WHERE project=? ORDER BY name',projectId).map(row=>({...row}));
    return rows(`SELECT b.name,b.head AS headRevisionId,json_extract(r.document,'$.completeness') AS completeness
      FROM project_branches b JOIN project_revisions r ON r.project=b.project AND r.id=b.head
      WHERE b.project=? ORDER BY b.name`,projectId).map(row=>({...row}));
  }
  function defaultBranch() {
    const firstSetup = first("SELECT json_extract(document,'$.branch') AS name FROM project_events WHERE project=? AND json_extract(document,'$.type')='project.initialized' ORDER BY ordinal LIMIT 1", projectId);
    return firstSetup?.name ?? (head('main') ? 'main' : first('SELECT name FROM project_branches WHERE project=? ORDER BY rowid LIMIT 1', projectId)?.name ?? null);
  }
  function deleteBranch(input) {
    return operation('delete_branch', input, op => {
      checkWriter(op.branch,op.actor);
      checkHead(op.branch, op.expectedHeadRevisionId);
      if (op.branch === defaultBranch()) throw projectError(409, 'protected_branch', 'The default project branch must remain available.');
      sql.exec('DELETE FROM project_branches WHERE project=? AND name=? AND head=?', projectId, op.branch, op.expectedHeadRevisionId);
      sql.exec('DELETE FROM project_branch_changes WHERE project=? AND branch=?', projectId, op.branch);
      emit('branch.deleted', op.operationId, op.actor, op.branch, op.expectedHeadRevisionId, null);
      return {projectId, branch:op.branch, deletedHeadRevisionId:op.expectedHeadRevisionId};
    });
  }
  function branchTree() {
    const branches = listBranches(), checkpoints = listCheckpoints();
    const records = rows(`SELECT id, json_extract(document,'$.parentRevisionIds') AS parents,
      coalesce(json_extract(document,'$.intent'),json_extract(document,'$.message'),'') AS label
      FROM project_revisions WHERE project=? ORDER BY ordinal`, projectId);
    const all = new Map(records.map(row => [row.id, {...row, parents:JSON.parse(row.parents)}]));
    const tips = branches.map(branch => branch.headRevisionId);
    const salient = new Set([...tips, ...checkpoints.map(cp => cp.revisionId)]);
    const stack = [...salient], visible = new Set(), childCounts = new Map();
    while (stack.length) {
      const id = stack.pop();
      if (visible.has(id)) continue;
      visible.add(id);
      const parents = all.get(id).parents;
      if (parents.length !== 1) salient.add(id);
      for (const parent of parents) {
        const count = (childCounts.get(parent) ?? 0) + 1;
        childCounts.set(parent, count);
        if (count > 1) salient.add(parent);
        stack.push(parent);
      }
    }
    // Contract linear runs in the overview. Exact revision neighbors are always
    // available for traversing every step between the displayed junctions.
    function displayedAncestor(id) {
      while (!salient.has(id)) id = all.get(id).parents[0];
      return id;
    }
    const nodes = [...all.values()].filter(row => salient.has(row.id)).map(row => ({
      id:row.id, label:row.label, ancestors:row.parents.map(displayedAncestor)
    }));
    return {projectId, branches, checkpoints, nodes};
  }
  function revisionNeighbors({revisionId}) {
    const selected = getRevision(revisionId, {includeState:false});
    const parents = selected.parentRevisionIds.map(id => getRevision(id, {includeState:false}));
    // Earlier revisions cannot be children, so skip parsing their documents.
    const children = rows(`SELECT document FROM project_revisions WHERE project=?
      AND ordinal>(SELECT ordinal FROM project_revisions WHERE project=? AND id=?)
      AND EXISTS (SELECT 1 FROM json_each(project_revisions.document, '$.parentRevisionIds') WHERE value=?)
      ORDER BY ordinal DESC`, projectId, projectId, revisionId, revisionId).map(readRevisionDocument);
    return {projectId, revisionId, parents, children};
  }
  function createBranch(input) {
    return operation('create_branch',input,op=>{
      checkWriter(op.name,op.actor);
      required(op.name,'branch name'); getRevision(op.fromRevisionId,{includeState:false});
      if(head(op.name)) throw projectError(409,'branch_exists','This branch already exists.');
      sql.exec('INSERT INTO project_branches VALUES(?,?,?)',projectId,op.name,op.fromRevisionId);
      emit('branch.created',op.operationId,op.actor,op.name,null,op.fromRevisionId);
      return {projectId,branch:op.name,headRevisionId:op.fromRevisionId};
    });
  }
  // Clients may not have read legacy components or optional extensions.
  // Omission on a full-state commit preserves them.
  function preserveComponents(state,parent) {
    if (!state || typeof state!=='object' || Array.isArray(state)) return state;
    const retained=Object.entries(parent).filter(([key])=>!extensionComponents.includes(key) && !Object.hasOwn(state,key));
    return retained.length ? {...state,...Object.fromEntries(retained)} : state;
  }
  function validateCommitCandidate({branch,expectedHeadRevisionId,state}) {
    checkHead(branch,expectedHeadRevisionId);
    const parent=getRevision(expectedHeadRevisionId);
    assertComplete(parent);
    validate(normalizeProjectState(preserveComponents(state,parent.state),{validatedParent:parent.state}),parent.state,{kind:'project.revision_committed',parentRevisionIds:[parent.id]});
  }
  function commit(input) {return operation('commit',input,op=>{
    checkHead(op.branch,op.expectedHeadRevisionId);
    const parent=getRevision(op.expectedHeadRevisionId);
    assertComplete(parent);
    const state=normalizeProjectState(preserveComponents(op.state,parent.state),{validatedParent:parent.state});
    return publish(op,state,[parent.id],{normalizedParent:parent});
  });}
  function assertEmpty() {
    if (first('SELECT id FROM project_revisions WHERE project=? LIMIT 1',projectId)) {
      throw projectError(409,'project_initialized','This project already has history.');
    }
  }
  function initializeProject(input,prepareState) {
    return operation('initialize_project',input,op=>{
      const branch = required(op.branch ?? 'main','branch');
      checkWriter(branch,op.actor);
      assertEmpty();
      const draft = copy(op.state);
      if (prepareState?.(draft,op)?.then) throw projectError(500,'async_initializer','Initialization must complete synchronously.');
      const state = normalizeProjectState(draft);
      validate(state,null,{kind:'project.initialized',parentRevisionIds:[]});
      const id = makeId(), revision = {schemaVersion:PROJECT_SCHEMA_VERSION,id,projectId,parentRevisionIds:[],createdAt:now(),actor:op.actor,
        ...revisionFields(op),operationId:op.operationId,completeness:'complete',components:storeComponents(state)};
      sql.exec('INSERT INTO project_revisions(project,id,document) VALUES (?,?,?)',projectId,id,canonical(revision));
      sql.exec('INSERT INTO project_branches VALUES (?,?,?)',projectId,branch,id);
      emit('project.initialized',op.operationId,op.actor,branch,null,id,{affectedObjectIds:revision.affectedObjectIds});
      sync.append(branch,null,id,op.operationId,revision.affectedObjectIds);
      return {projectId,branch,revisionId:id,headRevisionId:id};
    });
  }
  function createCheckpoint(input) {
    return operation('create_checkpoint',input,op=>{
      const name = required(op.name,'checkpoint name');
      const revisionId = getRevision(op.revisionId,{includeState:false}).id;
      const checkpoint = {schemaVersion:PROJECT_SCHEMA_VERSION,projectId,id:makeId(),name,revisionId,actor:op.actor,createdAt:now(),operationId:op.operationId};
      sql.exec('INSERT INTO project_checkpoints VALUES (?,?,?)',projectId,checkpoint.id,canonical(checkpoint));
      emit('checkpoint.created',op.operationId,op.actor,null,null,revisionId,{checkpointId:checkpoint.id});
      return checkpoint;
    });
  }
  function listCheckpoints() {
    return rows('SELECT document FROM project_checkpoints WHERE project=? ORDER BY rowid DESC',projectId).map(row=>JSON.parse(row.document));
  }
  function getCheckpoint(id) {
    const row = first('SELECT document FROM project_checkpoints WHERE project=? AND id=?',projectId,required(id,'checkpoint ID'));
    if (!row) throw missing('Design checkpoint');
    return JSON.parse(row.document);
  }
  function editBase(op) {
    const current = head(required(op.branch,'branch'));
    if (!current) throw missing('Project branch');
    const base = getRevision(op.baseRevisionId);
    if (!isAncestor({getRevision},base.id,current)) {
      throw editConflict(op,current,[{kind:'divergent_base',message:'Merge the alternative branch explicitly.'}]);
    }
    const live = base.id === current ? base : getRevision(current);
    assertComplete(base);
    assertComplete(live);
    return {base,live};
  }
  function receiptBase(op,base,live) {
    const ids = op.dependsOnOperationIds ?? [];
    if (!Array.isArray(ids) || ids.length>100 || new Set(ids).size !== ids.length) throw projectError(400,'invalid_dependencies','Supply up to 100 distinct prerequisite operation IDs.');
    const pending = [...ids], prerequisites = new Map(), visited = new Set();
    let includedInBase;
    while (pending.length) {
      const id = required(pending.pop(),'prerequisite operation ID');
      if (visited.has(id)) continue;
      visited.add(id);
      const row = first('SELECT rowid,request,result FROM project_operations WHERE project=? AND id=?',projectId,id);
      const saved = row && JSON.parse(row.request);
      if (saved?.kind !== 'apply_edits' || saved.input.branch !== op.branch || !equal(saved.input.actor,op.actor)) {
        throw editConflict(op,live.id,[{kind:'prerequisite_unavailable',operationId:id}]);
      }
      if (saved.input.baseRevisionId !== base.id) {
        includedInBase ??= ancestors(base.id);
        if (includedInBase.has(JSON.parse(row.result).revisionId)) continue;
        throw editConflict(op,live.id,[{kind:'prerequisite_base_mismatch',operationId:id}]);
      }
      prerequisites.set(id,{order:row.rowid,op:saved.input});
      pending.push(...(saved.input.dependsOnOperationIds ?? []));
    }
    let observed = base.state;
    for (const entry of [...prerequisites.values()].sort((a,b)=>a.order-b.order)) {
      observed = applyTypedBatch(handlers,observed,null,entry.op,live.id,projectId).state;
    }
    return observed;
  }
  function currentResult(op,revisionId) {
    return {projectId,branch:op.branch,headRevisionId:revisionId,revisionId};
  }
  function requireNative(state) {
    if (hasProjectSource(state)) throw projectError(409,'source_build_required','Evaluate source-backed changes in a working copy.');
    if (!state?.model) throw projectError(409,'editable_model_required','A native house model is required for evaluation.');
  }
  // Use the same publication checks on a structurally valid candidate without
  // entering operation() or publish(). A read never needs a writer's grant.
  function validateEvaluation(result, parent, edits) {
    const {state,issues} = result;
    if (issues.length || (parent && sameJson(state,parent.state))) return result;
    try {
      if (parent) validate(state,parent.state,{kind:'project.revision_committed',parentRevisionIds:[parent.id]},undefined,edits);
      else validate(state,null,{kind:'project.initialized',parentRevisionIds:[]});
    } catch (error) {
      if (![400,404,409,422].includes(error.status) || !error.code) throw error;
      issues.push({kind:error.code,message:error.message,...(error.details && {details:error.details})});
    }
    return result;
  }
  function evaluateInitialState(state) {
    assertEmpty();
    requireNative(state);
    return validateEvaluation({...evaluateProjectState(state),affectedObjectIds:[]});
  }
  // Load and check the head once. Every independent batch starts from the
  // same revision and goes through the normal publication checks.
  function createEditEvaluator({branch,baseRevisionId,actor}) {
    checkHead(branch,baseRevisionId);
    const base = getRevision(baseRevisionId);
    assertComplete(base);
    requireNative(base.state);
    return {base,evaluate(edits) {
      const result = evaluateTypedBatch(handlers,base.state,{branch,baseRevisionId,edits:copy(edits??null),actor},projectId);
      requireNative(result.state);
      return {...validateEvaluation(result,base,edits),baseState:base.state};
    }};
  }
  function evaluateEdits(input) {
    return createEditEvaluator(input).evaluate(input.edits);
  }
  function applyRoomEdit(input) {
    checkWriter(input.branch,input.actor);
    // Record the original relative request, including its minimum gaps, before
    // returning. A retry must not resolve a nudge again against a later head.
    return operation('apply_room_edit',input,op=>{
      const evaluator=createEditEvaluator(op);
      const {state,result}=planRoomEdit(projectId,op,evaluator);
      const {base}=evaluator;
      if (result.status!=='pass'||sameJson(state,base.state)) return result;
      const receipt=publish({...op,affectedObjectIds:result.affectedObjectIds},state,[base.id],
        {normalizedParent:base,edits:result.edits});
      return {...result,...receipt,saved:true};
    });
  }
  function applyEdits(input) {
    return operation('apply_edits',input,op=>{
      if (op.expectedHeadRevisionId !== undefined) checkHead(op.branch,op.expectedHeadRevisionId);
      const {base,live} = editBase(op);
      const observed = receiptBase(op,base,live);
      const {state,affectedObjectIds} = applyTypedBatch(handlers,observed,live.state,op,live.id,projectId);
      // A batch replayed from an older base may only have been checked against
      // that base. Validate it again here before it replaces the head.
      const normalizedParent = observed === live.state ? live : undefined;
      const receipt = sameJson(state,live.state) ? currentResult(op,live.id) :
        publish({...op,affectedObjectIds},state,[live.id],{normalizedParent,edits:op.edits});
      return {...receipt,affectedObjectIds};
    });
  }
  function createProposal(input) {
    return operation('create_proposal',input,op=>{
      checkHead(op.branch,op.expectedHeadRevisionId);
      const branch = required(op.proposalBranch,'proposal branch');
      checkWriter(branch,op.actor);
      if (head(branch)) throw projectError(409,'branch_exists','This proposal branch already exists.');
      const jobId = required(op.jobId,'job ID'), roomId = required(op.roomId,'room ID');
      const originEventId = required(op.originEventId,'origin event ID');
      const source = getRevision(op.expectedHeadRevisionId);
      assertComplete(source);
      const edit = {...op,branch,baseRevisionId:source.id};
      const {state,affectedObjectIds} = applyTypedBatch(proposalHandlers,source.state,source.state,edit,source.id,projectId);
      const origin = {jobId,roomId,originEventId,sourceBranch:op.branch,sourceRevisionId:source.id};
      sql.exec('INSERT INTO project_branches VALUES(?,?,?)',projectId,branch,source.id);
      emit('branch.created',op.operationId,op.actor,branch,null,source.id,origin);
      return publish({...edit,affectedObjectIds},state,[source.id],
        {type:'model.proposal_created',extra:origin,eventDetails:{...origin,roomIds:[roomId]},normalizedParent:source});
    });
  }
  function planBoardUpdate(op,apply) {
    if (Object.hasOwn(op,'expectedHeadRevisionId') === Object.hasOwn(op,'baseRevisionId')) {
      throw projectError(400,'invalid_edit','Supply an expected head or a base revision.');
    }
    let base,live;
    if (Object.hasOwn(op,'expectedHeadRevisionId')) {
      checkHead(op.branch,op.expectedHeadRevisionId);
      base = live = getRevision(op.expectedHeadRevisionId);
      assertComplete(base);
    } else ({base,live} = editBase(op));
    const timestamp = now(), state = copy(live.state);
    if (base.id !== live.id) {
      const authored = copy(base.state);
      apply(authored,timestamp);
      const merged = mergeProjectStates(base.state,live.state,authored);
      if (merged.conflicts.length) throw editConflict(op,live.id,merged.conflicts);
    }
    let outcome;
    try { outcome = apply(state,timestamp); }
    catch (error) {
      if (base.id !== live.id && Number.isInteger(error.status) && error.status < 500) {
        throw editConflict(op,live.id,[{kind:'dependency',code:error.code,message:error.message}]);
      }
      throw error;
    }
    if (outcome?.then || !outcome) throw projectError(500,'invalid_board_handler','Board operations must finish synchronously.');
    if (base.id !== live.id) {
      // A live replay can derive new ranks or reuse an existing matching pin.
      // Disallow changing a peer's fields back to values from the old base.
      const checked = mergeProjectStates(base.state,live.state,state);
      if (checked.conflicts.length || !equal(checked.candidate,state)) throw editConflict(op,live.id,
        checked.conflicts.length ? checked.conflicts : diffProjectStates(state,checked.candidate));
    }
    return {live,state,outcome,changed:!equal(state,live.state)};
  }
  function updateBoards(input,apply,replayLegacy,prepareSource) {
    return operation('update_boards',input,(op,prepared)=>{
      const plan = prepared ?? planBoardUpdate(op,apply);
      const {live,state,outcome,changed,verified} = plan;
      if (prepared) checkHead(op.branch,live.id);
      else if (prepareSource && changed && hasProjectSource(live.state)) {
        checkWriter(op.branch,op.actor);
        return {[prepareOutsideTransaction]: async () => ({...plan,verified:await prepareSource(state,live,op.operationId)})};
      }
      if (!changed) return {...outcome.result,...currentResult(op,live.id)};
      const publishBoard = (candidate,annotation={},metadata={}) => publish({
        ...op,message:'Update room references',affectedObjectIds:outcome.affectedObjectIds ?? [],...annotation
      },candidate,[live.id],{extra:metadata});
      const receipt = verified ? verified(publishBoard) : publishBoard(state);
      return {...outcome.result,...receipt};
    },(saved,oldResult,op)=>{
      const {branch,expectedHeadRevisionId,operationId,actor,tool,arguments:args} = op;
      if (saved.kind !== 'commit' || !expectedHeadRevisionId || !equal(saved.input.actor,actor) ||
          saved.input.branch !== branch || saved.input.expectedHeadRevisionId !== expectedHeadRevisionId || !equal(saved.input.semanticOperation ?? null,{
        tool,input:{...args,branch,expectedHeadRevisionId,operationId,actor}
      })) return null;
      return replayLegacy ? replayLegacy(oldResult) : oldResult;
    });
  }
  // Parent IDs by revision, newest first. One query covers a whole walk instead
  // of loading each ancestor's document in turn.
  function revisionParents() {
    return new Map(rows(`SELECT id,json_extract(document,'$.parentRevisionIds') AS parents
      FROM project_revisions WHERE project=? ORDER BY ordinal DESC`,projectId).map(row=>[row.id,JSON.parse(row.parents)]));
  }
  function ancestors(id,parentsOf=revisionParents()) {
    const seen=new Set(),queue=[id];
    while(queue.length) {
      const next=queue.pop();
      if(seen.has(next)) continue;
      if(!parentsOf.has(next)) throw missing('Project revision');
      seen.add(next);
      queue.push(...parentsOf.get(next));
    }
    return seen;
  }
  function commonBase(a,b) {
    const parentsOf=revisionParents(),source=ancestors(b,parentsOf);
    const common=[...ancestors(a,parentsOf)].filter(id=>source.has(id));
    // Every parent of a common revision is also common. A common revision is
    // a merge base only if it has no child in this shared history.
    const parents=new Set(common.flatMap(id=>parentsOf.get(id)));
    const bases=common.filter(id=>!parents.has(id));
    if(bases.length!==1) throw projectError(409,'ambiguous_merge_base','A merge needs one unambiguous common ancestor.',{baseRevisionIds:bases});
    return bases[0];
  }
  function compare({from,to}, present) {
    const parent=getRevision(from), revision=getRevision(to,{includeState:false});
    const state=readComponents(revision,(kind,id)=>id!==parent.components[kind]);
    for (const [kind,id] of Object.entries(revision.components)) {
      if (id===parent.components[kind]) state[kind]=parent.state[kind];
    }
    const {changes}=componentDiff(parent,state);
    const diff={fromRevisionId:from,toRevisionId:to,changes,groups:projectChangeGroups(parent.state,state,changes)};
    // A visual comparison can use the same two hydrated states without a
    // second round of reads or putting full revisions in the result.
    return present ? present(diff,parent,{...revision,state}) : diff;
  }
  function getMergePlan(id) {
    const row=first('SELECT document FROM project_merge_plans WHERE project=? AND id=?',projectId,required(id,'merge plan ID'));
    if(!row) throw missing('Merge plan');return JSON.parse(row.document);
  }
  function savePlan(op,details,resolutions={},previousPlanId=null,sourcePreparation=null) {
    const base=getRevision(details.baseRevisionId),target=getRevision(details.targetHeadRevisionId),source=getRevision(details.sourceHeadRevisionId);
    assertComplete(target);
    assertComplete(source);
    // A source-only ancestor can establish recorded values. Unknown components
    // have no merge baseline, so divergent reconstructions require a resolution.
    const baseState = base.completeness === 'source-only'
      ? Object.fromEntries(Object.entries(base.state).filter(([, value]) => value !== null))
      : base.state;
    const merged=sourcePreparation?.merged ?? mergeProjectStates(baseState,target.state,source.state,resolutions);
    let validation={valid:false,errors:[]};
    if(!merged.conflicts.length) {
      try {merged.candidate=normalizeProjectState(merged.candidate,{validatedParent:target.state});validate(merged.candidate,target.state,{kind:'merge-preview',sourceRevisionId:source.id,baseRevisionId:base.id},source.state);validation={valid:true,errors:[]};}
      catch(error) {validation={valid:false,errors:[{code:error.code??'validation_failed',message:error.message,details:error.details??{}}]};}
    }
    const plan={schemaVersion:PROJECT_SCHEMA_VERSION,id:makeId(),projectId,createdAt:now(),actor:op.actor,operationId:op.operationId,previousPlanId,...details,
      resolutions,...merged,validation,diff:diffProjectStates(target.state,merged.candidate),preview:sourcePreparation?.preview ?? {status:'not-generated',revisionIds:[target.id,source.id]}};
    plan.groups = projectChangeGroups(target.state,merged.candidate,plan.diff);
    const scope = decisionScope(target.state,merged.candidate,plan.diff,plan.conflicts,
      ...(plan.conflicts.length ? [source.state,base.state] : []));
    Object.assign(plan,scope);
    const proposal = proposals.submit(plan,op,scope);
    plan.proposalId=proposal.proposalId;
    plan.title=proposal.title;
    if(proposal.description) plan.description=proposal.description;
    sql.exec('INSERT INTO project_merge_plans VALUES(?,?,?)',projectId,plan.id,canonical(plan));
    return plan;
  }
  // Related choices are live project context, not part of the pinned geometry
  // or the retry receipt. A later decision can change them without an edit.
  function withDecisions(read) {
    return (...args) => {
      const plan = read(...args);
      return {...plan,relatedDecisions:proposals.relatedDecisions(plan)};
    };
  }
  function prepareMerge(input,sourcePreparation=null) {return operation('prepare_merge',input,op=>{
    if(op.sourceBranch===op.targetBranch) throw projectError(400,'same_branch','Choose two different branches.');
    checkHead(op.sourceBranch,op.expectedSourceHeadRevisionId);checkHead(op.targetBranch,op.expectedTargetHeadRevisionId);
    return savePlan(op,{sourceBranch:op.sourceBranch,targetBranch:op.targetBranch,sourceHeadRevisionId:op.expectedSourceHeadRevisionId,targetHeadRevisionId:op.expectedTargetHeadRevisionId,
      baseRevisionId:commonBase(op.expectedSourceHeadRevisionId,op.expectedTargetHeadRevisionId)},{},op.previousPlanId ?? null,sourcePreparation);
  });}
  function resolveMerge(input,sourcePreparation=null) {return operation('resolve_merge',input,op=>{
    const plan=getMergePlan(op.planId);
    if(!op.resolutions||Array.isArray(op.resolutions)||typeof op.resolutions!=='object') throw projectError(400,'invalid_resolution','Provide a conflict-ID to resolution map.');
    // Deliberately permit resolving a stale plan: drafts survive, publication still guards both heads.
    return savePlan(op,{sourceBranch:plan.sourceBranch,targetBranch:plan.targetBranch,sourceHeadRevisionId:plan.sourceHeadRevisionId,targetHeadRevisionId:plan.targetHeadRevisionId,baseRevisionId:plan.baseRevisionId},
      {...plan.resolutions,...op.resolutions},plan.id,sourcePreparation);
  });}
  function commitMerge(input) {return operation('commit_merge',input,op=>{
    const plan=getMergePlan(op.planId);
    checkHead(plan.sourceBranch,plan.sourceHeadRevisionId);checkHead(plan.targetBranch,plan.targetHeadRevisionId);
    if(plan.conflicts.length||!plan.validation.valid) throw projectError(409,'merge_blocked','Resolve conflicts and validation failures before publishing.',{planId:plan.id,conflicts:plan.conflicts,validation:plan.validation});
    const decisionId=makeId();
    const result=publish({...op,branch:plan.targetBranch,message:op.message ?? op.summary},plan.candidate,
      [plan.targetHeadRevisionId,plan.sourceHeadRevisionId],{type:'project.merged',
        extra:{mergePlanId:plan.id,resolutions:plan.resolutions,decisionId},eventDetails:{decisionId}});
    proposals.decide(op,'accepted',decisionId,result.revisionId);
    return {...result,decisionId};
  });}
  function declineProposal(input) {return operation('decline_proposal',input,op=>{
    return proposals.decide(op,'declined');
  });}
  function commentProposal(input) {return operation('comment_proposal',input,op=>{
    return proposals.comment(op);
  });}
  function revert(input,verifiedState=null) {return operation('revert',input,op=>{
    checkHead(op.branch,op.expectedHeadRevisionId);const desired=getRevision(op.revisionId);assertComplete(desired);
    let restored=desired.state;
    if(verifiedState) {
      restored={...desired.state,source:verifiedState.source};
      if(restored.model) restored.model={...restored.model,placementValidationVersion:1};
      if(!restored.source || !equal(restored,verifiedState))
        throw projectError(409,'invalid_restore','A verified restore must preserve every historical design input.');
    }
    return publish(op,restored,[op.expectedHeadRevisionId],{type:'project.reverted',extra:{restoredRevisionId:desired.id}});
  });}
  function hydrate(input) {return operation('hydrate',input,op=>{
    checkHead(op.branch,op.expectedHeadRevisionId);
    const parent=getRevision(op.expectedHeadRevisionId);
    if(parent.completeness!=='source-only') throw projectError(409,'already_complete','Hydration requires an incomplete imported source revision.');
    if(typeof validateState!=='function') throw projectError(409,'hydration_validator_required','Hydration requires a trusted project validator and prepared source evidence.');
    const state=normalizeProjectState(op.state), reconstruction=op.reconstruction;
    if(!reconstruction || reconstruction.sourceRevisionId!==parent.id || typeof reconstruction.note!=='string' || !reconstruction.note.trim() || !['recorded-layout','authored-reconstruction'].includes(reconstruction.kind) || !['initialized-empty','supplied-recorded'].includes(reconstruction.boardState)) {
      throw projectError(400,'invalid_reconstruction','Declare the source revision, recorded-layout or authored-reconstruction basis, board-state origin, and review note.');
    }
    if(state.repository.commit!==parent.state.repository.commit || state.design.geometryRevision!==parent.state.repository.commit) throw projectError(409,'hydration_revision_mismatch','Hydration must retain the historical repository and geometry revision. Publish subsequent geometry changes separately.');
    if(reconstruction.kind==='recorded-layout') {
      if(!parent.state.design || !equal(parent.state.design,state.design)) throw projectError(409,'recorded_layout_changed','Recorded-layout hydration must preserve the original furniture snapshot exactly.');
    } else if(parent.state.design) throw projectError(409,'recorded_layout_available','A recorded furniture snapshot exists; preserve it rather than substituting a reconstruction.');
    for (const [component, recorded] of Object.entries(parent.state)) {
      if (recorded !== null && (!Object.hasOwn(state,component) || !equal(state[component],recorded))) {
        throw projectError(409,'recorded_component_changed','Hydration must preserve the recorded component.',{component});
      }
    }
    if (parent.state.boards != null && reconstruction.boardState !== 'supplied-recorded') {
      throw projectError(400,'board_origin_mismatch','Retained board data must be identified as supplied-recorded.');
    }
    if(reconstruction.boardState==='initialized-empty' && Object.values(state.boards).some(value=>Array.isArray(value)&&value.length)) throw projectError(400,'board_origin_mismatch','An initialized-empty board cannot contain historical records.');
    return publish(op,state,[parent.id],{type:'project.hydrated',extra:{reconstruction},allowIncompleteParent:true});
  });}
  function history({head:revisionId,cursor=null,limit=50}) {
    required(revisionId,'history head');
    if(!Number.isSafeInteger(limit)||limit<1||limit>200) throw projectError(400,'invalid_limit','History limit must be 1–200.');
    let offset=0;
    if(cursor!==null) {
      try {const c=JSON.parse(cursor);if(c.head!==revisionId||!Number.isSafeInteger(c.offset)||c.offset<0) throw Error();offset=c.offset;}
      catch {throw projectError(400,'invalid_cursor','Cursor must belong to this history head.');}
    }
    // Parents are inserted before their children, including during imports.
    // Visit the newest pending ordinal first so we can stop after a page
    // and one lookahead. UNION visits shared ancestors only once.
    const page=rows(`WITH RECURSIVE recent(ordinal) AS (
        SELECT ordinal FROM project_revisions WHERE project=? AND id=?
        UNION
        SELECT parent.ordinal FROM recent
          JOIN project_revisions r ON r.ordinal=recent.ordinal
          JOIN json_each(r.document,'$.parentRevisionIds') ref
          LEFT JOIN project_revisions parent ON parent.project=r.project AND parent.id=ref.value
        ORDER BY 1 DESC LIMIT ? OFFSET ?
      )
      SELECT r.document FROM recent LEFT JOIN project_revisions r ON r.ordinal=recent.ordinal
      ORDER BY recent.ordinal DESC`,projectId,revisionId,limit+1,offset);
    if (!page.length && !first('SELECT id FROM project_revisions WHERE project=? AND id=?',projectId,revisionId)) throw missing('Project revision');
    if (page.some(row=>!row.document)) throw missing('Project revision');
    return {headRevisionId:revisionId,revisions:page.slice(0,limit).map(readRevisionDocument),nextCursor:page.length>limit?JSON.stringify({head:revisionId,offset:offset+limit}):null};
  }
  function events({cursor=0,limit=100}={}) {
    if(!Number.isSafeInteger(cursor)||cursor<0||!Number.isSafeInteger(limit)||limit<1||limit>200) throw projectError(400,'invalid_cursor','Invalid event cursor or limit.');
    const list=rows('SELECT ordinal,document FROM project_events WHERE project=? AND ordinal>? ORDER BY ordinal LIMIT ?',projectId,cursor,limit);
    return {events:list.map(x=>({...JSON.parse(x.document),cursor:x.ordinal})),nextCursor:list.at(-1)?.ordinal??cursor};
  }
  function importHistory(input) {return operation('import_history',input,op=>{
    if(!Array.isArray(op.revisions)||!Array.isArray(op.branches)) throw projectError(400,'invalid_import','Import revisions and branches are required.');
    const pending=new Map();
    for(const raw of op.revisions) {
      required(raw?.id,'import revision ID');
      checkRevisionSchema(raw);
      if(raw.projectId!==undefined&&raw.projectId!==projectId) throw projectError(400,'project_mismatch','Imported revision belongs to another project.');
      if(pending.has(raw.id)) throw projectError(400,'duplicate_revision','Duplicate imported revision ID.');
      if(!Array.isArray(raw.parentRevisionIds)||new Set(raw.parentRevisionIds).size!==raw.parentRevisionIds.length) throw projectError(400,'invalid_parents','Revision parents must be unique IDs.');
      raw.parentRevisionIds.forEach(id=>required(id,'parent revision ID'));
      if(!Number.isFinite(Date.parse(raw.createdAt))) throw projectError(400,'invalid_date','Imported revision needs its recorded timestamp.');
      if(raw.actor===undefined) throw projectError(400,'invalid_actor','Use explicit null for unknown historical actors.');
      const completeness=raw.completeness??'source-only';
      const state=normalizeProjectState(raw.state,{completeness});
      pending.set(raw.id,{raw,state,completeness});
    }
    const ordered=[],done=new Set(),visiting=new Set();
    function visit(id) {
      if(done.has(id))return;
      if(visiting.has(id))throw projectError(400,'cyclic_history','Imported history contains a cycle.',{revisionId:id});
      const entry=pending.get(id);
      if(!entry){getRevision(id,{includeState:false});return;}
      visiting.add(id);entry.raw.parentRevisionIds.forEach(visit);visiting.delete(id);done.add(id);ordered.push(entry);
    }
    for(const id of pending.keys())visit(id);
    let imported=0;
    for(const {raw,state,completeness} of ordered) {
      const metadata={schemaVersion:PROJECT_SCHEMA_VERSION,id:raw.id,projectId,parentRevisionIds:raw.parentRevisionIds,
        createdAt:raw.createdAt,actor:raw.actor,...revisionFields(raw),operationId:raw.operationId??null,completeness};
      for (const key of provenanceFields) if (Object.hasOwn(raw,key)) metadata[key]=raw[key];
      const existing=first('SELECT id FROM project_revisions WHERE project=? AND id=?',projectId,raw.id);
      if(existing) {
        const old=getRevision(raw.id),{state:oldState,components,...oldMetadata}=old;
        if(!equal(oldMetadata,metadata)||!equal(oldState,state))throw projectError(409,'import_collision','An imported ID already identifies different data.',{revisionId:raw.id});
        continue;
      }
      // Imports preserve historical validation status. They do not assert that an
      // old accepted design passes today's geometry/permit rules.
      if (hasProjectSource(state)) validate(state,null,{kind:'project.source_imported',parentRevisionIds:raw.parentRevisionIds});
      const document={...metadata,components:storeComponents(state)};
      sql.exec('INSERT INTO project_revisions(project,id,document) VALUES(?,?,?)',projectId,raw.id,canonical(document));imported++;
    }
    for(const branch of op.branches) {
      required(branch.name,'branch name');getRevision(branch.headRevisionId,{includeState:false});
      const old=head(branch.name);
      if(old&&old!==branch.headRevisionId)throw projectError(409,'branch_conflict','Import cannot overwrite an existing branch.',{branch:branch.name,currentHeadRevisionId:old});
      if(!old) {
        checkWriter(branch.name,op.actor);
        sql.exec('INSERT INTO project_branches VALUES(?,?,?)',projectId,branch.name,branch.headRevisionId);
      }
    }
    emit('project.history_imported',op.operationId,op.actor,null,null,null,{importedRevisions:imported});
    return {projectId,importedRevisions:imported,branches:listBranches()};
  });}
  function receipt(operationId) {
    const row=first('SELECT result FROM project_operations WHERE project=? AND id=?',projectId,required(operationId,'operation ID'));
    if(!row) throw missing('Operation receipt'); return JSON.parse(row.result);
  }
  const renovation = createProjectRenovation({sql,projectId,operation,emit,now});
  const permits = createProjectPermits({sql,projectId,transaction,operation,emit,now,first,rows,missing,getRevision,getRenovation:renovation.getRenovation});
  return {projectId,...renovation,...permits,commonBase,allowsBranchWrite,validateCommitCandidate,extensionDefinitions:extensions.definitions,supportedEditTypes:[...handlers.keys()],initializeProject,createCheckpoint,listCheckpoints,getCheckpoint,evaluateInitialState,createEditEvaluator,evaluateEdits,applyEdits,createProposal,updateBoards,
    ...(handlers.get('move_furniture')===furnitureEditTypes.move_furniture && {applyRoomEdit}),
    listProposals:proposals.listProposals,getProposal:proposals.getProposal,commentProposal,declineProposal,
    relatedDecisions:proposals.relatedDecisions,listDecisions:proposals.listDecisions,getDecision:proposals.getDecision,recordForkDecision:proposals.recordForkDecision,
    branchChanges:sync.branchChanges,branchSnapshot:sync.branchSnapshot,getRevision,listBranches,defaultBranch,createBranch,deleteBranch,revisionNeighbors,branchTree,commit,history,compare,
    prepareMerge:withDecisions(prepareMerge),getMergePlan:withDecisions(getMergePlan),resolveMerge:withDecisions(resolveMerge),
    commitMerge,revert,events,importHistory,receipt,hydrate};
}
