import assert from 'node:assert/strict';
import test from 'node:test';
import {sampleApartment} from '../hosted/public-model.mjs';
import {modelFile} from '../hosted/worker-storage.mjs';
import {homeApp,origin} from './fixtures/home-app.mjs';
import {pngBase64,setupArguments} from './fixtures/native-home.mjs';

const project={id:'woodland',slug:'woodland',publicBranches:[]};
const subject='rowan';

function fixture(t) {
  const app=homeApp(t);
  const {env}=app;
  const coordinator=(id=project.id)=>env.PROJECTS.get(env.PROJECTS.idFromName(id));
  const provision=(options,home=project)=>coordinator(home.id).provisionMallornProject(home,{subject,...options});
  async function call(name,args) {
    const request=new Request(origin+'/api/projects/'+project.id+'/mcp',{method:'POST',
      headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:{projectId:project.id,...args}}})});
    const response=await coordinator().productionMcp(request,{actorId:subject,canWrite:true});
    const {result}=await response.json();
    assert.equal(result?.isError,false,JSON.stringify(result?.structuredContent?.error));
    return result.structuredContent;
  }
  async function scene() {
    await app.settle();
    const selected=coordinator().browserSelection({},false);
    assert.equal(selected.nativeLayout,true);
    const response=await modelFile(new Request(origin),{...env,PROJECT_ID:project.id},selected.outputId,'scene.json',false);
    assert.equal(response.status,200);
    return response.json();
  }
  return {...app,coordinator,provision,call,scene};
}

test('a private Mallorn fork keeps edits and the original receipt across concurrent requests and new builds',async t=>{
  const {coordinator,provision,call,scene,restart,env}=fixture(t);
  const bundle=sampleApartment(),layout='table-for-eight';
  const [created,replayed]=await Promise.all([provision({bundle,layout}),provision({bundle,layout})]);
  const {revisionId}=created;
  assert.ok(revisionId);
  assert.deepEqual(created,{projectId:project.id,revisionId});
  assert.deepEqual(replayed,created);
  assert.equal(coordinator().browserSelection({}),null);
  const first=await scene();
  const chairs=first.design.instances.filter(item=>item.id.startsWith('feast-chair-'));
  assert.equal(chairs.length,8);
  assert.equal(coordinator().publicBrowserOutput(coordinator().browserSelection({},false).outputId),false);

  const {id,yawDeg}=chairs[0];
  const {revisionId:edited}=await call('apply_project_edits',{
    operationId:'rotate-chair',baseRevisionId:revisionId,branch:'main',
    edits:[{type:'move_furniture',id,pose:{yawDeg:yawDeg+10}}],
  });
  assert.notEqual(edited,revisionId);
  await scene();

  restart(project.id);
  const writes=t.mock.method(env.PROJECT_ASSETS,'put');
  assert.deepEqual(await provision({bundle:sampleApartment(),layout}),created);
  assert.equal(writes.mock.callCount(),0);
  assert.deepEqual(coordinator().firstModelStatus(),{state:'ready',revisionId:edited});
  assert.equal((await scene()).design.instances.find(item=>item.id===id).yawDeg,yawDeg+10);
  await assert.rejects(provision({bundle,layout,subject:'ash'}),/already exists/);
  await assert.rejects(provision({bundle,layout:'fireside'}),/already exists/);
  await coordinator().purgeHome(project.id);
  for (const bucket of [env.PROJECT_ASSETS,env.SOURCE_OUTPUTS])
    assert.deepEqual((await bucket.list({prefix:''})).objects,[]);
  await assert.rejects(provision({bundle,layout}),/already exists/);
});

test('interrupted retention leaves no branch and permits a cold retry of the same fork',async t=>{
  const {coordinator,provision,scene,restart,env}=fixture(t);
  const bundle=sampleApartment();
  const put=env.PROJECT_ASSETS.put.bind(env.PROJECT_ASSETS);
  const failure=t.mock.method(env.PROJECT_ASSETS,'put',async(key,...args)=>{
    if (key.includes('/blobs/')) throw Error('Upload interrupted');
    return put(key,...args);
  });
  await assert.rejects(provision({bundle}),/Upload interrupted/);
  assert.deepEqual(coordinator().firstModelStatus(),{state:'empty'});
  failure.mock.restore();
  restart(project.id);
  assert.throws(()=>coordinator().provisionProject(project),/already exists/);
  await provision({bundle});
  assert.ok((await scene()).design.instances.some(item=>item.id==='sofa'));
});

test('Mallorn provisioning excludes existing homes, public registrations, reviewers and mismatched objects',async t=>{
  const {coordinator,provision,call,settle,env}=fixture(t);
  const bundle=sampleApartment();
  await assert.rejects(provision({bundle},{...project,publicBranches:['main']}),/Invalid/);
  await assert.rejects(provision({bundle},{...project,id:env.PROJECT_ID}),/Invalid/);
  await assert.rejects(provision({bundle,subject:'turnkey:reviewer:test'}),/Invalid/);
  await assert.rejects(provision({bundle,layout:'unavailable'}),/Invalid/);
  await assert.rejects(coordinator('other').provisionMallornProject(project,{subject,bundle}),/Invalid/);
  coordinator().provisionProject(project);
  await assert.rejects(provision({bundle}),/already exists/);
  assert.deepEqual(coordinator().firstModelStatus(),{state:'empty'});
  assert.deepEqual((await env.PROJECT_ASSETS.list({prefix:''})).objects,[]);

  const asset=await call('upload_floor_plan',{pngBase64});
  const {revisionId}=await call('initialize_project',setupArguments(asset.id,{roomId:'alcove',levelId:'garden'}));
  await settle();
  await assert.rejects(provision({bundle}),/already exists/);
  const selection=coordinator().browserSelection({},false);
  assert.equal(selection.revisionId,revisionId);
  assert.equal(selection.native,true);
  assert.equal(selection.nativeLayout,undefined);
});
