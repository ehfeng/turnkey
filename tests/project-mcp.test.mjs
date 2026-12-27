import pkg from '../package.json' with {type:'json'};
import {catalogMetadata} from '../server/mcp-catalog.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createProjectService, handleProjectRequest } from '../server/project-api.mjs';
import { handleProjectMcpRequest } from '../server/project-mcp.mjs';
import { DesignError } from '../shared/design.mjs';
import { DatabaseSync } from 'node:sqlite';
import { createProjectStore } from '../server/project-store.mjs';

function fixture() {
  const calls = [];
  const store = { projectId: 'cabin', listBranches: () => [{ name: 'main', headRevisionId: 'r1' }],
    revert: args => { calls.push(args); if (args.expectedHeadRevisionId !== 'r1') throw new DesignError(409, 'branch_conflict', 'Branch moved.', { currentHeadRevisionId: 'r1' }); return { projectId: 'cabin', branch: args.branch, headRevisionId: 'r2' }; } };
  const service = createProjectService({ store, authorize: (request, { action }) => {
    const token = request.headers.get('Authorization');
    if (!['Bearer reader', 'Bearer editor'].includes(token)) return null;
    if (action === 'write' && token !== 'Bearer editor') throw new DesignError(403, 'forbidden', 'Read-only member.');
    return { actor: 'user-from-auth' };
  } });
  return { service, calls };
}
function rpc(method, params = {}, extra = {}) {
  const { id = 'request-1', token = 'editor', headers = {} } = extra;
  return new Request('https://cabin.example/api/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer ' + token, 'MCP-Protocol-Version': '2025-06-18', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', ...(id === undefined || id === false ? {} : { id }), method, params }) });
}

test('real stateless MCP handshake, notifications, tool discovery and documentation', async () => {
  const { service } = fixture();
  const initialized = await handleProjectMcpRequest(rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test-agent', version: '1' } }), service);
  assert.equal(initialized.status, 200);
  const handshake = await initialized.json();
  assert.equal(handshake.result.serverInfo.version,pkg.version);
  assert.equal(handshake.result.protocolVersion, '2025-06-18');
  assert.deepEqual(handshake.result.capabilities, { tools: {} });
  assert.equal(initialized.headers.get('Mcp-Session-Id'), null);
  assert.equal((await handleProjectMcpRequest(rpc('notifications/initialized', {}, { id: false }), service)).status, 202);
  const list = await (await handleProjectMcpRequest(rpc('tools/list'), service)).json();
  const meta = list.result._meta['turnkey.place/catalog'];
  assert.equal(meta.version,pkg.version);
  assert.equal(meta.producer,'coordinator');
  assert.equal(meta.scope,'project');
  assert.equal(meta.toolCount,list.result.tools.length);
  assert.match(meta.fingerprint,/^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(await catalogMetadata([...list.result.tools].reverse()),list.result._meta);
  const changed = structuredClone(list.result.tools);
  changed[0].inputSchema.properties.newArgument = {type:'boolean'};
  assert.notEqual((await catalogMetadata(changed))['turnkey.place/catalog'].fingerprint,meta.fingerprint);
  const names = list.result.tools.map(tool => tool.name);
  const documentationTool = list.result.tools.find(tool=>tool.name==='get_model_documentation');
  const discoveredProject = documentationTool.inputSchema.properties.projectId.const;
  assert.equal(discoveredProject,'cabin');
  for (const name of ['get_model_documentation', 'list_branches', 'get_project_revision', 'prepare_merge', 'resolve_merge_conflicts', 'accept_proposal', 'revert_revision']) assert.ok(names.includes(name));
  assert.ok(!names.includes('import_history'));
  assert.ok(!names.includes('add_window'));
  const callDocs = async topic => (await (await handleProjectMcpRequest(rpc('tools/call', {
    name:'get_model_documentation',arguments:{projectId:discoveredProject,topic}
  }),service)).json()).result.structuredContent;
  const index = await callDocs();
  assert.equal(index.coordinatorVersion,pkg.version);
  assert.match(index.discovery,/refresh/);
  for (const name of ['jobs','webhooks','source_authoring','fork_proposals','design_requests']) assert.ok(!index.topics.includes(name));
  assert.equal((await callDocs('tool/add_window')).error.code,'unknown_topic');
  assert.deepEqual((await callDocs('wall_openings')).tools,[]);
  const documentation = await (await handleProjectMcpRequest(rpc('tools/call', { name: 'get_model_documentation', arguments: { projectId: discoveredProject, topic: 'coordinates' } }), service)).json();
  assert.equal(documentation.result.isError, false);
  assert.match(documentation.result.structuredContent.text, /millimeters/);
  const preview = await (await handleProjectMcpRequest(rpc('tools/call', { name: 'get_model_documentation',
    arguments: { projectId: discoveredProject, topic: 'local_preview' } }), service)).json();
  for (const tool of ['turnkey_preview_state','turnkey_preview_apply','turnkey_preview_undo']) {
    assert.ok(preview.result.structuredContent.text.includes(tool));
    assert.ok(!names.includes(tool), 'A remote MCP server cannot access the browser draft.');
  }
  assert.deepEqual(JSON.parse(documentation.result.content[0].text), documentation.result.structuredContent);
});

test('HTTP and MCP mutation calls share actor, arguments, result and conflicts', async () => {
  const { service, calls } = fixture();
  const args = { branch: 'main', expectedHeadRevisionId: 'r1', operationId: 'same-retry', revisionId:'earlier' };
  const http = await handleProjectRequest(new Request('https://cabin.example/api/projects/cabin/reverts', { method: 'POST', headers: { Authorization: 'Bearer editor', 'Content-Type': 'application/json' }, body: JSON.stringify(args) }), service);
  const mcp = await (await handleProjectMcpRequest(rpc('tools/call', { name: 'revert_revision', arguments: { projectId: 'cabin', ...args } }), service)).json();
  assert.deepEqual(await http.json(), mcp.result.structuredContent);
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(calls[0].actor, 'user-from-auth');
  const stale = await (await handleProjectMcpRequest(rpc('tools/call', { name: 'revert_revision', arguments: { projectId: 'cabin', ...args, expectedHeadRevisionId: 'stale' } }), service)).json();
  assert.equal(stale.result.isError, true);
  assert.equal(stale.result.structuredContent.error.code, 'branch_conflict');
  assert.equal(stale.result.structuredContent.error.details.currentHeadRevisionId, 'r1');
});

test('MCP rejects unauthenticated discovery, read-only writes and foreign origins', async () => {
  const { service, calls } = fixture();
  assert.equal((await handleProjectMcpRequest(rpc('tools/list', {}, { token: 'none' }), service)).status, 401);
  assert.equal((await handleProjectMcpRequest(rpc('tools/list', {}, { headers: { Origin: 'https://evil.example' } }), service)).status, 403);
  assert.equal((await handleProjectMcpRequest(rpc('tools/call', { name: 'revert_revision', arguments: {} }, { token: 'reader' }), service)).status, 403);
  assert.deepEqual(calls, []);
});

test('protocol and HTTP negotiation are explicit; server stream and batches are unsupported', async () => {
  const { service } = fixture();
  const get = await handleProjectMcpRequest(new Request('https://cabin.example/api/mcp', { headers: { Authorization: 'Bearer editor' } }), service);
  assert.equal(get.status, 405);
  assert.equal(get.headers.get('Allow'), 'POST');
  assert.equal((await handleProjectMcpRequest(rpc('tools/list', {}, { headers: { Accept: 'application/json' } }), service)).status, 406);
  assert.equal((await handleProjectMcpRequest(rpc('tools/list', {}, { headers: { Accept: 'application/json, text/event-stream;q=0' } }), service)).status, 406);
  assert.equal((await handleProjectMcpRequest(rpc('tools/list', {}, { headers: { 'MCP-Protocol-Version': 'unsupported' } }), service)).status, 400);
  assert.equal((await handleProjectMcpRequest(rpc('tools/list', {}, { headers: { 'Content-Type': 'text/plain' } }), service)).status, 415);
  const batch = new Request('https://cabin.example/api/mcp', { method: 'POST', headers: rpc('ping').headers, body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }]) });
  assert.equal((await handleProjectMcpRequest(batch, service)).status, 400);
  const negotiated = await (await handleProjectMcpRequest(rpc('initialize', { protocolVersion: '2099-01-01', capabilities: {}, clientInfo: { name: 'future', version: '1' } }), service)).json();
  assert.equal(negotiated.result.protocolVersion, '2025-06-18');
});

test('notifications cannot execute writes and invalid envelopes get JSON-RPC errors', async () => {
  const { service, calls } = fixture();
  assert.equal((await handleProjectMcpRequest(rpc('tools/call', { name: 'revert_revision', arguments: {} }, { id: false }), service)).status, 202);
  assert.deepEqual(calls, []);
  const missing = await (await handleProjectMcpRequest(rpc('does/not/exist'), service)).json();
  assert.equal(missing.error.code, -32601);
  const params = await (await handleProjectMcpRequest(rpc('tools/call', []), service)).json();
  assert.equal(params.error.code, -32602);
  const invalid = new Request('https://cabin.example/api/mcp', { method: 'POST', headers: rpc('ping').headers, body: '{' });
  assert.equal((await (await handleProjectMcpRequest(invalid, service)).json()).error.code, -32700);
  const spoof = await (await handleProjectMcpRequest(rpc('tools/call', { name: 'revert_revision', arguments: { projectId: 'cabin', branch: 'main', expectedHeadRevisionId: 'r1', operationId: 'o1', actor: 'owner', revisionId:'earlier' } }), service)).json();
  assert.equal(spoof.result.isError, true);
  assert.equal(spoof.result.structuredContent.error.code, 'invalid_arguments');
});

test('agent discovers, branches, edits, resolves a real SQLite merge and retries publication', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    let nextId = 0;
    const store = createProjectStore({ projectId: 'cabin', makeId: () => `generated-${++nextId}`,
      sql: { exec: (query, ...args) => db.prepare(query).all(...args) }, transaction(fn) { db.exec('BEGIN'); try { const result = fn(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; } } });
    const sha = 'a'.repeat(40);
    const state = { repository: { commit: sha }, design: { schemaVersion: 1, geometryRevision: sha, instances: [] }, boards: { schemaVersion: 1, floorPlans: [], pins: [{ id: 'lamp', title: 'Original', role:'inspiration', sourceUrl:'https://example.org/lamp', notes:'Original' }], memberships: [] }, viewer: { packageRevision: 'fixture-v1' } };
    store.importHistory({ operationId: 'seed', actor: 'importer', revisions: [{ id: 'root', parentRevisionIds: [], createdAt: '2026-01-01T00:00:00Z', actor: null, state, completeness: 'complete' }], branches: [{ name: 'main', headRevisionId: 'root' }] });
    const service = createProjectService({ store, authorize: () => ({ actor: 'trusted-owner' }) });
    const call = async (name, args = {}) => {
      const response = await handleProjectMcpRequest(rpc('tools/call', { name, arguments: { projectId: 'cabin', ...args } }), service);
      const envelope = await response.json();
      assert.equal(response.status, 200);
      assert.equal(envelope.result.isError, false, JSON.stringify(envelope));
      return envelope.result.structuredContent;
    };
    // A complete legacy import supports board changes but lacks a typed model.
    assert.equal((await call('get_model_documentation',{revisionId:'root'})).editPath,'unavailable');
    await call('create_branch', { name: 'option', fromRevisionId: 'root', operationId: 'branch' });
    const edit = (branch,notes) => call('edit_pin_notes', {branch,baseRevisionId:'root',operationId:branch+'-edit',
      roomId:'inbox',pinId:'lamp',notes});
    const target = await edit('main','Main lamp');
    const source = await edit('option','Alternative lamp');
    const plan = await call('prepare_merge', { sourceBranch: 'option', targetBranch: 'main', expectedSourceHeadRevisionId: source.headRevisionId, expectedTargetHeadRevisionId: target.headRevisionId, operationId: 'prepare' });
    assert.equal(plan.conflicts.length, 1);
    const resolved = await call('resolve_merge_conflicts', { planId: plan.id, resolutions: { [plan.conflicts[0].id]: { choice: 'source' } }, operationId: 'resolve' });
    assert.equal(resolved.validation.valid, true);
    const merged = await call('accept_proposal', { planId: resolved.id, operationId: 'merge', summary: 'Accept the revised option' });
    assert.deepEqual(await call('accept_proposal', { planId: resolved.id, operationId: 'merge', summary: 'Accept the revised option' }), merged);
    assert.deepEqual(await call('get_operation_receipt', { operationId: 'merge' }), merged);
    const revision = await call('get_project_revision', { revisionId: merged.headRevisionId });
    assert.deepEqual(revision.parentRevisionIds, [target.headRevisionId, source.headRevisionId]);
    assert.equal(revision.state.boards.pins[0].notes, 'Alternative lamp');
    const events = store.events({cursor:0,limit:200});
    assert.equal(events.events.filter(event => event.type === 'project.merged').length, 1);
    assert.ok(Number.isInteger(events.nextCursor));
  } finally { db.close(); }
});

test('MCP only recommends a working copy for compatible source repositories', async () => {
  const projectId='cabin', sourceAuthoring={projectId};
  const runtimeDigest='a'.repeat(64);
  const store={projectId,getRevision(id,options) {
    assert.equal(options.includeState,true);
    assert.deepEqual(options.kinds.toSorted(),['importProvenance','model','source']);
    return {id,completeness:'complete',state:{source:{repositoryId:'original',commit:'b'.repeat(40),build:{runtimeDigest}}}};
  }};
  for (const [id,expected] of [['original','working_copy'],['replacement','unavailable'],[undefined,'working_copy']]) {
    const service=createProjectService({store,sourceAuthoring,authorize:()=>({actor:'editor'}),
      geometryAssets:id ? {sourceRepository:{id}} : undefined});
    const request=rpc('tools/call',{name:'get_model_documentation',arguments:{projectId,revisionId:'saved'}});
    const {result}=await (await handleProjectMcpRequest(request,service)).json();
    assert.equal(result.isError,false);
    assert.equal(result.structuredContent.editPath,expected);
    assert.equal(result.structuredContent.savedRuntimeDigest,runtimeDigest);
  }
});

test('MCP advertises and applies the door and cutaway fields documented by the coordinator', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const store = createProjectStore({projectId:'cabin', sql:{exec:(query,...args)=>db.prepare(query).all(...args)},
      transaction(fn) { db.exec('BEGIN'); try { const result=fn(); db.exec('COMMIT'); return result; }
        catch(error) { db.exec('ROLLBACK'); throw error; } }});
    const state = {boards:{schemaVersion:1,floorPlans:[],pins:[],memberships:[]},viewer:{version:'fixture'}, design:{schemaVersion:1,geometryRevision:'studio',instances:[]},
      model:{schemaVersion:1,levels:[{id:'loft',name:'Loft',elevationMm:0}],
        rooms:[{id:'study',name:'Study',levelId:'loft',polygonMm:[[0,0],[3600,0],[3600,3000],[0,3000]]}],
        walls:[{id:'back',roomIds:['study'],startMm:[0,3000],endMm:[3600,3000],heightMm:2500,thicknessMm:120}],openings:[]}};
    store.importHistory({operationId:'seed',actor:'importer',revisions:[{id:'root',parentRevisionIds:[],
      createdAt:'2026-01-01T00:00:00Z',actor:null,state,completeness:'complete'}],branches:[{name:'main',headRevisionId:'root'}]});
    const service=createProjectService({store,authorize:()=>({actor:'editor'})});
    async function call(name,args) {
      const response=await handleProjectMcpRequest(rpc('tools/call',{name,arguments:{projectId:'cabin',...args}}),service);
      const {result}=await response.json();
      assert.equal(result.isError,false,JSON.stringify(result));
      return result.structuredContent;
    }
    const {result:{tools}}=await (await handleProjectMcpRequest(rpc('tools/list'),service)).json();
    const docs=await call('get_model_documentation',{topic:'wall_openings',revisionId:'root'});
    assert.equal(docs.editPath,'typed');
    const response = await handleProjectRequest(new Request('https://cabin.example/api/projects/cabin/documentation?topic=wall_openings&revisionId=root'),service);
    assert.deepEqual(await response.json(),docs);
    for(const name of ['add_door','edit_opening']) {
      assert.ok(!tools.some(tool=>tool.name===name));
      const batch=tools.find(tool=>tool.name==='apply_project_edits').inputSchema;
      const schema=batch.properties.edits.items.oneOf.find(op=>op.properties.type.const===name);
      assert.deepEqual((await call('get_model_documentation',{topic:'tool/apply_project_edits'})).inputSchema,batch);
      assert.deepEqual(docs.tools.find(t=>t.name==='apply_project_edits').operations.find(op=>op.properties.type.const===name),schema);
      assert.deepEqual(schema.properties.faceSide.enum,['left','right']);
      if(name==='add_door') assert.equal(schema.properties.doorType.const,'inline-sliding');
      else assert.deepEqual(schema.properties.doorType.enum,['inline-sliding',null]);
    }
    const edits = tools.find(tool => tool.name === 'apply_project_edits').inputSchema.properties.edits.items.oneOf;
    const editProperties = type => edits.find(edit => edit.properties.type.const === type).properties;
    for (const type of ['add_wall','resize_wall']) {
      assert.deepEqual(editProperties(type).classification.enum, ['interior','exterior','auto']);
    }
    for (const type of ['add_room','set_room_footprint']) {
      assert.equal(editProperties(type).outdoor.type, 'boolean');
    }
    const wallDocs = await call('get_model_documentation',{topic:'walls',revisionId:'root'});
    assert.match(wallDocs.text, /classification.*outdoor/);
    const added=await call('apply_project_edits',{branch:'main',baseRevisionId:'root',operationId:'add',
      edits:[{type:'add_door',id:'wardrobe',wallId:'back',offsetMm:300,widthMm:1800,heightMm:2100,sillMm:0,doorType:'inline-sliding'}]});
    const edited=await call('apply_project_edits',{branch:'main',baseRevisionId:added.revisionId,operationId:'flip',
      edits:[{type:'edit_opening',id:'wardrobe',faceSide:'left'}]});
    const classified = await call('apply_project_edits',{branch:'main',baseRevisionId:edited.revisionId,operationId:'cutaway',
      edits:[{type:'resize_wall',id:'back',classification:'exterior'},
        {type:'set_room_footprint',id:'study',polygonMm:state.model.rooms[0].polygonMm,outdoor:true}]});
    const revision=await call('get_project_revision',{revisionId:classified.revisionId});
    assert.deepEqual(revision.state.model.walls[0], {...state.model.walls[0],classification:'exterior'});
    assert.deepEqual(revision.state.model.rooms[0], {...state.model.rooms[0],outdoor:true});
    assert.equal(revision.state.model.openings[0].doorType,'inline-sliding');
    assert.equal(revision.state.model.openings[0].faceSide,'left');
  } finally { db.close(); }
});
