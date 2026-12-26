import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {nodeDesignStorage} from '../server/design-plugin.mjs';
import {createProjectAppCoordinator} from '../server/project-app-coordinator.mjs';
import {modelFile} from '../hosted/worker-storage.mjs';
import {mcpVersion} from '../server/mcp-catalog.mjs';
import {createNativePreviews} from '../server/project-native-preview.mjs';
import {createProjectStore} from '../server/project-store.mjs';
import {BoxGeometry,Mesh,MeshStandardMaterial} from 'three';
import {pngBase64,setupArguments} from './fixtures/native-home.mjs';

const home={id:'garden-id',slug:'garden'};
const origin='https://test.example';
const request=path=>new Request(origin+path);
function fixture(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const {sql,transaction}=nodeDesignStorage(db);
  const waits=[],objects=new Map();
  const idFromName=name=>({name,equals:other=>name===other.name});
  const ctx={id:idFromName(home.id),waitUntil:task=>waits.push(task),
    storage:{sql,transactionSync:transaction,getAlarm:async()=>null,setAlarm:async()=>{}}};
  const bucket={
    async put(key,data) { objects.set(key,new Blob([data])); },
    async get(key) {
      const blob=objects.get(key);
      return blob && {size:blob.size,body:blob.stream(),arrayBuffer:()=>blob.arrayBuffer(),json:async()=>JSON.parse(await blob.text())};
    },
  };
  const env={PROJECTS:{idFromName},SOURCE_PROJECT_ID:'original',PUBLIC_BRANCHES:['main'],
    PROJECT_ASSETS:bucket,SOURCE_OUTPUTS:{...bucket}};
  const Type=createProjectAppCoordinator(class {},{authorize:(req,{projectId,action})=>{
    if (projectId!==home.id || action==='write' && req.headers.get('Authorization')!=='editor') return null;
    return {actor:{id:'operator'}};
  }});
  const restart=()=>new Type(ctx,env);
  let app=restart();
  async function mcp(method,params,token='editor') {
    const response=await app.fetch(new Request(origin+'/api/projects/'+home.id+'/mcp',{method:'POST',
      headers:{Authorization:token,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})}));
    return response.json();
  }
  async function call(name,args,token) {
    const result=await mcp('tools/call',{name,arguments:{projectId:home.id,...args}},token);
    return result.result?.structuredContent ?? result.error;
  }
  async function setup() {
    const asset=await call('upload_floor_plan',{pngBase64});
    assert.equal(asset.mimeType,'image/png');
    assert.equal(asset.width,160);
    const args=setupArguments(asset.id);
    const result=await call('initialize_project',args);
    assert.ok(result.revisionId,JSON.stringify(result));
    return {args,result};
  }
  return {env,db,call,mcp,setup,objects,wait:()=>Promise.all(waits),
    get app(){return app;},restart(){app=restart();}};
}

test('provisioning is bound to the named object and ignores the original public branch list',async t=>{
  const f=fixture(t);
  const session=request('/api/projects/'+home.id+'/session');
  assert.equal((await f.app.fetch(session)).status,404);
  assert.throws(()=>f.app.provisionProject({...home,id:'original'}),/Invalid/);
  assert.throws(()=>f.app.provisionProject({...home,slug:'app'}),/Invalid/);
  f.app.provisionProject(home);
  f.restart();
  f.app.provisionProject(home);
  assert.throws(()=>f.app.provisionProject({...home,publicBranches:['main']}),/already exists/);
  assert.equal((await f.app.fetch(request('/api/projects/original/session'))).status,404);
  assert.deepEqual(f.app.firstModelStatus(),{state:'empty'});
  const listed=await f.mcp('tools/list',{});
  assert.ok(!listed.result.tools.some(t=>t.name==='upload_floor_plan'));
  for (const name of ['upload_project_image','initialize_project']) {
    const tool=listed.result.tools.find(entry=>entry.name===name);
    assert.deepEqual(tool.securitySchemes[0].scopes,['turnkey:read','turnkey:write']);
  }
  assert.equal((await f.call('upload_floor_plan',{pngBase64},'reader')).data.code,'unauthorized');
  assert.equal((await f.call('upload_floor_plan',{pngBase64:'%%%'})).error.code,'invalid_image');
  assert.deepEqual(await f.call('upload_project_image',{imageBase64:pngBase64}),await f.call('upload_floor_plan',{pngBase64}));
  const {result,args}=await f.setup();
  const {revisionId}=result;
  assert.equal(result.viewerUrl,origin+'/garden?revision='+revisionId);
  assert.deepEqual(await f.call('initialize_project',args),result);
  await f.wait();
  f.restart();
  assert.deepEqual(f.app.firstModelStatus(),{state:'ready',revisionId});
  assert.equal(f.app.browserSelection({revision:revisionId}),null);
  const selected=f.app.browserSelection({revision:revisionId},false);
  assert.equal(selected.native,true);
  assert.equal(f.app.publicBrowserOutput(selected.outputId),false);
  const response=await modelFile(request('/model/scene.json'),{...f.env,PROJECT_ID:home.id},selected.outputId,'scene.json',false);
  assert.equal(response.status,200);
  const scene=await response.json();
  assert.equal(scene.model.rooms[0].id,'studio');
  assert.equal(scene.model.walls.length,4);
  assert.equal(scene.boards,undefined);
  assert.equal((await modelFile(request('/model/scene.json'),{...f.env,PROJECT_ID:'other'},selected.outputId,'scene.json',false)).status,404);
  assert.equal(f.app.firstModelStatus('unknown').state,'unavailable');
});

test('an authorized edit and its inherited preview report distinct work without identifiers',async t=>{
  const f=fixture(t);
  f.app.provisionProject(home);
  const {result:{revisionId}}=await f.setup();
  await f.wait();
  const events=[];
  t.mock.method(console,'info',entry=>events.push(entry));
  const args={branch:'main',baseRevisionId:revisionId,operationId:'private-op',edits:[{type:'record_decision',
    record:{id:'private-record',questionId:'private-question',status:'accepted',choice:'private-choice'}}]};
  await f.call('apply_project_edits',args,'reader');
  const result=await f.call('apply_project_edits',args);
  assert.ok(result.revisionId,JSON.stringify(result));
  await f.wait();
  const report=event=>events.filter(row=>row.event===event).map(({version,durationMs,...row})=>{
    assert.equal(version,mcpVersion);
    assert.ok(Number.isFinite(durationMs) && durationMs>=0);
    return row;
  });
  assert.deepEqual(report('project_edit'),[
    {event:'project_edit',operation:'apply_project_edits',outcome:'success',editCount:1},
  ]);
  assert.deepEqual(report('native_preview'),[
    {event:'native_preview',outcome:'success',stage:'publish',repair:false,inherited:true,
      geometryUploads:0,geometryReused:0,sceneBytes:0},
  ]);
});

test('render progress lasts only for the live build and a retry targets one immutable revision',async t=>{
  const f=fixture(t);
  f.app.provisionProject({...home,publicBranches:['main']});
  const events=[];
  t.mock.method(console,'info',entry=>{if(entry.event==='native_preview') events.push(entry);});
  const errors=t.mock.method(console,'error',()=>{});
  const outputs=f.env.SOURCE_OUTPUTS, put=outputs.put;
  const hold=Promise.withResolvers();
  outputs.put=async()=>{await hold.promise; throw Error('Storage temporarily unavailable');};
  const {result}=await f.setup(),{revisionId}=result;
  assert.deepEqual(f.app.firstModelStatus(),{state:'building',revisionId});
  assert.equal(f.app.browserSelection({}).outputId,null);
  hold.resolve();
  await f.wait();
  assert.equal(errors.mock.callCount(),0);
  assert.equal(events.length,1);
  const {durationMs,sceneBytes,...failure}=events[0];
  assert.ok(durationMs>=0 && sceneBytes>0);
  assert.deepEqual(failure,{event:'native_preview',version:mcpVersion,outcome:'error',stage:'scene',
    repair:false,inherited:false,geometryUploads:0,geometryReused:0});
  f.restart();
  assert.deepEqual(f.app.firstModelStatus(),{state:'failed',revisionId});
  assert.equal((await f.app.retryFirstModel('unknown')).state,'unavailable');
  assert.equal(f.app.firstModelStatus().state,'failed');
  outputs.put=put;
  assert.deepEqual(await f.app.retryFirstModel(revisionId),{state:'ready',revisionId});
  const selected=f.app.browserSelection({});
  assert.equal(f.app.publicBrowserOutput(selected.outputId),true);
  assert.equal(selected.revisionId,revisionId);
  const manifest='turnkey-source/'+home.id+'/manifests/'+selected.outputId;
  assert.ok(f.objects.delete(manifest));
  await f.app.retryFirstModel(revisionId);
  assert.ok(f.objects.has(manifest));
  assert.equal(f.app.browserSelection({}).outputId,selected.outputId);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM project_revisions').get().n,1);
});

test('a furniture move reuses stored geometry while a retry rebuilds every file',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const {sql,transaction}=nodeDesignStorage(db);
  const store=createProjectStore({projectId:'studio',sql,transaction});
  const documents=new Map(['a','b'].map((digit,i)=>[digit.repeat(64),
    JSON.stringify(new Mesh(new BoxGeometry(.4+i,.8,.4),new MeshStandardMaterial()).toJSON())]));
  const events=[];
  t.mock.method(console,'info',entry=>events.push(entry));
  const read=t.mock.fn(async hash=>({body:documents.get(hash)}));
  const put=t.mock.fn(async()=>{});
  const previews=createNativePreviews({store,sql,bucket:{put},retained:{get:read}});
  const {state}=setupArguments('plan');
  const roomId=state.model.rooms[0].id;
  Object.assign(state,{viewer:{schemaVersion:1,renderer:'turnkey-native'},boards:{schemaVersion:1}});
  state.catalog={schemaVersion:1,assets:[...documents.keys()].map((sha256,i)=>({id:'chair-'+i,sha256,widthMm:400,depthMm:400}))};
  state.design.instances=state.catalog.assets.map(({id},i)=>({id,assetRevision:id,roomId,xMm:900+i*1200,yMm:1200,zMm:0,yawDeg:0}));
  const actor={id:'owner'};
  const {revisionId}=store.initializeProject({operationId:'start',actor,state});
  const written=()=>put.mock.calls.map(({arguments:[key]})=>key.split('/').at(-2));
  await Promise.all([previews.build(revisionId),previews.build(revisionId)]);
  await previews.build(revisionId);
  assert.equal(read.mock.callCount(),2);
  assert.deepEqual(written(),['files','files','files','manifests']);

  read.mock.resetCalls(); put.mock.resetCalls();
  const moved=store.applyEdits({operationId:'move',actor,branch:'main',baseRevisionId:revisionId,
    edits:[{type:'move_furniture',id:'chair-0',pose:{xMm:950}}]});
  await previews.build(moved.revisionId);
  assert.equal(read.mock.callCount(),0);
  assert.deepEqual(written(),['files','manifests'],'only the scene changed');
  assert.notEqual(previews.output(moved.revisionId),previews.output(revisionId));

  const saved=previews.output(moved.revisionId);
  put.mock.resetCalls();
  assert.equal((await previews.retry(moved.revisionId)).state,'ready');
  assert.equal(read.mock.callCount(),2,'a retry can replace a file missing from storage');
  assert.deepEqual(written(),['files','files','files','manifests']);
  assert.equal(previews.output(moved.revisionId),saved);
  assert.deepEqual(events.map(({repair,geometryUploads,geometryReused})=>[repair,geometryUploads,geometryReused]),[
    [false,2,0],[false,0,2],[true,2,0],
  ]);
  assert.ok(events.every(row=>row.event==='native_preview' && row.outcome==='success' && row.sceneBytes>0));
});

test('missing historical output and orphan history never report a fresh project',async t=>{
  const f=fixture(t);
  f.app.provisionProject(home);
  assert.equal(f.app.firstModelStatus().state,'empty');
  const record={id:'prior',projectId:home.id,parentRevisionIds:[],components:{}};
  f.db.prepare('INSERT INTO project_revisions(project,id,document) VALUES(?,?,?)').run(home.id,'prior',JSON.stringify(record));
  assert.equal(f.app.firstModelStatus().state,'unavailable');
  f.db.prepare('INSERT INTO project_branches VALUES(?,?,?)').run(home.id,'main','prior');
  assert.deepEqual(f.app.firstModelStatus(),{state:'unavailable',revisionId:'prior'});
  assert.equal((await f.app.retryFirstModel('prior')).state,'unavailable');
});

test('an MCP client finds a wall, adds a door, and compares exact saved revisions', async t => {
  const f = fixture(t);
  f.app.provisionProject(home);
  const upload = await f.call('upload_project_image', {imageBase64:pngBase64});
  const roomId = 'pottery-room', levelId = 'courtyard';
  const {revisionId:before} = await f.call('initialize_project', setupArguments(upload.id, {roomId,levelId}));
  const walls = await f.call('find_model_objects', {revisionId:before, type:'wall', roomId, levelId});
  assert.equal(walls.items.length, 4);
  const wall = walls.items.find(item => item.lengthMm === 4000);
  const created = await f.call('add_door', {branch:'main', baseRevisionId:before, operationId:'install-door',
    id:'workroom-door', doorType:'inline-sliding', faceSide:'right', wallId:wall.id, offsetMm:500, widthMm:900, heightMm:2000, sillMm:0});
  assert.ok(created.revisionId, JSON.stringify(created));
  const after = created.revisionId;
  const measure = revisionId => f.call('measure_geometry', {revisionId, unit:'m', targets:[{type:'wall', id:wall.id}]});
  const originalArea = await measure(before), changedArea = await measure(after);
  assert.equal(originalArea.totalArea, 10.4);
  assert.equal(changedArea.totalArea, 8.6);
  assert.deepEqual(changedArea.items[0].deductedOpeningIds, ['workroom-door']);
  for (const [revisionId, count] of [[before,0],[after,1]]) {
    const doors = await f.call('find_model_objects', {revisionId, roomId, type:'door'});
    assert.equal(doors.items.length, count);
    if (count) assert.deepEqual([doors.items[0].doorType,doors.items[0].faceSide],['inline-sliding','right']);
  }
  const render = revisionId => f.call('render_room', {revisionId,roomId,cameraPreset:'isometric',frameRevisionId:before});
  const oldView = await render(before), newView = await render(after);
  assert.equal(oldView.frameRevisionId, before);
  assert.equal(newView.frameRevisionId, before);
  assert.notEqual(newView.data, oldView.data);
  await f.wait();
});
