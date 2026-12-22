import assert from 'node:assert/strict';
import test from 'node:test';
import {connectRpc, homeApp, origin} from './fixtures/home-app.mjs';
import {pngBase64, setupArguments} from './fixtures/native-home.mjs';

async function call(rpc, name, args = {}) {
  const response = await rpc('tools/call', {name, arguments:args});
  assert.equal(response.status, 200, name);
  const {result} = await response.json();
  assert.equal(result.isError, false, JSON.stringify(result.structuredContent?.error));
  return result.structuredContent;
}

// Setup has no revision message. Save two edits afterward so the history
// example exercises its two-item limit and returns two distinct notes.
async function mapleHouse(rpc) {
  const {projectId} = await call(rpc, 'create_home', {name:'Maple House', slug:'maple', requestId:'maple'});
  const asset = await call(rpc, 'upload_project_image', {projectId, imageBase64:pngBase64});
  const setup = setupArguments(asset.id, {roomId:'maple-study', levelId:'maple-entry'});
  const initial = await call(rpc, 'initialize_project', {projectId, ...setup});
  const save = (baseRevisionId, operationId, message, edit) => call(rpc, 'apply_project_edits',
    {projectId, branch:'main', baseRevisionId, operationId, message, edits:[edit]});
  const room = await save(initial.revisionId, 'add-nook', 'Add a reading nook', {
    type:'add_room', id:'maple-nook', name:'Reading nook', levelId:'maple-entry', originMm:[4000,0],
    polygonMm:[[4000,0],[6000,0],[6000,3000],[4000,3000]],
  });
  const window = await save(room.revisionId, 'add-window', 'Add a study window', {
    type:'add_window', id:'maple-window', wallId:'maple-study-wall-0',
    offsetMm:500, widthMm:1000, heightMm:900, sillMm:800,
  });
  return {projectId, previous:room.revisionId, head:window.revisionId};
}

test('ChatGPT review workflows use the account MCP catalog and saved Maple House design', async t => {
  const {request, login, settle, env} = homeApp(t);
  const cookie = await login('reviewer');
  const fixture = await mapleHouse(await connectRpc(request, cookie));
  await settle();

  // Include the optional design and rendering tools in the annotation check.
  env.DESIGN_REQUEST_PROJECTS = [fixture.projectId];
  env.BROWSER = {};
  const rpc = await connectRpc(request, cookie);
  const {tools} = (await (await rpc('tools/list')).json()).result;
  const catalog = new Map(tools.map(tool => [tool.name,tool.annotations]));
  assert.ok(catalog.has('publish_design'));
  assert.ok(catalog.has('render_view'));
  for (const tool of tools) {
    for (const key of ['readOnlyHint','destructiveHint','openWorldHint'])
      assert.equal(typeof tool.annotations?.[key], 'boolean', tool.name + '.' + key);
  }
  const read = (name, args) => {
    assert.equal(catalog.get(name)?.readOnlyHint, true, name);
    return call(rpc, name, args);
  };

  const {homes} = await read('list_homes');
  assert.deepEqual(homes, [{projectId:fixture.projectId, name:'Maple House', slug:'maple', url:origin+'/maple'}]);
  const {projectId} = homes[0];
  const {branches} = await read('list_branches', {projectId, includeAccess:true});
  const main = branches.find(branch => branch.name === 'main');
  assert.equal(main.canEdit, true);
  assert.equal(main.headRevisionId, fixture.head);

  const revision = {projectId, revisionId:main.headRevisionId};
  const {items:levels} = await read('find_model_objects', {...revision, type:'level'});
  const {items:rooms} = await read('find_model_objects', {...revision, type:'room'});
  const floor = room => levels.find(level => level.id === room.levelId).name;
  assert.deepEqual(rooms.map(room => [floor(room),room.name]).sort(), [['Entry','Reading nook'],['Entry','Study']]);

  const targets = rooms.map(({id}) => ({type:'room', id, faces:['floor']}));
  const measurement = await read('measure_geometry', {...revision, unit:'m', targets});
  assert.equal(measurement.areaUnit, 'm²');
  assert.equal(measurement.totalArea, 18);
  assert.deepEqual(Object.fromEntries(measurement.items.map(item => [item.id,item.surfaces[0].area])),
    {'maple-study':12,'maple-nook':6});

  const {revisions} = await read('list_project_history', {projectId, head:main.headRevisionId, limit:2});
  assert.deepEqual(revisions.map(({id,message}) => [id,message]),
    [[fixture.head,'Add a study window'],[fixture.previous,'Add a reading nook']]);
  for (const {createdAt} of revisions) assert.ok(Number.isFinite(Date.parse(createdAt)));
});
