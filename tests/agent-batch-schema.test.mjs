import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {nodeDesignStorage} from '../server/design-plugin.mjs';
import {createProjectService, handleProjectRequest} from '../server/project-api.mjs';
import {handleProjectMcpRequest} from '../server/project-mcp.mjs';
import {createProjectStore} from '../server/project-store.mjs';
import {designInstanceFields, designPoseFields} from '../shared/design.mjs';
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
  for (const name of ['apply_project_edits','evaluate_project_edits','edit_working_model']) {
    const {inputSchema} = tools.find(tool => tool.name === name);
    const doc = await call('get_model_documentation', {topic:'tool/'+name});
    assert.deepEqual(doc.inputSchema, inputSchema);
    assert.doesNotMatch(JSON.stringify(inputSchema), /"\$ref"/);
    const {oneOf} = inputSchema.properties.edits.items;
    const supported=store.supportedEditTypes.filter(type=>name!=='edit_working_model' || !['set_wall_finish','set_constraint','remove_constraint'].includes(type));
    assert.deepEqual(oneOf.map(op => op.properties.type.const).sort(), supported.sort());
    for (const op of oneOf) {
      assert.ok(op.description);
      assert.ok(op.required.includes('type'));
      assert.equal(op.additionalProperties, false);
      assert.ok(!op.properties.branch && !op.properties.operationId);
    }
    schemas.push(Object.fromEntries(oneOf.map(op => [op.properties.type.const, op])));
  }
  const ownership=await call('get_model_documentation',{topic:'ownership'});
  assert.match(ownership.text,/state.source/);
  const snapshot=ownership.designSchema;
  assert.equal(snapshot.additionalProperties,false);
  const instance=snapshot.properties.instances.items;
  assert.equal(instance.additionalProperties,false);
  assert.deepEqual(instance,schemas[0].place_furniture.properties.instance);
  assert.deepEqual(Object.keys(instance.properties).sort(),[...designInstanceFields].sort());
  assert.deepEqual(Object.keys(schemas[0].move_furniture.properties.pose.properties).sort(),[...designPoseFields].sort());
  assert.deepEqual(schemas[0], schemas[1]);
  const {set_wall_finish,set_constraint,remove_constraint,...shared}=schemas[0];
  assert.ok(set_constraint && remove_constraint);
  assert.deepEqual(set_wall_finish.required,['type','id','finishId']);
  assert.deepEqual(shared,schemas[2]);
  assert.ok(schemas[0].add_room.required.includes('polygonMm'));
  assert.ok(schemas[0].add_catalog_asset.required.includes('heightMm'));
  for (const topic of ['source_authoring','edits']) {
    assert.match((await call('get_model_documentation',{topic})).text,/update_catalog_asset/);
  }
  for (const topic of ['walls','edits']) {
    assert.match((await call('get_model_documentation',{topic})).text,/set_wall_finish/);
  }
  const update=schemas[0].update_catalog_asset;
  assert.deepEqual(update.required,['type','id','placementEnvelope']);
  assert.deepEqual(update.properties.placementEnvelope.required,['support','minMm','maxMm']);
  assert.equal(update.properties.placementEnvelope.properties.solids.items.additionalProperties,false);
  assert.deepEqual(schemas[0].add_door.properties.faceSide.enum, ['left','right']);
  assert.ok(!tools.some(tool => Object.hasOwn(schemas[0],tool.name)));
});

test('a native wall finish can be evaluated and saved without changing any other record', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createProjectStore({projectId, ...nodeDesignStorage(db)});
  const {call} = client(store);
  const {state} = setupArguments('plan',{roomId:'pottery',levelId:'mezzanine'});
  const {model} = state;
  model.finishes = [{id:'clay',color:'#c78060'},{id:'chalk',color:'#ece9df'}];
  const [wall, side, opposite] = model.walls;
  wall.finishId = side.finishId = 'clay';
  opposite.finishId = 'chalk';
  wall.boundaryAttachments = [{id:'survey-edge',roomId:'pottery',edgeIndex:0,fromMm:0,toMm:4000,toleranceMm:10,sourceRef:'measured edge'}];
  const window = {id:'fanlight',wallId:wall.id,kind:'window',offsetMm:1200,widthMm:1000,sillMm:800,heightMm:1100};
  model.openings.push(window);
  const {startMm,endMm,thicknessMm} = wall;
  model.meshes = [{id:'frame',levelId:'mezzanine',assetRevision:'frame-source',editableParameters:[],replaces:{
    group:'openings',id:window.id,record:window,wallFrame:{startMm,endMm,thicknessMm},
  }}];
  const {revisionId:baseRevisionId} = store.initializeProject({actor,operationId:'initial',state:{...state,boards:{},viewer:{}}});
  const edit = {type:'set_wall_finish',id:wall.id,finishId:opposite.finishId};
  const input = {branch:'main',baseRevisionId,edits:[edit]};
  const write = {...input,expectedHeadRevisionId:baseRevisionId,operationId:'paint-wall'};
  const before = store.getRevision(baseRevisionId).state;
  const context = await call('get_room_context',{revisionId:baseRevisionId,roomId:'pottery'});
  assert.deepEqual(context.finishes,model.finishes);
  assert.deepEqual(context.openings,[window]);
  const evaluation = await call('evaluate_project_edits',input);
  assert.deepEqual(evaluation.affectedObjectIds,[wall.id]);
  assert.deepEqual(evaluation.issues,[]);
  await call('evaluate_project_edits',{...input,edits:[{...edit,finishId:'missing'}]},'model_object_not_found');
  await call('apply_project_edits',{...write,edits:[{type:edit.type,id:edit.id}]},'invalid_arguments');
  await call('apply_project_edits',{...write,edits:[{...edit,finishId:null}]},'invalid_arguments');
  await call('apply_project_edits',{...write,edits:[{...edit,color:'#ffffff'}]},'invalid_arguments');
  assert.equal(store.listBranches()[0].headRevisionId,baseRevisionId);
  const receipt = await call('apply_project_edits',write);
  assert.deepEqual(await call('apply_project_edits',write),receipt);
  assert.deepEqual(receipt.affectedObjectIds,[wall.id]);
  const saved = await call('get_project_revision',{revisionId:receipt.revisionId});
  const expected = structuredClone(before);
  expected.model.walls[0].finishId = opposite.finishId;
  assert.deepEqual(saved.state,expected);
  assert.deepEqual(store.getRevision(baseRevisionId).state,before);

  const revisedSwatch = structuredClone(expected);
  revisedSwatch.model.finishes[1].color = '#ffffff';
  const swatch = store.commit({actor,branch:'main',expectedHeadRevisionId:receipt.revisionId,operationId:'revise-swatch',state:revisedSwatch});
  const conflict = await call('apply_project_edits',{branch:'main',baseRevisionId:receipt.revisionId,
    operationId:'stale-paint',edits:[{...edit,id:side.id}]},'edit_conflict');
  assert.equal(conflict.error.details.conflicts[0].kind,'dependency');
  assert.equal(store.listBranches()[0].headRevisionId,swatch.revisionId);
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

test('catalog envelope updates replace subdivisions and preserve native revisions on invalid or stale writes', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createProjectStore({projectId, ...nodeDesignStorage(db)});
  const {call} = client(store);
  const {state} = setupArguments('plan', {roomId:'atelier', levelId:'terrace'});
  const placementEnvelope = {support:'wall', minMm:[-70,0,-100], maxMm:[70,120,100]};
  const solids = [{minMm:[-70,0,-100],maxMm:[70,50,100]}, {minMm:[-50,50,-80],maxMm:[50,120,80]}];
  const asset = {id:'light', name:'Reading light', sha256:'f'.repeat(64), placementEnvelope:{...placementEnvelope, solids}};
  state.catalog = {assets:[asset]};
  state.design.instances.push({id:'south',roomId:'atelier',assetRevision:asset.id,xMm:900,yMm:60,zMm:1100,yawDeg:0,
    wallMount:{wallId:'atelier-wall-0',side:'left'}});
  const {revisionId:baseRevisionId} = store.initializeProject({actor, operationId:'initial', state:{...state,boards:{},viewer:{}}});
  const edit = {type:'update_catalog_asset',id:asset.id,placementEnvelope};
  const base = {branch:'main',baseRevisionId,operationId:'enclose',edits:[edit]};
  const batch = 'apply_project_edits';
  for (const invalid of [{...edit,sha256:'0'.repeat(64)}, {...edit,placementEnvelope:{...placementEnvelope,solids:[]}},
    {...edit,placementEnvelope:{...placementEnvelope,solids:[{...solids[0],mesh:'x'}]}}]) {
    await call(batch,{...base,edits:[invalid]},'invalid_arguments');
  }
  await call(batch,{...base,edits:[{...edit,placementEnvelope:{...placementEnvelope,minMm:[-70,20,-100]}}]},'invalid_model');
  const receipt = await call(batch,base);
  assert.deepEqual(await call(batch,base),receipt);
  assert.deepEqual(receipt.affectedObjectIds,[asset.id]);
  const before = store.getRevision(baseRevisionId).state;
  const after = store.getRevision(receipt.revisionId).state;
  assert.deepEqual(before.catalog.assets,[asset]);
  assert.deepEqual(after,{...before,catalog:{assets:[{...asset,placementEnvelope}]}});
  await call(batch,{...base,operationId:'stale',edits:[{...edit,placementEnvelope:asset.placementEnvelope}]},'edit_conflict');
  assert.equal(store.listBranches()[0].headRevisionId,receipt.revisionId);
});
