import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {nodeDesignStorage} from '../server/design-plugin.mjs';
import {createProjectStore} from '../server/project-store.mjs';
import {createProjectService} from '../server/project-api.mjs';
import {handleProjectMcpRequest} from '../server/project-mcp.mjs';

const projectId = 'garden-pavilion';
const state = {
  model:{schemaVersion:1, levels:[{id:'basalt', name:'Ground', elevationMm:0}],
    rooms:[{id:'mix', name:'Mixing studio', levelId:'basalt', polygonMm:null},
      {id:'store', name:'Storage', levelId:'basalt', polygonMm:null}],
    walls:[{id:'partition', name:'Cross wall', roomIds:['mix','store'], startMm:[0,0], endMm:[5000,0],
      thicknessMm:130, heightMm:3000}],
    openings:[{id:'service', kind:'door', wallId:'partition', offsetMm:200, sillMm:0, widthMm:910, heightMm:2010},
      {id:'sash', kind:'window', wallId:'partition', offsetMm:1600, sillMm:900, widthMm:700, heightMm:900}],
    meshes:[{id:'screen', name:'Movable Screen', levelId:'basalt', assetRevision:'survey-screen', editableParameters:[],
      replaces:{group:'walls', id:'partition', record:{id:'partition'}}}]},
  importProvenance:{sourceBindings:{parts:[{kind:'mesh', id:'screen', path:'synth/screen.mjs'}]}},
  design:{schemaVersion:1, geometryRevision:'survey', instances:[{id:'seat-1', roomId:'mix',
    assetRevision:'asset-bench', xMm:200, yMm:150, zMm:0, yawDeg:0}]},
  catalog:{assets:[{id:'asset-bench', name:'Oak bench', widthMm:1200, heightMm:430, depthMm:350}]},
  boards:{}, viewer:{}
};

function fixture(t, survey = state, geometryAssets) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createProjectStore({projectId, ...nodeDesignStorage(db),
    validateState:(_state, _parent, context) => context.kind === 'project.source_imported'});
  const metadata = {actor:null, createdAt:'2025-03-01T00:00:00Z'};
  const next = structuredClone(survey);
  next.model.openings[0].widthMm = 800;
  store.importHistory({operationId:'import', actor:'fixture', revisions:[
    {...metadata, id:'archive', parentRevisionIds:[], completeness:'source-only', state:{repository:{commit:'a'.repeat(40)}}},
    {...metadata, id:'survey', parentRevisionIds:['archive'], completeness:'complete', state:survey},
    {...metadata, id:'next', parentRevisionIds:['survey'], completeness:'complete', state:next}
  ], branches:[{name:'main', headRevisionId:'next'}]});
  const service = createProjectService({store, geometryAssets, authorize:(_request, {action}) => {
    assert.equal(action, 'read');
    return {actor:'reader'};
  }});
  return async (input, method = 'tools/call', name = 'find_model_objects') => {
    const params = method === 'tools/list' ? {} : {name, arguments:{projectId, revisionId:'survey', ...input}};
    const request = new Request('https://pavilion.example/api/mcp', {method:'POST',
      headers:{'Content-Type':'application/json', Accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0', id:1, method, params})});
    const response = await handleProjectMcpRequest(request, service);
    assert.equal(response.status, 200);
    return (await response.json()).result;
  };
}

test('MCP discovery and scoped model lookup resolve exact object and parent identities', async t => {
  const call = fixture(t);
  const listed = (await call({}, 'tools/list')).tools.find(tool => tool.name === 'find_model_objects');
  assert.equal(listed?.annotations.readOnlyHint, true);
  const rooms = (await call({type:'room', levelId:'basalt'})).structuredContent.items;
  assert.deepEqual(rooms.map(room => room.id), ['mix', 'store']);
  assert.equal(rooms[0].hasFootprint, false);
  const wall = (await call({type:'wall', roomId:'store'})).structuredContent.items[0];
  assert.equal(wall.lengthMm, 5000);
  const result = await call({type:'door', roomId:'store', levelId:'basalt', query:'studio DOORS'});
  assert.equal(result.isError, false);
  const page = result.structuredContent;
  assert.equal(page.revisionId, 'survey');
  assert.equal(page.units, 'millimeters');
  assert.deepEqual(page.items, [{id:'service', type:'door', name:'service', roomIds:['mix','store'],
    levelId:'basalt', wallId:'partition', widthMm:910, heightMm:2010, sillMm:0, offsetMm:200}]);
  assert.equal((await call({revisionId:'next', type:'door'})).structuredContent.items[0].widthMm, 800);
  const meshes = (await call({type:'mesh', roomId:'mix', query:'screen'})).structuredContent.items;
  assert.equal(meshes[0].sourcePath, 'synth/screen.mjs');
  assert.deepEqual(meshes[0].replaces, {group:'walls', id:'partition'});
  const furniture = (await call({type:'furniture', query:'oak studio'})).structuredContent.items;
  assert.equal(furniture[0].depthMm, 350);
  assert.equal(furniture[0].assetRevision, 'asset-bench');
  assert.equal((await call({type:'catalog_asset', query:'oak'})).structuredContent.items[0].id, furniture[0].assetRevision);
  assert.deepEqual((await call({type:'room', levelId:'missing'})).structuredContent.items, []);
});

test('object discovery pages pinned results and identifies unavailable historic components', async t => {
  const call = fixture(t);
  const filters = {type:'opening', roomId:'mix', limit:1};
  const first = (await call(filters)).structuredContent;
  assert.equal(first.nextOffset, 1);
  const second = (await call({...filters, offset:first.nextOffset})).structuredContent;
  assert.deepEqual([first.items[0].id,second.items[0].id], ['service','sash']);
  assert.equal(second.nextOffset, null);
  const archive = (await call({revisionId:'archive'})).structuredContent;
  assert.equal(archive.completeness, 'source-only');
  assert.deepEqual(archive.availableComponents, []);
  assert.deepEqual(archive.items, []);
  assert.equal((await call({limit:101})).structuredContent.error.code, 'invalid_arguments');
  assert.equal((await call({revisionId:'unknown'})).structuredContent.error.code, 'not_found');
});

test('a generated room mesh can be discovered and measured at its saved build', async t => {
  const {compileSourceScene} = await import('../server/authoring-scene.mjs');
  const {sourcePreviewOutput} = await import('../server/authoring-output.mjs');
  const survey = structuredClone(state);
  delete survey.importProvenance;
  survey.model.meshes = [];
  survey.design.instances = [];
  survey.catalog.assets = [];
  const builder = Buffer.from(`export function buildRoom({THREE}) {
    const panel = new THREE.Mesh(new THREE.BoxGeometry(1,2,.1));
    panel.name = 'Workshop panel';
    return panel;
  }`);
  const compiled = await compileSourceScene({state:survey, read:path => path === 'rooms/mix/model/build.mjs' ? builder : null});
  const {outputId, files, manifest} = await sourcePreviewOutput(compiled);
  survey.source = {build:{outputId}};
  const reads = [];
  let available = true;
  const call = fixture(t, survey, {async readBuildFile(id, path) {
    assert.equal(id, outputId);
    reads.push(path);
    if (!available) return null;
    const body = path === 'manifest.json' ? Buffer.from(JSON.stringify(manifest)) : files.get(path);
    return body && {size:body.length, body};
  }});
  const filter = {type:'mesh', roomId:'mix'};
  assert.deepEqual((await call(filter)).structuredContent.items, []);
  assert.equal(reads.length, 0);
  const lookup = (await call({...filter, includeBuiltMeshes:true})).structuredContent;
  assert.deepEqual(lookup.builtMeshes, {status:'included', outputId, added:1});
  assert.deepEqual(lookup.items.map(({type,id,compiledOnly}) => ({type,id,compiledOnly})),
    [{type:'mesh', id:'source-room:mix', compiledOnly:true}]);
  const {type,id} = lookup.items[0];
  const measure = target => call({unit:'m', targets:[target]}, 'tools/call', 'measure_geometry');
  const {nodes} = (await measure({type,id})).structuredContent.items[0];
  const panel = nodes.find(node => node.name === 'Workshop panel');
  assert.ok(panel);
  assert.equal((await measure({type,id, nodeId:panel.nodeId, faces:['z+']})).structuredContent.totalArea, 2);
  available = false;
  assert.deepEqual((await call({...filter, includeBuiltMeshes:true})).structuredContent.builtMeshes,
    {status:'unavailable', outputId});
  assert.deepEqual((await call({revisionId:'archive', includeBuiltMeshes:true})).structuredContent.builtMeshes,
    {status:'no_saved_build'});
});
