import {designEditTypes} from '../shared/design-changes.mjs';
import {projectError} from '../shared/project.mjs';
import {isReviewerCopyId,isReviewerSubject} from '../shared/reviewer.mjs';
import {mapleHouseInputs} from './maple-house.mjs';
import {createProjectService} from './project-api.mjs';
import {handleProjectMcpRequest} from './project-mcp.mjs';
import {createProjectStore} from './project-store.mjs';

const seedOwner = 'turnkey:reviewer-seed';
const maxWrites = 32, maxEdits = 10, maxBytes = 8192;
const editTypes = [...designEditTypes,'add_room','add_catalog_asset'];
const reads = new Set(['list_branches','get_project_revision','list_project_history','get_model_documentation',
  'find_model_objects','measure_geometry','get_room_context','render_room','compare_revisions','get_operation_receipt']);
const writes = new Set(['create_branch','apply_project_edits']);
const topics = ['model','rooms','walls','wall_openings','measurements','coordinates','revisions','branches','edits','validation'];
const limits = 'Each reviewer copy allows '+maxWrites+' writes of up to '+maxBytes+' bytes each. Use a unique operationId and reuse it for identical retries.';
const instructions = 'Maple House is an isolated sample. Use list_branches with includeAccess. Main is read-only. '+
  'Use create_branch from the main head, then apply_project_edits on your alternative with its baseRevisionId and up to '+maxEdits+
  ' geometry or furniture edits. No merges, uploads or publishing. '+limits;

// Only model inputs are needed for a copy. Keep the entire initialization
// synchronous and atomic, without uploading the PNG or provisioning a home.
function seed(store) {
  const {setup,nook,window} = mapleHouseInputs();
  const actor = {id:seedOwner}, branch = setup.branch;
  const initial = store.initializeProject({actor,branch,operationId:setup.operationId,
    state:{...setup.state,boards:{},viewer:{},catalog:{schemaVersion:1,assets:[]}}});
  const room = store.applyEdits({actor,branch,baseRevisionId:initial.revisionId,...nook});
  return store.applyEdits({actor,branch,baseRevisionId:room.revisionId,...window}).revisionId;
}

function sampleStore(storage, projectId) {
  const {sql} = storage;
  const transaction = fn=>storage.transactionSync(fn);
  const store = createProjectStore({projectId,sql,transaction,mainOwner:seedOwner});
  const main = store.listBranches().find(row=>row.name==='main')?.headRevisionId ?? transaction(()=>seed(store));

  // Check the quota immediately before each synchronous store call. Count
  // successful reviewer operations only, excluding the current ID so that
  // the final accepted write can still be replayed.
  function checkWrite(input) {
    const [row] = sql.exec(`SELECT count(*) AS n FROM project_operations
      WHERE project=? AND id<>? AND json_extract(request,'$.input.actor.id')<>?`, projectId,input.operationId,seedOwner);
    if (row.n >= maxWrites) throw projectError(429,'sample_limit',limits);
  }
  return {...store,supportedEditTypes:editTypes,
    createBranch(input) {
      if (input.fromRevisionId !== main || input.name === 'main')
        throw projectError(403,'protected_branch','Create an alternative from the main head.');
      checkWrite(input);
      return store.createBranch(input);
    },
    applyEdits(input) {
      if (input.branch === 'main') throw projectError(403,'protected_branch','Main is read-only. Create an alternative first.');
      if (input.edits.length > maxEdits) throw projectError(400,'invalid_edit','Supply at most '+maxEdits+' edits.');
      checkWrite(input);
      return store.applyEdits(input);
    },
  };
}

function sampleTool(tool) {
  if (tool.name==='create_branch') return {...tool,description:tool.description+' On a reviewer copy, branch only from the main head. '+limits};
  if (tool.name!=='apply_project_edits') return tool;
  const {inputSchema} = tool, {properties} = inputSchema;
  return {...tool,description:'Save up to '+maxEdits+' geometry or furniture edits on an editable branch. On reviewer copies, main is read-only. '+limits,
    inputSchema:{...inputSchema,properties:{...properties,edits:{...properties.edits,maxItems:maxEdits}}}};
}

function sampleDocumentation(doc, tools) {
  // Copies have no public HTTP project routes. Fetch schemas via tool/<name>.
  delete doc.schemaUrl;
  if (!doc.topic) return {...doc,introduction:instructions,topics,
    tools:tools.map(({name,description})=>({name,description})),
    capabilities:{...doc.capabilities,temporary:true,protectedBranches:['main'],maxWrites,maxEdits,maxBytes}};
  if (doc.topic.startsWith('tool/')) {
    const tool = tools.find(t=>t.name===doc.name);
    if (tool) return {...doc,description:tool.description,inputSchema:tool.inputSchema};
  }
  if (!topics.includes(doc.topic)) throw projectError(404,'unknown_topic','Check the sample’s documentation index.');
  if (['branches','edits'].includes(doc.topic)) doc.text = instructions;
  if (doc.topic==='rooms') doc.text = 'Use find_model_objects for room and level IDs. Pass a roomId and revisionId to get_room_context or render_room to inspect a saved room.';
  if (doc.topic==='measurements') doc.text = 'Use measure_geometry with IDs and types from find_model_objects at the same revision. For floor areas select each room once with faces ["floor"] and unit "m".';
  if (doc.topic==='wall_openings') doc.text = 'Use get_room_context to find wall and opening IDs. On an alternative, apply one of these operations with apply_project_edits in millimeters.';
  return doc;
}

// The caller authenticates the grant and supplies only its isolated SQLite
// storage. Use the same allowlist for discovery, documentation and execution,
// including calls by name from clients with cached, broader tool catalogs.
export function serveReviewerCopy(request,{storage,projectId,actorId}) {
  if (!isReviewerCopyId(projectId) || !isReviewerSubject(actorId)) throw Error('Invalid sample identity.');
  const store = sampleStore(storage,projectId);
  const service = createProjectService({store,authorize:()=>({actor:{id:actorId}})});
  const tools = service.listTools().filter(t=>t.annotations?.readOnlyHint ? reads.has(t.name) : writes.has(t.name)).map(sampleTool);
  return handleProjectMcpRequest(request,{
    instructions,authenticate:service.authenticate,listTools:()=>tools,
    async execute(name,args,req) {
      if (!tools.some(t=>t.name===name)) throw projectError(404,'unsupported_tool','This tool is unavailable in the sample.');
      if (writes.has(name) && new TextEncoder().encode(JSON.stringify(args)).length > maxBytes)
        throw projectError(413,'request_too_large',limits);
      const result = await service.execute(name,args,req);
      return name==='get_model_documentation' ? sampleDocumentation(result,tools) : result;
    },
  });
}
