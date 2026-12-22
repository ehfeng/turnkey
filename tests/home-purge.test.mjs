import assert from 'node:assert/strict';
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

test('purge rejects bad bindings and out-of-scope listings and resumes safely after a failure',async t=>{
  const {id,coordinator,env,restart}=await fixture(t);
  const {PROJECT_ASSETS:assets}=env;
  const target='uploads/'+id+'/object', other='uploads/other/object';
  await assets.put(target,'private');
  await assets.put(other,'private');
  assert.equal(coordinator().homeDeletionSupported(id),true);
  assert.equal(coordinator().homeDeletionSupported('other'),false);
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
  assert.equal(coordinator().homeDeletionSupported(id),true);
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
  assert.equal(coordinator().homeDeletionSupported(id),true);
  storage(id).sql.exec('INSERT INTO project_branches VALUES(?,?,?)','other','main','old');
  const key='uploads/'+id+'/private';
  await env.PROJECT_ASSETS.put(key,'private');
  assert.equal(coordinator().homeDeletionSupported(id),false);
  await assert.rejects(coordinator().purgeHome(id),/unavailable/);
  assert.ok(await env.PROJECT_ASSETS.get(key));
});
