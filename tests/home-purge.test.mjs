import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {sourceHostFromBindings} from '../server/source-cloudflare.mjs';
import {homeApp, connectRpc, origin} from './fixtures/home-app.mjs';
import {pngBase64, setupArguments} from './fixtures/native-home.mjs';

async function fixture(t, options) {
  const app=homeApp(t,undefined,options);
  const {directory,request,login,env}=app;
  const {project}=await directory.changeHome('jo','create',{name:'Maple',slug:'maple',requestId:'new'});
  const {id}=project;
  const rpc=await connectRpc(request,await login('jo'));
  async function call(name,args) {
    const response=await rpc('tools/call',{name,arguments:{projectId:id,...args}});
    const {result}=await response.json();
    assert.equal(result.isError,false,JSON.stringify(result.structuredContent?.error));
    return result.structuredContent;
  }
  const coordinator=()=>env.PROJECTS.get(env.PROJECTS.idFromName(id));
  return {...app,id,coordinator,call};
}

test('initialization links use the current home slug with an immutable project ID fallback',async t=>{
  const {id,directory,call,settle}=await fixture(t);
  const image=await call('upload_project_image',{imageBase64:pngBase64});
  const args=setupArguments(image.id,{roomId:'atrium',levelId:'loft'});
  const lookup=directory.projectById.bind(directory);
  t.mock.method(directory,'projectById',key=>({...lookup(key),slug:'orchard'}));
  const {revisionId,viewerUrl}=await call('initialize_project',args);
  assert.equal(viewerUrl,origin+'/orchard?revision='+revisionId);
  await settle();
  directory.projectById.mock.mockImplementation(()=>{throw Error('Directory temporarily unavailable');});
  assert.equal((await call('initialize_project',args)).viewerUrl,origin+'/?projectId='+id+'&revision='+revisionId);
});

test('native home purge drains renders, clears storage, and keeps siblings and shared assets',async t=>{
  const {id,coordinator,call,env,storage,restart}=await fixture(t);
  const {PROJECT_ASSETS:assets,SOURCE_OUTPUTS:outputs}=env;
  const path='turnkey-source/'+id+'/renders/v1/'+'a'.repeat(64)+'/45-1.5.jpg';
  const bytes=Uint8Array.of(255,216,255,217);
  assert.equal(await coordinator().cacheHomeRender(id,path,bytes),true);
  assert.equal(await coordinator().cacheHomeRender(id,path.replace(id,'other'),bytes),false);
  const hold=Promise.withResolvers(), started=Promise.withResolvers();
  const put=outputs.put.bind(outputs);
  const shared='turnkey-public/render-v5/geometry/x';
  await put(shared,'shared');
  t.mock.method(outputs,'put',async (...args)=>{
    started.resolve();
    await hold.promise;
    return put(...args);
  });
  const image=await call('upload_project_image',{imageBase64:pngBase64});
  await call('initialize_project',setupArguments(image.id,{roomId:'studio',levelId:'mezzanine'}));
  await started.promise;
  const {sql}=storage(id);
  const alarm=t.mock.method(storage(id),'deleteAlarm');
  assert.ok(sql.exec('SELECT * FROM project_revisions').length);
  for (const root of ['projects','turnkey-projects','uploads']) {
    await assets.put(root+'/'+id+'/object','private');
    await assets.put(root+'/'+id+'-other/object','sibling');
  }
  // R2 allows short listing pages. Drain them even if the first has one key.
  const list=assets.list.bind(assets);
  t.mock.method(assets,'list',options=>list({...options,limit:1}));
  const first=coordinator().purgeHome(id);
  const retry=coordinator().purgeHome(id);
  assert.equal(coordinator().browserSelection({},false),null);
  assert.equal((await coordinator().fetch(new Request(origin+'/api/projects/'+id+'/mcp'))).status,404);
  assert.equal(alarm.mock.callCount(),0);
  hold.resolve();
  const receipt={projectId:id,deleted:true};
  assert.deepEqual(await first,receipt);
  assert.deepEqual(await retry,receipt);
  assert.equal(alarm.mock.callCount(),1);
  assert.equal(sql.exec("SELECT name FROM sqlite_schema WHERE name='project_revisions'").length,0);
  assert.deepEqual((await list({prefix:''})).objects.map(row=>row.key),
    ['projects','turnkey-projects','uploads'].map(root=>root+'/'+id+'-other/object'));
  assert.deepEqual((await outputs.list({prefix:''})).objects.map(row=>row.key),[shared]);
  restart(id);
  assert.equal(await coordinator().cacheHomeRender(id,path,bytes),false);
  assert.equal(await outputs.get(path),undefined);
  assert.deepEqual(await coordinator().purgeHome(id),receipt);
  assert.equal(coordinator().firstModelStatus().state,'unavailable');
  assert.throws(()=>coordinator().provisionProject({id,slug:'maple'}),/already exists/);
});

test('deletion checks registered files before confirmation and again after a binding change',async t=>{
  const {id,call,env,directory,restart,storage,settle,request,login}=await fixture(t);
  const image=await call('upload_project_image',{imageBase64:pngBase64});
  await call('initialize_project',setupArguments(image.id,{roomId:'sunroom',levelId:'loft'}));
  await settle();
  const {PROJECT_ASSETS:assets,SOURCE_OUTPUTS:outputs}=env;
  const prepare=()=>directory.changeHome('jo','prepare_delete_home',{projectId:id});
  const pending=await prepare();
  assert.ok(pending.confirmationToken);
  const approval=await request('/auth/confirm-home-deletion?'+new URLSearchParams({projectId:id,requestId:pending.requestId}),
    {method:'POST',headers:{Origin:origin,Cookie:await login('jo')},
      body:new URLSearchParams({decision:'approve',confirmationText:'DELETE /'+pending.slug})});
  assert.equal(approval.status,200);
  for (const [assetBucket,outputBucket] of [[outputs,outputs],[assets,assets],[outputs,assets]]) {
    env.PROJECT_ASSETS=assetBucket;
    env.SOURCE_OUTPUTS=outputBucket;
    restart(id);
    assert.equal((await prepare()).code,'unsupported_home');
    assert.ok(directory.projectById(id));
  }
  const alarm=t.mock.method(storage(id),'deleteAlarm');
  const remove=()=>directory.changeHome('jo','delete_home',pending);
  assert.equal((await remove()).code,'purge_failed');
  assert.equal(alarm.mock.callCount(),0);
  assert.ok((await assets.list({prefix:'uploads/'+id+'/'})).objects.length);
  assert.ok((await outputs.list({prefix:'turnkey-source/'+id+'/'})).objects.length);
  env.PROJECT_ASSETS=assets;
  env.SOURCE_OUTPUTS=outputs;
  restart(id);
  assert.deepEqual(await remove(),{projectId:id,deleted:true});
  for (const bucket of [assets,outputs]) assert.deepEqual((await bucket.list({prefix:''})).objects,[]);
});

test('interrupted first preview cannot orphan a private scene after output rebinding',async t=>{
  const {id,call,env,directory,restart,storage,settle,request,login,coordinator}=await fixture(t);
  const outputs=env.SOURCE_OUTPUTS;
  const write=outputs.put.bind(outputs);
  t.mock.method(outputs,'put',async (key,...args)=>{
    if (key.includes('/manifests/')) throw Error('Interrupted first manifest');
    return write(key,...args);
  });
  const image=await call('upload_project_image',{imageBase64:pngBase64});
  await call('initialize_project',setupArguments(image.id,{roomId:'library',levelId:'attic'}));
  await settle();
  const prefix='turnkey-source/'+id+'/files/';
  const {objects:[scene]}=await outputs.list({prefix});
  assert.equal((await (await outputs.get(scene.key)).json()).model.rooms[0].id,'library');
  assert.equal(storage(id).sql.exec('SELECT * FROM project_native_previews').length,0);
  const pending=await directory.changeHome('jo','prepare_delete_home',{projectId:id});
  const response=await request('/auth/confirm-home-deletion?'+new URLSearchParams({projectId:id,requestId:pending.requestId}),{
    method:'POST',headers:{Origin:origin,Cookie:await login('jo')},
    body:new URLSearchParams({decision:'approve',confirmationText:'DELETE /'+pending.slug}),
  });
  assert.equal(response.status,200);
  const remove=()=>directory.changeHome('jo','delete_home',pending);
  env.SOURCE_OUTPUTS=env.PROJECT_ASSETS;
  restart(id);
  assert.equal((await remove()).code,'purge_failed');
  assert.equal(await coordinator().homeDeletionSupported(id),false);
  assert.ok(await outputs.get(scene.key));
  env.SOURCE_OUTPUTS=outputs;
  restart(id);
  assert.deepEqual(await remove(),{projectId:id,deleted:true});
  assert.deepEqual((await outputs.list({prefix:''})).objects,[]);
});

test('a lost inventory acknowledgement leaves verifiable evidence for deletion',async t=>{
  const {id,env,coordinator,storage,restart}=await fixture(t);
  const assets=env.PROJECT_ASSETS;
  const bytes=new TextEncoder().encode(JSON.stringify({schemaVersion:1,files:{'review.json':{}}}));
  const sha256=createHash('sha256').update(bytes).digest('hex');
  const put=assets.put.bind(assets);
  t.mock.method(assets,'put',async (key,...args)=>{
    await put(key,...args);
    if (key.endsWith(sha256)) throw Error('Lost acknowledgement');
  });
  const retain=()=>coordinator().retainProjectInventory({kind:'review',sha256,bytes});
  await assert.rejects(retain(),/Lost acknowledgement/);
  assert.equal(storage(id).sql.exec('SELECT * FROM project_retained_blobs').length,0);
  assert.ok(await assets.get('projects/'+id+'/blobs/'+sha256));
  env.PROJECT_ASSETS=env.SOURCE_OUTPUTS;
  restart(id);
  await assert.rejects(retain(),/Home storage unavailable/);
  assert.deepEqual((await env.SOURCE_OUTPUTS.list({prefix:''})).objects,[]);
  assert.equal(await coordinator().homeDeletionSupported(id),false);
  env.PROJECT_ASSETS=assets;
  restart(id);
  assert.equal(await coordinator().homeDeletionSupported(id),true);
  assert.deepEqual(await coordinator().purgeHome(id),{projectId:id,deleted:true});
  assert.deepEqual((await assets.list({prefix:''})).objects,[]);
});

test('older homes need output evidence when they already have revisions',async t=>{
  const {id,env,coordinator,storage,restart,call,settle}=await fixture(t);
  const image=await call('upload_project_image',{imageBase64:pngBase64});
  await call('initialize_project',setupArguments(image.id,{roomId:'hall',levelId:'upper'}));
  await settle();
  const {sql}=storage(id);
  sql.exec('DROP TABLE project_storage_bindings');
  for (const bucket of [env.PROJECT_ASSETS,env.SOURCE_OUTPUTS])
    await bucket.delete((await bucket.list({prefix:'turnkey-purge/'+id+'/'})).objects.map(o=>o.key));
  restart(id);
  assert.equal(await coordinator().homeDeletionSupported(id),true);
  const [{revision}]=sql.exec('SELECT revision FROM project_native_previews');
  sql.exec('DELETE FROM project_native_previews');
  sql.exec('DROP TABLE project_storage_bindings');
  const outputs=env.SOURCE_OUTPUTS;
  env.SOURCE_OUTPUTS=env.PROJECT_ASSETS;
  restart(id);
  assert.equal(await coordinator().homeDeletionSupported(id),false);
  assert.equal((await coordinator().retryFirstModel(revision)).state,'failed');
  assert.equal(await coordinator().homeDeletionSupported(id),false);
  env.SOURCE_OUTPUTS=outputs;
  restart(id);
  assert.equal((await coordinator().retryFirstModel(revision)).state,'ready');
  assert.equal(await coordinator().homeDeletionSupported(id),true);
});

test('an upload sweep cannot erase legacy evidence after a bucket change',async t=>{
  const {id,env,coordinator,storage,restart,call}=await fixture(t);
  await call('upload_project_image',{imageBase64:pngBase64});
  const {sql}=storage(id);
  const assets=env.PROJECT_ASSETS;
  sql.exec('DROP TABLE project_storage_bindings');
  await assets.delete('turnkey-purge/'+id+'/assets');
  sql.exec('UPDATE project_uploads SET expires=0');
  env.PROJECT_ASSETS=env.SOURCE_OUTPUTS;
  restart(id);
  assert.equal(await coordinator().homeDeletionSupported(id),false);
  await assert.rejects(coordinator().alarm(),/Home storage unavailable/);
  restart(id);
  assert.equal(await coordinator().homeDeletionSupported(id),false);
  assert.equal((await assets.list({prefix:'uploads/'+id+'/'})).objects.length,1);
  env.PROJECT_ASSETS=assets;
  restart(id);
  await coordinator().alarm();
  assert.equal(await coordinator().homeDeletionSupported(id),true);
  assert.equal((await assets.list({prefix:'uploads/'+id+'/'})).objects.length,0);
});

test('failure before a first preview marker still allows recovery after restart',async t=>{
  const {id,env,coordinator,restart,call,settle}=await fixture(t);
  const failure=t.mock.method(env.SOURCE_OUTPUTS,'put',async ()=>{throw Error('Storage offline');});
  const image=await call('upload_project_image',{imageBase64:pngBase64});
  const {revisionId}=await call('initialize_project',setupArguments(image.id,{roomId:'lab',levelId:'entry'}));
  await settle();
  failure.mock.restore();
  restart(id);
  assert.equal(await coordinator().homeDeletionSupported(id),true);
  assert.equal((await coordinator().retryFirstModel(revisionId)).state,'ready');
});

test('interrupted purge requires the original buckets even after registered uploads are gone',async t=>{
  const {id,call,env,coordinator,restart}=await fixture(t);
  const {PROJECT_ASSETS:assets,SOURCE_OUTPUTS:outputs}=env;
  await call('upload_project_image',{imageBase64:pngBase64});
  const key='turnkey-source/'+id+'/files/private';
  await outputs.put(key,'private');
  const failure=t.mock.method(outputs,'delete',async ()=>{throw Error('Lost binding');});
  await assert.rejects(coordinator().purgeHome(id),/Lost binding/);
  failure.mock.restore();
  assert.deepEqual((await assets.list({prefix:'uploads/'+id+'/'})).objects,[]);
  env.PROJECT_ASSETS=outputs;
  env.SOURCE_OUTPUTS=assets;
  restart(id);
  assert.equal(await coordinator().homeDeletionSupported(id),false);
  await assert.rejects(coordinator().purgeHome(id),/Home storage unavailable/);
  assert.ok(await outputs.get(key));
  env.PROJECT_ASSETS=assets;
  env.SOURCE_OUTPUTS=outputs;
  restart(id);
  assert.equal(await coordinator().homeDeletionSupported(id),true);
  assert.deepEqual(await coordinator().purgeHome(id),{projectId:id,deleted:true});
  for (const bucket of [assets,outputs]) assert.deepEqual((await bucket.list({prefix:''})).objects,[]);
});

test('retained inventory verifies the asset binding and marker cleanup must finish before success',async t=>{
  const {id,env,coordinator,restart}=await fixture(t);
  const {PROJECT_ASSETS:assets,SOURCE_OUTPUTS:outputs}=env;
  const bytes=new TextEncoder().encode(JSON.stringify({schemaVersion:1,files:{'review.json':{}}}));
  const sha256=createHash('sha256').update(bytes).digest('hex');
  await coordinator().retainProjectInventory({kind:'review',sha256,bytes});
  env.PROJECT_ASSETS=outputs;
  restart(id);
  assert.equal(await coordinator().homeDeletionSupported(id),false);
  env.PROJECT_ASSETS=assets;
  restart(id);
  const stuck=t.mock.method(outputs,'delete',async ()=>{});
  await assert.rejects(coordinator().purgeHome(id),/cleanup incomplete/);
  stuck.mock.restore();
  assert.deepEqual((await assets.list({prefix:''})).objects,[]);
  restart(id);
  assert.equal(await coordinator().homeDeletionSupported(id),true);
  assert.deepEqual(await coordinator().purgeHome(id),{projectId:id,deleted:true});
  assert.deepEqual((await outputs.list({prefix:''})).objects,[]);
});

test('purge rejects bad bindings and out-of-scope listings and resumes safely after a failure',async t=>{
  const {id,coordinator,env,restart}=await fixture(t);
  const {PROJECT_ASSETS:assets}=env;
  const target='uploads/'+id+'/object', other='uploads/other/object';
  await assets.put(target,'private');
  await assets.put(other,'private');
  assert.equal(await coordinator().homeDeletionSupported(id),true);
  assert.equal(await coordinator().homeDeletionSupported('other'),false);
  await assert.rejects(coordinator().purgeHome('other'),/unavailable/);
  env.SOURCE_PROJECT_ID=id;
  await assert.rejects(coordinator().purgeHome(id),/unavailable/);
  delete env.SOURCE_PROJECT_ID;
  const outputs=env.SOURCE_OUTPUTS;
  delete env.SOURCE_OUTPUTS;
  await assert.rejects(coordinator().purgeHome(id),/unavailable/);
  env.SOURCE_OUTPUTS=outputs;
  const bad=t.mock.method(assets,'list',async ()=>({objects:[{key:other}],truncated:false}));
  await assert.rejects(coordinator().purgeHome(id),/Invalid home object/);
  bad.mock.restore();
  assert.ok(await assets.get(other));
  assert.ok(await assets.get(target));
  restart(id);
  assert.equal(coordinator().firstModelStatus().state,'unavailable');
  const fail=t.mock.method(assets,'delete',async ()=>{});
  await assert.rejects(coordinator().purgeHome(id),/cleanup incomplete/);
  fail.mock.restore();
  assert.deepEqual(await coordinator().purgeHome(id),{projectId:id,deleted:true});
  assert.ok(await assets.get(other));
  assert.equal(await assets.get(target),undefined);
});

// https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#transactionsync
test('native homes on a shared source backend recover atomically after a failed SQL purge',async t=>{
  const {id,coordinator,env,storage,restart}=await fixture(t,{createSourceAuthoring:sourceHostFromBindings});
  env.SOURCE_PROJECT_ID='original';
  env.SOURCE_ARTIFACTS={};
  assert.equal(await coordinator().homeDeletionSupported(id),true);
  const {sql}=storage(id);
  const exec=sql.exec;
  const fail=t.mock.method(sql,'exec',(query,...args)=>{
    if (query.startsWith('UPDATE project_registration') && JSON.parse(args[0]).deleted)
      throw Error('Lost storage');
    return exec(query,...args);
  });
  await assert.rejects(coordinator().purgeHome(id),/Lost storage/);
  fail.mock.restore();
  assert.ok(sql.exec("SELECT name FROM sqlite_master WHERE name='project_revisions'").length);
  restart(id);
  assert.equal(coordinator().firstModelStatus().state,'unavailable');
  assert.deepEqual(await coordinator().purgeHome(id),{projectId:id,deleted:true});
  assert.equal(sql.exec("SELECT name FROM sqlite_master WHERE name='project_revisions'").length,0);
});

test('deletion stops before touching assets if a table belongs to another home',async t=>{
  const {id,coordinator,storage,env}=await fixture(t);
  assert.equal(await coordinator().homeDeletionSupported(id),true);
  storage(id).sql.exec('INSERT INTO project_branches VALUES(?,?,?)','other','main','old');
  const key='uploads/'+id+'/private';
  await env.PROJECT_ASSETS.put(key,'private');
  assert.equal(await coordinator().homeDeletionSupported(id),false);
  await assert.rejects(coordinator().purgeHome(id),/unavailable/);
  assert.ok(await env.PROJECT_ASSETS.get(key));
});
