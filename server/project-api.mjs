import { projectNavigation } from './hosted-request.mjs';
import { acceptsRequestOrigin } from './request-origin.mjs';
import {forkProposalToolName} from './design-request-tools.mjs';
import {logPerformance} from './performance-log.mjs';
import {evaluateProject,queryRevision} from './spatial-tools.mjs';
import {roomEditContext} from './room-edit-context.mjs';
import {roomEdit} from './room-edits.mjs';
import {isRoomEditTool,roomEditsEnabled} from './room-edit-tools.mjs';
import {evaluateLayouts} from './layout-tools.mjs';
import {presentComparison} from './comparison-mcp.mjs';
import {roomContextSchema,renderSchema} from './public-schemas.mjs';
import {validPermitGroup} from '../shared/permit-history.mjs';
import {finishRangeSnapshot} from '../shared/finish-range-data.mjs';
import {hasProjectSource} from '../shared/project.mjs';
import {isReviewerCopyId,isReviewerSubject} from '../shared/reviewer.mjs';
import { DesignError } from '../shared/design.mjs';
import { sourceWorkingTools } from './source-tools.mjs';
import { measureGeometryTool } from './measure-geometry.mjs';
import { findModelObjectsTool } from './model-object-tools.mjs';
import { projectBoardTools } from './project-board-tools.mjs';
import { projectToolsForEditTypes, roomContextTool, semanticEditTools, workflowTools, workingEditSchema, storeToolMethods, getProjectDocumentation, projectSchema } from './project-docs.mjs';

const fail = (status, code, message, details = {}) => { throw new DesignError(status, code, message, details); };
export function privateCacheHeaders(etag) {
  return {ETag:etag,'Cache-Control':'private, no-cache',Vary:'Authorization, Cookie'};
}
export function matchesEntity(request,etag) {
  const conditional=request.headers.get('If-None-Match');
  return Boolean(conditional && (conditional.trim()==='*' || conditional.split(',').some(value=>value.trim().replace(/^W\//,'')===etag)));
}

export const jsonResponse = (value, status = 200, headers = {}) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store', ...headers } });

// The host supplies cryptographic token verification (issuer, signature,
// expiry/nbf). This adapter then enforces resource audience, project membership
// and scopes; it never decodes an unverified JWT or trusts request actor fields.
export function createBearerProjectAuthorizer({ verifyToken, projectId, resource, resourceMetadataUrl, includeWriteAccess = false }) {
  if (typeof verifyToken !== 'function' || typeof projectId !== 'string' || !projectId || typeof resource !== 'string' || !resource) throw new TypeError('Bearer authorization requires token verification, project and resource.');
  const metadata = resourceMetadataUrl && new URL(resourceMetadataUrl);
  if (metadata && (metadata.protocol !== 'https:' || metadata.hash)) throw new TypeError('Resource metadata must use an HTTPS URL without a fragment.');
  const challenge = `Bearer${metadata ? ' resource_metadata="' + metadata.href + '"' : ''}`;
  function unauthorized() {
    const error = new DesignError(401, 'invalid_token', 'A valid bearer token for this project resource is required.');
    error.headers = { 'WWW-Authenticate': challenge };
    throw error;
  }
  return async (request, context) => {
    if (context.projectId !== projectId) fail(403, 'project_forbidden', 'This token verifier does not authorize that project.');
    const match = /^Bearer ([^\s,]+)$/i.exec(request.headers.get('Authorization') ?? '');
    if (!match) unauthorized();
    let claims;
    try { claims = await verifyToken(match[1]); } catch { unauthorized(); }
    if (!claims || typeof claims.sub !== 'string' || !claims.sub || !(typeof claims.aud === 'string' ? claims.aud === resource : Array.isArray(claims.aud) && claims.aud.includes(resource))) unauthorized();
    if (!Array.isArray(claims.projects) || !claims.projects.includes(projectId)) fail(403, 'project_forbidden', 'Token does not grant project membership.');
    const scopes = new Set(typeof claims.scope === 'string' ? claims.scope.split(/\s+/) : []);
    const requiredScope = context.action === 'write' ? 'turnkey:write' : 'turnkey:read';
    if (!scopes.has(requiredScope)) fail(403, 'insufficient_scope', 'Token lacks ' + requiredScope + '.', { requiredScope });
    const actor = { id: claims.sub, ...(typeof claims.iss === 'string' ? { issuer: claims.iss } : {}) };
    if (!includeWriteAccess) return { actor };
    const canWrite = scopes.has('turnkey:write');
    if (canWrite && isReviewerSubject(actor.id)) {
      if (!isReviewerCopyId(claims.reviewerCopyId)) unauthorized();
      return {actor,canWrite,reviewerCopyId:claims.reviewerCopyId};
    }
    return { actor, canWrite, ...(canWrite && claims.canManageHomes === true && {canManageHomes:true}),
      ...(canWrite && claims.canManageProjectMembers === true && {canManageProjectMembers:true}),
      ...(canWrite && claims.canManageSharing === true && {canManageSharing:true}) };
  };
}

export function createProjectResourceMetadata({ resource, authorizationServers, resourceName = 'Turnkey project' }) {
  if (!Array.isArray(authorizationServers) || !authorizationServers.length) throw new TypeError('Do not advertise OAuth without a configured authorization server.');
  for (const url of [resource, ...authorizationServers]) {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash || parsed.search) throw new TypeError('OAuth resource and issuer URLs must use HTTPS without credentials, query or fragment.');
  }
  return { resource, authorization_servers: [...authorizationServers], resource_name: resourceName,
    scopes_supported: ['turnkey:read', 'turnkey:write'], bearer_methods_supported: ['header'] };
}

export const projectErrorHeaders = error => [401,403].includes(error?.status) && typeof error.headers?.['WWW-Authenticate'] === 'string' ? { 'WWW-Authenticate': error.headers['WWW-Authenticate'] } : {};

function topicForError(code) {
  if (code.includes('extension')) return 'extensions';
  if (code.includes('permit')) return 'permit_history';
  if (code.includes('work_history') || code.includes('consent')) return 'work_history';
  if (code.includes('renovation')) return 'renovation';
  if (code === 'branch_conflict' || code === 'operation_reused') return 'branches';
  if (code === 'source_build_required') return 'source_authoring';
  if (code.includes('cursor')) return 'branch_sync';
  if (code.includes('opening') || code.includes('window')) return 'wall_openings';
  if (code.includes('edit') || code.includes('dependency')) return 'edits';
  if (code.includes('checkpoint')) return 'checkpoints';
  if (code.includes('proposal') || code.includes('decision')) return 'proposals';
  if (code.includes('merge') || code.includes('conflict')) return 'merges';
  return 'validation';
}

export function projectError(error) {
  const known = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599;
  const code = known && typeof error.code === 'string' ? error.code : 'internal_error';
  return { status: known ? error.status : 500, error: { code, message: code === 'source_build_required'
      ? error.message+' Read get_model_documentation with revisionId to check editPath. If supported, use open_working_copy, edit_working_model or edit_working_files, preview_working_copy and review_working_copy before commit_working_copy.'
      : known ? error.message : 'The project operation failed.',
    details: known ? error.details ?? {} : {}, schemaVersion: 1,
    documentationTopic: known && typeof error.details?.documentationTopic === 'string' && error.details.documentationTopic !== 'project-history'
      ? error.details.documentationTopic : topicForError(code) } };
}

// Validate the supported JSON Schema vocabulary used by tool arguments. Domain
// values (including complete project state) are validated by the project store.
export function validateToolArguments(value, schema, path = '') {
  const invalid = message => fail(400, 'invalid_arguments', message, { path });
  if (Object.hasOwn(schema,'const') && value !== schema.const) invalid('Unexpected value.');
  if (schema.enum && !schema.enum.includes(value)) invalid('Expected one of: ' + schema.enum.join(', '));
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('Expected an object.');
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) fail(400, 'invalid_arguments', 'Missing required field: ' + key, { path: path + '/' + key });
    for (const key of Object.keys(value)) {
      if (['__proto__', 'prototype', 'constructor'].includes(key)) invalid('Reserved property name.');
      const field = schema.properties && Object.hasOwn(schema.properties,key) ? schema.properties[key] : undefined;
      if (field) validateToolArguments(value[key], field, path + '/' + key);
      else if (schema.additionalProperties === false) fail(400, 'invalid_arguments', 'Unknown field: ' + key, { path: path + '/' + key });
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') validateToolArguments(value[key], schema.additionalProperties, path + '/' + key);
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value)) invalid('Expected an array.');
    if (schema.minItems !== undefined && value.length < schema.minItems) invalid('Too few items.');
    if (schema.uniqueItems && new Set(value).size !== value.length) invalid('Items must be unique.');
    if (schema.maxItems !== undefined && value.length > schema.maxItems) invalid('Too many items.');
    value.forEach((item, i) => validateToolArguments(item, schema.items ?? {}, path + '/' + i));
  } else if (schema.type === 'string') {
    if (typeof value !== 'string' || (schema.minLength && value.trim().length < schema.minLength) || (schema.maxLength && value.length > schema.maxLength)) invalid('Invalid string length or type.');
    const forbidden = schema.format === 'source-text' ? /\u0000/ :
      schema.format === 'multiline' ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/;
    if (forbidden.test(value)) invalid('Control characters are not supported.');
  } else if (schema.type === 'integer' || schema.type === 'number') {
    if (!Number.isFinite(value) || (schema.type === 'integer' && !Number.isInteger(value)) || value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity)) invalid('Invalid numeric value.');
  } else if (schema.type === 'boolean' && typeof value !== 'boolean') invalid('Expected a boolean.');
}

export const maximumJsonRequestBytes = 2 * 1024 * 1024;

export async function readJsonRequest(request, maxBytes = maximumJsonRequestBytes) {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') fail(415, 'unsupported_media_type', 'Send application/json.');
  if (Number(request.headers.get('content-length')) > maxBytes) fail(413, 'request_too_large', 'Request exceeds the size limit.');
  const chunks = []; let size = 0;
  if (request.body) for await (const chunk of request.body) {
    size += chunk.byteLength;
    if (size > maxBytes) fail(413, 'request_too_large', 'Request exceeds the size limit.');
    chunks.push(chunk);
  }
  try { return JSON.parse(await new Blob(chunks).text()); }
  catch { fail(400, 'invalid_json', 'Send one valid JSON object.'); }
}

export function editorIdentity(actor) {
  const subject = typeof actor === 'string' ? actor : actor?.id ?? actor?.subject;
  return typeof subject === 'string' ? JSON.stringify([actor?.issuer ?? actor?.iss ?? null,subject]) : null;
}

export function roomPreviewTool(custom = false) {
  const preview = {...roomContextTool,name:'render_room',description:'Inspect an image of the room at an exact saved revision.'};
  if (!custom) {
    preview.outputSchema = renderSchema;
    const {inputSchema} = preview;
    preview.inputSchema = {...inputSchema,properties:{...inputSchema.properties,
      cameraPreset:{...projectSchema.$defs.RoomPreview.properties.cameraPreset,description:'Default floor-plan. Isometric schematics show typed geometry from opposite level-relative directions.'},
      frameRevisionId:{...inputSchema.properties.revisionId,description:'Fit the camera to this same room at an exact reference revision. Reuse this ID and preset to compare images at the same position and scale.'},
    }};
    preview.description += ' Returns a 640 × 480 PNG of the typed model. Choose an isometric preset for a spatial schematic with furniture bounds.';
  }
  return preview;
}

export function createProjectService({ store, authorize, roomContext, roomEditProjects, renderRoom, geometryAssets, boardTools = {}, workflows, workHistory, sourceAuthoring, layoutEditor, logEdits = false, capabilities = {}, tools: adapters = [], allowedOrigins = [] }) {
  if (!store || typeof store.projectId !== 'string') throw new TypeError('A project-bound store is required.');
  const editTypes = store.supportedEditTypes ?? [];
  const nativeModel = editTypes.includes('add_window');
  const historyTools = new Set(['get_work_history_sharing','set_work_history_sharing','estimate_duration']);
  const supportsRoomEdits = roomEditsEnabled(roomEditProjects,store.projectId) && editTypes.includes('move_furniture') &&
    ['getRevision','listBranches','relatedDecisions','createEditEvaluator','applyRoomEdit'].every(method=>typeof store[method]==='function');
  const enabled = projectToolsForEditTypes(editTypes).filter(tool =>
    (supportsRoomEdits || !isRoomEditTool(tool.name)) &&
    (workHistory || !historyTools.has(tool.name)) && (!storeToolMethods[tool.name] || typeof store[storeToolMethods[tool.name]] === 'function'));
  if (workHistory?.projectId !== undefined && workHistory.projectId !== store.projectId) throw new TypeError('Work history belongs to a different project.');
  if (workflows && workflows.projectId !== store.projectId) throw new TypeError('Workflow store belongs to a different project.');
  const optional = semanticEditTools(store);
  if (typeof store.getRevision === 'function') optional.push(findModelObjectsTool(store, geometryAssets), measureGeometryTool(store, geometryAssets));
  if (sourceAuthoring) {
    if (sourceAuthoring.projectId!==store.projectId) throw new TypeError('Source authoring belongs to another project.');
    optional.push(...sourceWorkingTools(sourceAuthoring,workingEditSchema));
  }
  if (workflows) optional.push(...workflowTools(workflows));
  if (typeof store.updateBoards === 'function') {
    optional.push(...projectBoardTools(store,{...boardTools,preparePinSave:sourceAuthoring?.preparePinSave}));
  }
  const adapterNames = new Set(adapters.map(tool => tool.name));
  if (renderRoom || nativeModel) optional.push(roomPreviewTool(Boolean(renderRoom)));
  const descriptors = [...enabled, ...(roomContext || nativeModel ? [{...roomContextTool,...(!roomContext && {outputSchema:roomContextSchema})}] : []),
    ...optional.filter(tool => !adapterNames.has(tool.name)), ...adapters];
  const names = new Set();
  for (const descriptor of descriptors) {
    if (names.has(descriptor.name)) throw new TypeError('Duplicate project tool: ' + descriptor.name);
    names.add(descriptor.name);
  }
  const publicTools = () => descriptors.map(({name,description,inputSchema,outputSchema,annotations,_meta}) => ({
    name,description,annotations,...(_meta && {_meta}),...(outputSchema && {outputSchema}),inputSchema:{...inputSchema,properties:{...inputSchema.properties,
      projectId:{...inputSchema.properties.projectId,const:store.projectId}}},
  }));
  const documented = (value, definition) => ({ $schema: `/api/projects/${encodeURIComponent(store.projectId)}/schemas/project-v1.json#/$defs/${definition}`, ...value });
  async function authenticate(request, action = 'read', tool = 'discovery') {
    if (!acceptsRequestOrigin(request, allowedOrigins) &&
        !(action === 'read' && tool === 'source_preview' && projectNavigation(request)))
      fail(403, 'forbidden_origin', 'This origin is not authorized.');
    const identity = typeof authorize === 'function' && await authorize(request, { projectId: store.projectId, action, tool });
    if (!identity || typeof identity !== 'object' || Array.isArray(identity)) fail(401, 'unauthorized', 'Authenticate with project access.');
    if (action === 'write' && (identity.actor === undefined || identity.actor === null)) fail(403, 'actor_required', 'An authenticated actor is required for changes.');
    return { ...identity, request, projectId: store.projectId };
  }
  async function editIdentity(request, tool = 'apply_project_edits') {
    try {
      return await authenticate(request,'write',tool);
    } catch (error) {
      if (error.status !== 401 && error.status !== 403) throw error;
    }
  }
  // Measure only authorized saves in hosted coordinators. Local services can
  // use stdout as a transport and stay quiet by default.
  async function measureSave(operation, input, run) {
    if (!logEdits) return run();
    const started = performance.now();
    let outcome = 'success';
    try {
      const result=await run();
      if (operation==='apply_room_edit' && !result.saved) outcome='unchanged';
      return result;
    } catch (error) {
      const status = error?.status;
      if (status === 409) outcome = 'conflict';
      else if (Number.isInteger(status) && status >= 400 && status < 500) outcome = 'rejected';
      else outcome = 'error';
      throw error;
    } finally {
      const editCount = Array.isArray(input?.edits) ? Math.min(100, input.edits.length) : null;
      logPerformance('project_edit', started, {operation, outcome, editCount});
    }
  }
  async function execute(name, argumentsOrReader, request) {
    // Previously cached tool names go through the same decision schema and
    // authorization as newly discovered tools, never a second merge path.
    name = name === 'commit_merge' ? 'accept_proposal' : forkProposalToolName(name);
    const descriptor = descriptors.find(tool => tool.name === name);
    // Authenticate even unknown tools so project discovery is never public.
    const context = await authenticate(request, descriptor?.mutates ? 'write' : 'read', name);
    if (descriptor?.mutates && request.headers.has('X-Turnkey-Editor')) {
      let expected;
      try {expected = decodeURIComponent(request.headers.get('X-Turnkey-Editor'));}
      catch {fail(400,'invalid_editor','Invalid editor identity encoding.');}
      if (expected !== editorIdentity(context.actor)) fail(409,'editor_changed','This pending edit belongs to a different authenticated editor.');
    }
    if (!descriptor) fail(404, 'unsupported_tool', 'This project does not support that tool.');
    // HTTP supplies a reader so the tool's scope is checked before consuming its body.
    const args = typeof argumentsOrReader === 'function' ? await argumentsOrReader() : argumentsOrReader;
    validateToolArguments(args, descriptor.inputSchema);
    if (args.projectId !== store.projectId) fail(404, 'project_not_found', 'Project was not found.');
    // Check the installed variant before applying any edits. Stores without
    // a declared type list and custom adapters handle their own validation.
    function validateEdits(edits,variants,prefix) {
      if (variants) edits.forEach((edit, index) => {
        const path = prefix + '/edits/' + index;
        const variant = variants.find(op => op.properties.type.const === edit.type);
        if (!variant) fail(400, 'unsupported_edit', 'Unknown project edit type.', {type:edit.type, path:path+'/type'});
        validateToolArguments(edit, variant, path);
      });
    }
    if (name === 'apply_project_edits' || (name === 'evaluate_project_edits' && args.edits) || (name === 'edit_working_model' && !adapterNames.has(name))) {
      validateEdits(args.edits,descriptor.inputSchema.properties.edits.items.oneOf,'');
    }
    if (name==='evaluate_room_edit' || name==='apply_room_edit') {
      const variants=descriptor.inputSchema.properties.actions.items.oneOf;
      args.actions.forEach((action,index)=>{
        const path='/actions/'+index;
        const variant=variants.find(item=>item.properties.type.const===action.type);
        if (!variant) fail(400,'invalid_arguments','Unknown room action.',{path:path+'/type'});
        validateToolArguments(action,variant,path);
      });
    }
    if (name === 'evaluate_layouts') {
      const variants = descriptor.inputSchema.properties.candidates.items.properties.edits.items.oneOf;
      args.candidates.forEach(({edits}, index) => validateEdits(edits,variants,'/candidates/'+index));
    }
    if (name === 'query_geometry' || name === 'evaluate_project_edits' || name === 'evaluate_layouts') {
      const variants = descriptor.inputSchema.properties.queries.items.oneOf;
      args.queries?.forEach((query,index)=>{
        const path='/queries/'+index;
        const schema=variants.find(item=>item.properties.type.const===query.type);
        if (!schema) fail(400,'invalid_arguments','Unknown spatial query.',{path:path+'/type'});
        validateToolArguments(query,schema,path);
        if (query.type==='wall_runs' && query.topMm<=query.bottomMm)
          fail(400,'invalid_arguments','topMm must exceed bottomMm.',{path});
      });
    }
    const { projectId: _project, ...input } = args;
    if (descriptor.mutates) input.actor = context.actor;
    switch (name) {
      case 'get_room_edit_context': {
        const writer=await editIdentity(request, input.workingCopyId ? 'edit_working_model' : 'apply_room_edit');
        return roomEditContext(store,input,{actor:context.actor,writer:writer?.actor,sourceAuthoring,geometryAssets,names});
      }
      case 'evaluate_room_edit':
      case 'apply_room_edit': {
        const save=name==='apply_room_edit';
        // A response preference must never change the persisted operation or
        // make an identical retry with a different presentation conflict.
        delete input.receiptOnly;
        // Both responses include the current room, so require read access before committing.
        const reader=save ? await authenticate(request,'read','get_room_edit_context') : context;
        const writer=save ? context : await editIdentity(request,'apply_room_edit');
        const result=save
          ? await measureSave(name,{edits:input.actions},()=>roomEdit(store,input,context.actor,true))
          : roomEdit(store,input,context.actor,false);
        // This describes the original operation. A retry can return an earlier
        // save. The refreshed packet flags that revision as stale separately.
        const displayMode=result.saved ? 'saved' : !save && result.status==='pass' ? 'preview' : 'unchanged';
        try {
          const {branch,roomId,baseRevisionId}=input;
          const packet=await roomEditContext(store,{branch,roomId,revisionId:result.revisionId??baseRevisionId},
            {actor:reader.actor,writer:writer?.actor,sourceAuthoring,geometryAssets,names});
          return {...result,displayMode,context:packet};
        } catch (error) {
          // A failed refresh must never hide an already committed operation.
          if (!result.saved) throw error;
          return {...result,displayMode,contextUnavailable:true};
        }
      }
      case 'get_project_session': {
        const writeIdentity = await editIdentity(request);
        const actor = writeIdentity?.actor ?? context.actor;
        return {projectId:store.projectId,editorId:editorIdentity(actor),canEdit:Boolean(writeIdentity)};
      }
      case 'get_model_documentation': {
        const result = getProjectDocumentation({ projectId: store.projectId, topic: args.topic, tools: publicTools(),
          capabilities:{...capabilities,editTypes,extensionDefinitions:store.extensionDefinitions ?? [],sourceAuthoring:Boolean(sourceAuthoring)} });
        if (!result) fail(404, 'unknown_topic', 'Read get_model_documentation without a topic for this project’s available topics and tools.');
        if (input.revisionId !== undefined) {
          const revision = store.getRevision(input.revisionId,{includeState:true,kinds:['source','importProvenance','model']});
          result.revisionId = revision.id;
          result.editPath = 'unavailable';
          if (revision.state && (!revision.completeness || revision.completeness==='complete')) {
            if (hasProjectSource(revision.state)) {
              const repositoryId = geometryAssets?.sourceRepository?.id;
              const {source} = revision.state;
              if (sourceAuthoring && (!source || !repositoryId || source.repositoryId===repositoryId)) result.editPath = 'working_copy';
            } else if (revision.state.model && names.has('apply_project_edits')) result.editPath = 'typed';
          }
          if (revision.state?.source?.build?.runtimeDigest) result.savedRuntimeDigest = revision.state.source.build.runtimeDigest;
        }
        return result;
      }
      case 'get_project_revision': return documented(store.getRevision(input.revisionId, { includeState: true }), 'ProjectRevision');
      case 'list_project_history': return store.history(input);
      case 'list_branches': {
        const writer = input.includeAccess && await editIdentity(request);
        const defaultBranch = store.defaultBranch?.() ?? 'main';
        const branches = store.listBranches({includeCompleteness:true,...(input.includeComparison?{includeComparison:true}:{})});
        const result = {schemaVersion:1,projectId:store.projectId,branches,defaultBranch};
        if (input.includeAccess) {
          // An advisory check only. Each mutation still authorizes the current actor and head.
          const canEdit = branch => Boolean(writer) && (store.allowsBranchWrite?.(branch,writer.actor) ?? true);
          result.canEditDefault = canEdit(defaultBranch);
          result.branches = branches.map(row => ({...row,canEdit:canEdit(row.name)}));
        }
        return result;
      }
      case 'get_branch_tree': return store.branchTree(input);
      case 'get_revision_neighbors': return store.revisionNeighbors(input);
      case 'delete_branch': return store.deleteBranch(input);
      case 'create_branch': return store.createBranch(input);
      case 'create_design_checkpoint': return documented(store.createCheckpoint(input),'DesignCheckpoint');
      case 'get_permit_history': return input.caseId === undefined ? {cases:store.listPermitCases()} : store.getPermitCase(input.caseId);
      case 'record_permit_event': {
        const receipt = store.recordPermitEvent(input);
        await workHistory?.schedule();
        return receipt;
      }
      case 'get_work_history_sharing':
      case 'set_work_history_sharing':
      case 'estimate_duration': {
        const {actor} = context;
        const subject = typeof actor === 'string' ? actor : actor?.id ?? actor?.subject;
        if (typeof subject !== 'string' || !subject) fail(401,'invalid_actor','Sign in to access work history.');
        if (name === 'get_work_history_sharing') {
          const settings = await workHistory.status(subject);
          const canManage = settings.canManage && Boolean(await editIdentity(request,'set_work_history_sharing'));
          return {...settings,canManage};
        }
        if (name === 'estimate_duration') {
          if (input.caseId !== undefined) {
            if (Object.keys(input).length !== 1) fail(400,'invalid_arguments','Supply either caseId alone or the public permit categories.',{documentationTopic:'work_history'});
            const {permit,status,firstResponse} = store.getPermitCase(input.caseId);
            if (!firstResponse || firstResponse.observed || status === 'withdrawn')
              fail(409,'permit_not_pending','A remaining-time estimate requires confirmed intake and an outstanding first response.');
            // Keep all case identifiers, dates, notes and links inside this project.
            const {jurisdiction,permitType,pathway} = permit;
            return workHistory.estimate(subject,{jurisdiction,permitType,pathway,elapsedDays:firstResponse.days});
          }
          if (!validPermitGroup(input)) fail(400,'invalid_arguments','Use public lowercase slugs for jurisdiction, permitType and pathway.',{documentationTopic:'work_history'});
          return workHistory.estimate(subject,input);
        }
        const {expectedVersion,enabled,operationId} = input;
        return workHistory.configure(subject,{expectedVersion,enabled,operationId});
      }
      case 'show_finish_ranges': return finishRangeSnapshot(store.getRenovation());
      case 'get_renovation': {
        const canEdit = names.has('save_renovation') && Boolean(await editIdentity(request,'save_renovation'));
        return {...store.getRenovation(),canEdit};
      }
      case 'save_renovation':
      case 'replace_renovation': return {...store.saveRenovation(input),canEdit:true};
      case 'preview_site_update': return store.previewSiteUpdate(input);
      case 'record_site_update': return store.recordSiteUpdate(input);
      case 'list_design_checkpoints': return documented({schemaVersion:1,projectId:store.projectId,checkpoints:store.listCheckpoints()},'CheckpointList');
      case 'get_design_checkpoint': return documented(store.getCheckpoint(input.checkpointId),'DesignCheckpoint');
      case 'get_branch_snapshot': return documented({schemaVersion:1,...store.branchSnapshot(input)},'BranchSnapshot');
      case 'get_branch_changes': return documented({schemaVersion:1,...store.branchChanges(input)},'BranchChanges');
      case 'query_geometry': return queryRevision(store,input);
      case 'evaluate_project_edits': return evaluateProject(store,input,context.actor,boardTools);
      case 'evaluate_layouts': return evaluateLayouts(store,input,context.actor);
      case 'apply_project_edits': return measureSave(name, input, () => documented({schemaVersion:1,...store.applyEdits(input)},'EditReceipt'));
      case 'compare_revisions': {
        // The workspace's GET /diff only needs the original field changes.
        if (request.method==='GET') return store.compare(input);
        return store.compare(input,(diff,a,b)=>presentComparison(diff,a,b,args,request));
      }
      case 'commit_changes': return store.commit(input);
      case 'prepare_merge': return documented(sourceAuthoring ? await sourceAuthoring.prepareMerge(input,context) : store.prepareMerge(input), 'MergePlan');
      case 'get_merge_plan': return documented(store.getMergePlan(input.planId), 'MergePlan');
      case 'resolve_merge_conflicts': return documented(sourceAuthoring ? await sourceAuthoring.prepareMerge(input,context,true) : store.resolveMerge(input), 'MergePlan');
      case 'list_proposals': return {proposals:store.listProposals()};
      case 'get_proposal': return store.getProposal(input.planId);
      case 'comment_proposal': return store.commentProposal(input);
      case 'accept_proposal': return store.commitMerge(input);
      case 'decline_proposal': return store.declineProposal(input);
      case 'list_decisions': return {decisions:store.listDecisions(input)};
      case 'get_decision': return store.getDecision(input.decisionId);
      case 'revert_revision': return sourceAuthoring ? sourceAuthoring.restore(input,context) : store.revert(input);
      case 'list_project_events': return store.events(input);
      case 'get_operation_receipt': return store.receipt(input.operationId);
      case 'get_room_context': {
        const revision = store.getRevision(input.revisionId, {includeState:true});
        const includeDecisions = room => {
          if (!store.relatedDecisions) return room;
          const roomIds = [input.roomId];
          // A direct edit may have moved an item since its last decision.
          const objectIds = ['walls','openings','meshes','furniture','finishes','constraints','sourceObjects']
            .flatMap(key=>Array.isArray(room[key]) ? room[key].map(row=>row.id) : []);
          return {...room,relatedDecisions:store.relatedDecisions({roomIds,wideRoomIds:roomIds,objectIds})};
        };
        if (roomContext) return includeDecisions(await roomContext({revision,roomId:input.roomId},context));
        const {getModelRoomContext} = await import('../shared/project-model.mjs');
        const {roomSourceObjects} = await import('./room-source-objects.mjs');
        return documented(includeDecisions({...getModelRoomContext(revision.state,input.roomId),
          ...await roomSourceObjects(revision.state,input.roomId,geometryAssets,{
            revisionId:revision.id,canAuthor:Boolean(sourceAuthoring) && revision.completeness!=='source-only'}),
          schemaVersion:1,projectId:store.projectId,revisionId:revision.id,roomId:input.roomId}),'RoomContext');
      }
      case 'render_room': {
        if (descriptor.execute) return descriptor.execute(input,context);
        const revision = store.getRevision(input.revisionId, {includeState:true});
        const render = renderRoom ?? (await import('./room-preview.mjs')).renderRoomPlan;
        const renderInput = {revision,roomId:input.roomId};
        if (!renderRoom) renderInput.geometryAssets = geometryAssets;
        if (input.cameraPreset) renderInput.cameraPreset = input.cameraPreset;
        if (input.frameRevisionId) {
          renderInput.frameRevision = input.frameRevisionId===revision.id ? revision : store.getRevision(input.frameRevisionId,{includeState:true});
        }
        const result = await render(renderInput,context);
        return documented({...result,schemaVersion:1,projectId:store.projectId,revisionId:revision.id,roomId:input.roomId},'RoomPreview');
      }
      case 'get_project_job': return documented(await descriptor.execute(input,context),'ProjectJob');
      case 'request_room_model_update': return documented(await descriptor.execute(input,context),'JobReceipt');
      default: {
        const result = await descriptor.execute(input,context);
        return editTypes.includes(name) && !adapterNames.has(name)
          ? documented({schemaVersion:1,...result},'EditReceipt') : result;
      }
    }
  }
  // The website's furniture editor shares authorization and the store with the
  // tools. It isn't a tool itself, so MCP and HTTP callers can't select it.
  // Every action needs write access, including the catalog of placeable items.
  async function editLayout(request, action, input) {
    const context = await authenticate(request, 'write', 'edit_layout');
    if (!layoutEditor) fail(404, 'unsupported_tool', 'This project does not support layout editing.');
    if (action === 'save') return measureSave('layout_save', input, () => layoutEditor(action, input, context));
    return layoutEditor(action, input, context);
  }
  async function boardSnapshot(request, input) {
    // Authorize before revealing a branch, revision, or even a cache hit.
    await authenticate(request, 'read', 'get_board_snapshot');
    validateToolArguments(input, {type:'object',properties:{roomId:projectSchema.$defs.identifier,branch:{type:'string',minLength:1,maxLength:1024},revisionId:{type:'string',minLength:1,maxLength:1024}},additionalProperties:false});
    if (Object.hasOwn(input,'branch') === Object.hasOwn(input,'revisionId')) fail(400,'snapshot_selector','Supply exactly one explicit branch or revisionId.');
    let revisionId=input.revisionId;
    const branch=input.branch??null;
    if(branch!==null) {
      // Resolve a mutable branch once. Everything after this point uses the
      // immutable revision, even if a concurrent writer advances that branch.
      revisionId=store.listBranches().find(item=>item.name===branch)?.headRevisionId;
      if(!revisionId) fail(404,'not_found','Project branch was not found.');
    }
    store.getRevision(revisionId,{includeState:false});
    const etag='"board-v1:'+encodeURIComponent(JSON.stringify([store.projectId,branch,revisionId,input.roomId??null]))+'"';
    const headers=privateCacheHeaders(etag);
    if(matchesEntity(request,etag)) return new Response(null,{status:304,headers});
    const revision=store.getRevision(revisionId,{includeState:true});
    let boards=revision.state.boards??null;
    if (input.roomId !== undefined) {
      const {projectBoardSnapshot} = await import('../shared/project-board.mjs');
      boards = projectBoardSnapshot(boards,input.roomId);
    }
    return jsonResponse({projectId:store.projectId,branch,revisionId,...(input.roomId ? {roomId:input.roomId} : {}),boards},200,headers);
  }
  return { projectId: store.projectId, authenticate, execute, editLayout, boardSnapshot, workflows, listTools: publicTools, schema: projectSchema,
    comparisonApp:names.has('compare_revisions'),
    roomEditApp:names.has('evaluate_room_edit') || names.has('apply_room_edit'),
    permitHistory:names.has('record_permit_event'),permitEstimates:names.has('estimate_duration'),
    renovationApp:names.has('show_finish_ranges') || names.has('preview_site_update') || names.has('record_site_update') };
}

export { createProjectWorkflows } from './project-workflows.mjs';

export const isProjectRoute = path => path === '/api/projects' || path.startsWith('/api/projects/');

export async function handleProjectRequest(request, service) {
  try {
    const url = new URL(request.url);
    let parts;
    try { parts = url.pathname.split('/').map(decodeURIComponent); }
    catch { fail(400, 'invalid_path', 'Invalid URL encoding.'); }
    if (parts[1] !== 'api' || parts[2] !== 'projects' || parts[3] !== service.projectId) {
      await service.authenticate(request);
      fail(404, 'project_not_found', 'Project was not found.');
    }
    const route = parts.slice(4);
    const query = Object.fromEntries(url.searchParams);
    if (query.limit !== undefined) query.limit = Number(query.limit);
    if (route[0] === 'events' && query.cursor !== undefined) query.cursor = Number(query.cursor);
    let tool; let pathArgs = {};
    const key = request.method + ' ' + route.join('/');
    if (key === 'POST callbacks/runner' && service.workflows?.runnerEnabled) return jsonResponse(await service.workflows.receiveWebhook(request),202);
    if (key === 'POST callbacks/provider' && service.workflows?.runnerEnabled) return jsonResponse(await service.workflows.receiveCompletion(request),202);
    if (key === 'GET board-snapshot') {
      if([...url.searchParams.keys()].some(name=>url.searchParams.getAll(name).length!==1)) {await service.authenticate(request);fail(400,'snapshot_selector','Snapshot selectors must not be repeated.');}
      return await service.boardSnapshot(request,query);
    }
    if (key === 'GET ' || key === 'GET documentation') tool = 'get_model_documentation';
    else if (key === 'GET schemas/project-v1.json') { await service.authenticate(request); return jsonResponse(service.schema); }
    else if (key === 'GET session') tool = 'get_project_session';
    else if (key === 'GET renovation') tool = 'get_renovation';
    else if (key === 'POST renovation') tool = 'replace_renovation';
    else if (key === 'GET branches') {
      tool = 'list_branches';
      for (const field of ['includeComparison','includeAccess']) {
        if (query[field] === 'true' || query[field] === 'false') query[field] = query[field] === 'true';
      }
    }
    else if (key === 'GET branch-tree') tool = 'get_branch_tree';
    else if (key === 'POST branches/delete') tool = 'delete_branch';
    else if (request.method === 'GET' && route.length === 3 && route[0] === 'revisions' && route[2] === 'neighbors') { tool = 'get_revision_neighbors'; pathArgs.revisionId = route[1]; }
    else if (key === 'POST branches') tool = 'create_branch';
    else if (key === 'POST jobs/model-updates') tool = 'request_room_model_update';
    else if (request.method === 'GET' && route.length === 2 && route[0] === 'jobs') {tool = 'get_project_job';pathArgs.jobId = route[1];}
    else if (request.method === 'GET' && route.length === 3 && route[0] === 'events' && route[2] === 'deliveries') {tool = 'get_event_deliveries';pathArgs.eventId = route[1];}
    else if (key === 'POST setup') tool = 'initialize_project';
    else if (key === 'POST edits') tool = 'apply_project_edits';
    else if (key === 'GET checkpoints') tool = 'list_design_checkpoints';
    else if (key === 'POST checkpoints') tool = 'create_design_checkpoint';
    else if (request.method === 'GET' && route.length === 2 && route[0] === 'checkpoints') { tool = 'get_design_checkpoint'; pathArgs.checkpointId = route[1]; }
    else if (request.method === 'GET' && route.length === 3 && route[0] === 'branches') {
      if (route[2] === 'snapshot') tool = 'get_branch_snapshot';
      if (route[2] === 'changes') {
        tool = 'get_branch_changes';
        if (query.includePatch === 'true' || query.includePatch === 'false') query.includePatch = query.includePatch === 'true';
      }
      pathArgs.branch = route[1];
    }
    else if (key === 'GET history') tool = 'list_project_history';
    else if (key === 'GET diff') tool = 'compare_revisions';
    else if (key === 'GET events') tool = 'list_project_events';
    else if (key === 'POST commits') tool = 'commit_changes';
    else if (key === 'POST reverts') tool = 'revert_revision';
    else if (key === 'GET proposals') tool = 'list_proposals';
    else if (key === 'GET decisions') tool = 'list_decisions';
    else if (request.method === 'GET' && route.length === 2 && route[0] === 'proposals') { tool = 'get_proposal'; pathArgs.planId = route[1]; }
    else if (request.method === 'GET' && route.length === 2 && route[0] === 'decisions') { tool = 'get_decision'; pathArgs.decisionId = route[1]; }
    else if (key === 'POST merge-plans') tool = 'prepare_merge';
    else if (request.method === 'POST' && route.length === 2 && route[0] === 'tools') tool = route[1];
    else if (request.method === 'GET' && route.length === 2 && route[0] === 'revisions') { tool = 'get_project_revision'; pathArgs.revisionId = route[1]; }
    else if (request.method === 'GET' && route.length === 2 && route[0] === 'operations') { tool = 'get_operation_receipt'; pathArgs.operationId = route[1]; }
    else if (request.method === 'GET' && route.length === 3 && route[0] === 'rooms' && route[2] === 'context') { tool = 'get_room_context'; pathArgs.roomId = route[1]; }
    else if (request.method === 'GET' && route.length === 3 && route[0] === 'rooms' && route[2] === 'preview') { tool = 'render_room'; pathArgs.roomId = route[1]; }
    else if (route[0] === 'merge-plans' && route[1]) {
      pathArgs.planId = route[1];
      if (request.method === 'GET' && route.length === 2) tool = 'get_merge_plan';
      else if (request.method === 'POST' && route.length === 3 && route[2] === 'resolutions') tool = 'resolve_merge_conflicts';
      else if (request.method === 'POST' && route.length === 3 && route[2] === 'commit') tool = 'accept_proposal';
      else if (request.method === 'POST' && route.length === 3 && route[2] === 'decline') tool = 'decline_proposal';
      else if (request.method === 'POST' && route.length === 3 && route[2] === 'comments') tool = 'comment_proposal';
    }
    if (!tool) { await service.authenticate(request); fail(404, 'route_not_found', 'Project route was not found.'); }
    const result = await service.execute(tool, async () => {
      const args = request.method === 'POST' ? await readJsonRequest(request) : query;
      if (!args || typeof args !== 'object' || Array.isArray(args)) fail(400, 'invalid_arguments', 'Expected an object.');
      if (args.projectId !== undefined && args.projectId !== service.projectId) fail(400, 'project_mismatch', 'Body project ID disagrees with URL.');
      for (const [key, value] of Object.entries(pathArgs)) if (args[key] !== undefined && args[key] !== value) fail(400, 'path_mismatch', 'Body disagrees with path field: ' + key);
      return { ...args, ...pathArgs, projectId: service.projectId };
    }, request);
    if (tool==='get_branch_changes' && request.method==='GET') {
      // Each page covers an immutable cursor range. Hash the selectors as cursors
      // can contain long project, branch and revision names.
      const identity=JSON.stringify(['changes-v1',service.projectId,pathArgs.branch,query.cursor,query.limit??null,
        query.includePatch??false,result.nextCursor,result.hasMore]);
      const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(identity)));
      const etag='"'+Array.from(digest,byte=>byte.toString(16).padStart(2,'0')).join('')+'"';
      const headers=privateCacheHeaders(etag);
      if(matchesEntity(request,etag)) return new Response(null,{status:304,headers});
      return jsonResponse(result,200,headers);
    }
    return jsonResponse(result);
  } catch (error) {
    const result = projectError(error);
    return jsonResponse({ error: result.error }, result.status, projectErrorHeaders(error));
  }
}
