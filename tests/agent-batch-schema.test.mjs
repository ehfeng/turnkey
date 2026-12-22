import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {nodeDesignStorage} from '../server/design-plugin.mjs';
import {createProjectService, handleProjectRequest} from '../server/project-api.mjs';
import {handleProjectMcpRequest} from '../server/project-mcp.mjs';
import {createProjectStore} from '../server/project-store.mjs';
import {setupArguments} from './fixtures/native-home.mjs';

const projectId = 'orchard-loft';
const actor = {id:'orchard-editor'};
const headers = {'Content-Type':'application/json', Accept:'application/json, text/event-stream'};
function client(store, options = {}) {
  const service = createProjectService({store, authorize:() => ({actor}), ...options});
  async function rpc(method, params) {
    const request = new Request('https://orchard.example/mcp', {method:'POST', headers,
      body:JSON.stringify({jsonrpc:'2.0', id:1, method, params})});
    const response = await handleProjectMcpRequest(request, service);
    assert.equal(response.status, 200);
    return (await response.json()).result;
  }
  return {
    service,
    list:async () => (await rpc('tools/list', {})).tools,
    call:async (name, args, errorCode) => {
      const result = await rpc('tools/call', {name, arguments:{projectId, ...args}});
      assert.equal(result.isError, Boolean(errorCode), JSON.stringify(result.structuredContent.error));
      if (errorCode) assert.equal(result.structuredContent.error.code, errorCode);
      return result.structuredContent;
    },
  };
}

test('native and working-copy batches describe each built-in edit with standalone schemas', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createProjectStore({projectId, ...nodeDesignStorage(db)});
  const {call, list} = client(store, {sourceAuthoring:{projectId}});
  const tools = await list();
  const schemas = [];
  for (const name of ['apply_project_edits','edit_working_model']) {
    const {inputSchema} = tools.find(tool => tool.name === name);
    const doc = await call('get_model_documentation', {topic:'tool/'+name});
    assert.deepEqual(doc.inputSchema, inputSchema);
    assert.doesNotMatch(JSON.stringify(inputSchema), /"\$ref"/);
    const {oneOf} = inputSchema.properties.edits.items;
    assert.deepEqual(oneOf.map(op => op.properties.type.const).sort(), [...store.supportedEditTypes].sort());
    for (const op of oneOf) {
      assert.ok(op.description);
      assert.ok(op.required.includes('type'));
      assert.equal(op.additionalProperties, false);
      assert.ok(!op.properties.branch && !op.properties.operationId);
    }
    schemas.push(Object.fromEntries(oneOf.map(op => [op.properties.type.const, op])));
  }
  assert.deepEqual(schemas[0], schemas[1]);
  assert.ok(schemas[0].add_room.required.includes('polygonMm'));
  assert.ok(schemas[0].add_catalog_asset.required.includes('heightMm'));
  assert.deepEqual(schemas[0].add_door.properties.faceSide.enum, ['left','right']);
  assert.ok(!tools.some(tool => Object.hasOwn(schemas[0],tool.name)));
});

test('batch validation respects installed types, rejects bad fields before writing and preserves custom handlers', async () => {
  const writes = [];
  const store = {projectId, supportedEditTypes:['move_furniture','shade_panel'],
    applyEdits:input => { writes.push(input); return {revisionId:'next'}; }};
  const {call, list} = client(store);
  const batch = 'apply_project_edits';
  const {oneOf} = (await list()).find(tool => tool.name === batch).inputSchema.properties.edits.items;
  assert.deepEqual(oneOf.map(op => op.properties.type.const), store.supportedEditTypes);
  const base = {branch:'main',baseRevisionId:'original',operationId:'mixed'};
  const panel = {type:'shade_panel', panelId:'skylight', opacity:0.42};
  const move = {type:'move_furniture', id:'bench', pose:{xMm:510}};
  for (const [edit, path, code] of [
    [{type:'remove_wall',id:'wall'}, '/edits/1/type','unsupported_edit'],
    [{type:move.type,id:move.id}, '/edits/1/pose','invalid_arguments'],
    [{...move, pose:{wrong:3}}, '/edits/1/pose/wrong','invalid_arguments'],
    [{...move, pose:{xMm:'510'}}, '/edits/1/pose/xMm','invalid_arguments'],
    [{...move, operationId:'nested'}, '/edits/1/operationId','invalid_arguments'],
  ]) {
    const {error} = await call(batch, {...base,edits:[panel,edit]}, code);
    assert.equal(error.details.path, path);
  }
  assert.deepEqual(writes, []);
  await call(batch, {...base, edits:[panel,move]});
  assert.deepEqual(writes, [{...base, edits:[panel,move], actor}]);
});

test('a cached single edit, the batch tool and HTTP share one operation receipt', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createProjectStore({projectId, ...nodeDesignStorage(db)});
  const {state} = setupArguments('plan', {roomId:'woodshop', levelId:'terrace'});
  const {revisionId} = store.initializeProject({actor,operationId:'initial',state:{...state,boards:{},viewer:{}}});
  const {service, call} = client(store);
  const base = {branch:'main',baseRevisionId:revisionId,operationId:'raise-wall',message:'Raise ceiling'};
  const wall = {id:'woodshop-wall-2', heightMm:2900};
  const first = await call('resize_wall', {...base,...wall});
  const batch = {...base,edits:[{type:'resize_wall',...wall}]};
  assert.deepEqual(await call('apply_project_edits', batch), first);
  const response = await handleProjectRequest(new Request('https://orchard.example/api/projects/'+projectId+'/edits',
    {method:'POST',headers,body:JSON.stringify(batch)}),service);
  assert.deepEqual(await response.json(), first);
  await call('apply_project_edits', {...base,edits:[{type:'resize_wall',...wall,heightMm:3000}]}, 'operation_reused');
  assert.equal(store.events().events.filter(event => event.type === 'project.revision_committed').length, 1);
});
