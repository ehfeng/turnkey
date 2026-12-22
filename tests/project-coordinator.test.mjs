import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { createProjectWorkflows } from '../server/project-workflows.mjs';
import {viewerFile, viewerManifest} from '../server/project-viewer-build.mjs';
import { createProjectCoordinator, createRetainedProjectBlobs, routeProjectRequest } from '../server/project-coordinator.mjs';

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==','base64');
const webp=Buffer.from('UklGRhwAAABXRUJQVlA4TBAAAAAvAkAAAAdQwChg/wMR0f8A','base64');
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
const initialState={repository:{commit:'a'.repeat(40)},viewer:{},design:{schemaVersion:1,geometryRevision:'a'.repeat(40),instances:[]}};
const mapped={id:'study',name:'Study',polygon:[[0,0],[1,0],[1,1]]};

function fixture(t,options={}) {
  const instances=new Map(), objects=new Map(), calls=[];
  const env={PROJECT_ASSETS:{
    async put(key,bytes,{sha256:digest}) {assert.equal(sha256(bytes),digest);objects.set(key,new Blob([bytes]));},
    async get(key) {const blob=objects.get(key);return blob ? {body:blob.stream(),size:blob.size} : null;},
    async delete(key) {objects.delete(key);},
  }};
  const staticFiles=new Map();
  function release(version) {
    const files={'design.html':'<script type="module" src="./bundle/editor.js"></script>',
      'bundle/editor.js':'export const release='+JSON.stringify(version)+';'};
    const manifest=viewerManifest(Object.entries(files).map(([name,body])=>viewerFile(name,body)));
    for (const [name,body] of Object.entries(files)) staticFiles.set(name,body);
    staticFiles.set('turnkey-viewer.json',JSON.stringify(manifest));
    return manifest.buildId;
  }
  release('first');
  env.ASSETS={fetch(request){let key=new URL(request.url).pathname.slice(1);
    if (key==='design.html') return Response.redirect(new URL('design',request.url),307);
    if (key==='design') key='design.html';
    return staticFiles.has(key)?new Response(staticFiles.get(key)):new Response(null,{status:404});}};
  const allowed=new Map([['iris','write'],['ash','read']]);
  const Coordinator=createProjectCoordinator({authorize(request,{projectId,action}) {
    const actor=request.headers.get('Authorization');
    calls.push([actor,projectId,action]);
    return allowed.has(actor) && (action==='read' || allowed.get(actor)==='write') ? {actor} : null;
  },...options});
  function getInstance(id) {
    if (!instances.has(id.name)) {
      const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
      const storage={sql:{exec:(q,...p)=>db.prepare(q).all(...p)},deadline:null,depth:0,
        getAlarm:async()=>storage.deadline,setAlarm:async value=>{storage.deadline=value;},
        transactionSync(fn) {
          const tag='tx_'+storage.depth++;
          db.exec('SAVEPOINT '+tag);
          try {const result=fn();db.exec('RELEASE '+tag);return result;}
          catch(e) {db.exec('ROLLBACK TO '+tag);db.exec('RELEASE '+tag);throw e;}
          finally {storage.depth--;}
        }};
      const ctx={id,storage};
      instances.set(id.name,{db,ctx,object:new Coordinator(ctx,env)});
    }
    return instances.get(id.name);
  }
  env.PROJECTS={idFromName:name=>({name,equals:other=>name===other.name}),get:id=>getInstance(id).object};
  function request(path,{projectId='house',actor='iris',method='GET',json,body,headers={}}={}) {
    return new Request('https://house.test/api/projects/'+projectId+'/'+path,{method,headers:{
      ...actor&&{Authorization:actor},...json&&{'Content-Type':'application/json'},...headers},body:json?JSON.stringify(json):body});
  }
  const fetch=(path,opts)=>routeProjectRequest(request(path,opts),env.PROJECTS);
  async function send(path,json,status=200) {
    const response=await fetch(path,{method:'POST',json});
    const data=await response.json();
    assert.equal(response.status,status,JSON.stringify(data));
    return data;
  }
  async function setup() {
    const image=await fetch('assets',{method:'POST',body:png});
    assert.equal(image.status,201);
    const asset=await image.json();
    const head=await send('setup',{branch:'main',operationId:'setup',state:initialState,floorPlan:{id:'map',assetId:asset.id,rooms:[mapped]}});
    return {asset,revisionId:head.revisionId};
  }
  const instance=()=>getInstance(env.PROJECTS.idFromName('house'));
  return {env,staticFiles,release,objects,calls,allowed,instance,Coordinator,request,fetch,send,setup};
}

test('only authorized source work schedules an optional background startup on the coordinator',async t=>{
  const tasks=[];
  let hints=0;
  const f=fixture(t,{createSourceAuthoring:()=>({
    repository:{id:'loft',initialCommit:'a'.repeat(40)},build(){},
    prewarm(){hints++;throw Error('Compute unavailable');}
  })});
  const {ctx}=f.instance();
  ctx.waitUntil=function(task) { assert.equal(this,ctx);tasks.push(task); };
  const {revisionId}=await f.setup();
  const open={branch:'main',fromRevisionId:revisionId,operationId:'open'};
  const endpoint='tools/open_working_copy';
  assert.equal((await f.fetch('session',{actor:'ash'})).status,200);
  assert.equal((await f.fetch(endpoint,{method:'POST',actor:'ash',json:open})).status,401);
  assert.equal(hints,0);
  const result=await f.send(endpoint,open);
  assert.equal(result.baseRevisionId,revisionId);
  assert.equal(tasks.length,1);
  await Promise.all(tasks);
  const later=Date.now()+120_000;
  t.mock.method(Date,'now',()=>later);
  assert.deepEqual(await f.send(endpoint,open),result);
  assert.equal(hints,1);
  await f.send(endpoint,{...open,operationId:'next'});
  assert.equal(hints,2);
  await Promise.all(tasks);
});

test('one project owns its authenticated HTTP, MCP, R2 content and persistent SQLite session',async t=>{
  const f=fixture(t);
  const {asset,revisionId}=await f.setup();
  assert.equal((await f.fetch('session',{actor:''})).status,401);
  assert.equal((await (await f.fetch('session',{actor:'ash'})).json()).canEdit,false);
  assert.equal((await f.fetch('assets',{actor:'ash',method:'POST',body:png})).status,401);
  assert.equal((await f.fetch('assets/'+asset.sha256,{projectId:'elsewhere'})).status,404);
  assert.equal((await f.fetch('blobs/'+asset.sha256,{actor:''})).status,401);
  assert.deepEqual(Buffer.from(await (await f.fetch('assets/'+asset.sha256)).arrayBuffer()),png);
  assert.equal((await f.instance().object.fetch(f.request('session',{projectId:'elsewhere'}))).status,404);
  const result=await f.fetch('mcp',{method:'POST',headers:{Accept:'application/json,text/event-stream'},json:{jsonrpc:'2.0',id:1,method:'tools/call',
    params:{name:'create_design_checkpoint',arguments:{projectId:'house',name:'First map',revisionId,operationId:'checkpoint'}}}});
  const checkpoint=(await result.json()).result.structuredContent;
  assert.equal(checkpoint.revisionId,revisionId);
  const instance=f.instance();
  instance.object=new f.Coordinator(instance.ctx,f.env);
  assert.equal((await (await f.fetch('checkpoints/'+checkpoint.id)).json()).name,'First map');
  assert.equal((await f.fetch('session',{headers:{Origin:'https://other.test'}})).status,403);
});

test('MCP accepts inline images and file attachments as exact project assets on an existing coordinator',async t=>{
  const f=fixture(t);
  const rpc=async (method,params,actor='iris')=>{
    const response=await f.fetch('mcp',{actor,method:'POST',headers:{Accept:'application/json,text/event-stream'},
      json:{jsonrpc:'2.0',id:1,method,params}});
    const reply=await response.json();
    return reply.result ?? reply.error;
  };
  const call=async (name,input,actor)=>{
    const result=await rpc('tools/call',{name,arguments:{projectId:'house',...input}},actor);
    return result.structuredContent ?? result;
  };
  const tool=(await rpc('tools/list',{})).tools.find(tool=>tool.name==='upload_project_image');
  assert.deepEqual(tool._meta['openai/fileParams'],['file']);
  // ChatGPT fills two required fields. The other two must be declared, but can
  // be absent at runtime. https://developers.openai.com/plugins/reference#define-file-inputs
  const fileSchema=tool.inputSchema.properties.file;
  assert.deepEqual(Object.keys(fileSchema.properties).sort(),['download_url','file_id','file_name','mime_type']);
  assert.deepEqual(fileSchema.required.sort(),['download_url','file_id']);
  assert.equal(tool.annotations.readOnlyHint,false);
  const upload=(input,actor)=>call('upload_project_image',input,actor);
  const plan=await upload({imageBase64:png.toString('base64')});
  assert.equal(plan.id,'image:'+sha256(png));
  const setup=await call('initialize_project',{branch:'main',operationId:'setup',state:initialState,
    floorPlan:{id:'east',assetId:plan.id,rooms:[mapped]}});
  assert.ok(setup.revisionId);
  const file={file_id:'selected-picture',download_url:'https://files.oaiusercontent.com/selected-picture?signature=example'};
  const download=t.mock.method(globalThis,'fetch',async (url,init)=>{
    assert.equal(String(url),file.download_url);
    assert.equal(init.redirect,'error');
    assert.equal(init.credentials,'omit');
    assert.equal(init.headers,undefined);
    return new Response(webp);
  });
  assert.equal((await upload({file},'ash')).data.code,'unauthorized');
  assert.equal(download.mock.callCount(),0);
  assert.equal((await upload({file:{...file,download_url:'https://other.example/photo'}})).error.code,'unsupported_file_origin');
  assert.equal((await upload({file,imageBase64:'abcd'})).error.code,'invalid_arguments');
  assert.equal((await upload({})).error.code,'invalid_arguments');
  assert.equal((await upload({imageBase64:'%%%'})).error.code,'invalid_image');
  assert.equal(download.mock.callCount(),0);
  const side=await upload({file});
  assert.deepEqual([side.id,side.mimeType,side.width,side.height],['image:'+sha256(webp),'image/webp',3,2]);
  assert.deepEqual(await upload({imageBase64:webp.toString('base64')}),side);
  assert.deepEqual(Buffer.from(await (await f.fetch('assets/'+side.sha256)).arrayBuffer()),webp);
  assert.equal((await f.fetch('assets/'+side.sha256,{projectId:'other'})).status,404);
  const receipt=await call('save_pins',{branch:'main',baseRevisionId:setup.revisionId,operationId:'save',
    roomId:mapped.id,items:[{assetId:side.id,title:'Measured corner',role:'current_photo'}]});
  assert.equal(receipt.results[0].status,'created');
  assert.equal((await call('get_pin',{revisionId:receipt.revisionId,pinId:receipt.results[0].pinId})).pin.assetId,side.id);
  download.mock.mockImplementation(async ()=>Response.redirect('https://other.example/image'));
  assert.equal((await upload({file})).error.code,'attachment_unavailable');
  download.mock.mockImplementation(async ()=>new Response(webp,{headers:{'Content-Length':String(33*1024*1024)}}));
  assert.equal((await upload({file})).error.code,'too_large');
  const block=new Uint8Array(1024*1024);
  let chunks=0,canceled=false;
  download.mock.mockImplementation(async ()=>new Response(new ReadableStream({
    pull(controller) { chunks++; controller.enqueue(block); },
    cancel() { canceled=true; },
  })));
  assert.equal((await upload({file})).error.code,'too_large');
  assert.ok(canceled && chunks<=34);
  download.mock.mockImplementation(async ()=>new Response('not image bytes'));
  assert.equal((await upload({file})).error.code,'invalid_image');
});

test('exact writes reject forged and expired images, missing retained files and provenance changes before advancing the head',async t=>{
  const f=fixture(t), {asset,revisionId}=await f.setup();
  const snap=await (await f.fetch('branches/main/snapshot')).json();
  async function reject(id,mutate,status=400) {
    const state=structuredClone(snap.revision.state);mutate(state);
    const result=await f.send('commits',{branch:'main',operationId:id,expectedHeadRevisionId:revisionId,state},status);
    assert.equal((await (await f.fetch('branches/main/snapshot')).json()).cursor,snap.cursor);
    return result.error.code;
  }
  assert.equal(await reject('forged',s=>{s.boards.assets[0].storageKey='somewhere';}),'unverified_image');
  assert.equal(await reject('missing-sha',s=>{s.viewer.packageSha256='b'.repeat(64);}), 'unverified_blob');
  assert.equal(await reject('missing-image',s=>{s.records={evidence:[{id:'photo',assetId:'image:'+'d'.repeat(64)}]};}), 'unverified_blob');
  assert.equal(await reject('missing-permit-artifact',s=>{s.records={permits:[{id:'permit',frozenRelease:{revisionId,artifacts:[{sha256:'0'.repeat(64)}]}}]};}), 'unverified_blob');
  assert.equal(await reject('repository',s=>{s.repository.commit='c'.repeat(40);},409),'geometry_validation_required');
  const result=await f.fetch('assets',{method:'POST',body:webp});const orphan=await result.json();
  const {db,ctx}=f.instance();
  db.prepare('UPDATE project_uploads SET expires=0 WHERE project=?').run('house');
  assert(ctx.storage.deadline>Date.now());
  ctx.storage.deadline=null;
  await new f.Coordinator(ctx,f.env).alarm();
  assert.equal((await f.fetch('assets/'+orphan.sha256)).status,404);
  assert.deepEqual(Buffer.from(await (await f.fetch('assets/'+asset.sha256)).arrayBuffer()),png);
  assert.equal(await reject('after-cleanup',s=>s.boards.assets.push(orphan)),'unverified_image');
});

test('trusted portable imports verify digests, serve registered objects and retain exact decoded board metadata',async t=>{
  const f=fixture(t);
  const bytes=new TextEncoder().encode('source evidence');
  const blobs=createRetainedProjectBlobs({projectId:'house',sql:f.instance().ctx.storage.sql,bucket:f.env.PROJECT_ASSETS});
  await assert.rejects(blobs.put({sha256:'a'.repeat(64),byteLength:bytes.byteLength,mimeType:'text/plain'},bytes),{code:'digest_mismatch'});
  const manifest={sha256:sha256(bytes),byteLength:bytes.length,mimeType:'text/plain'};
  await blobs.put(manifest,bytes); await blobs.put(manifest,bytes);
  await blobs.put({sha256:sha256(png),byteLength:png.length,mimeType:'image/png'},png,{boardImage:true});
  const revision=await f.send('setup',{operationId:'restore',branch:'main',
    state:{...initialState,records:{evidence:[{id:'one',...manifest}]}},floorPlan:{id:'floor',assetId:'image:'+sha256(png),rooms:[mapped]}});
  assert(revision.revisionId);
  const result=await f.fetch('blobs/'+manifest.sha256);
  assert.equal(result.headers.get('Content-Disposition'),'attachment');
  assert.equal(await result.text(),'source evidence');
  assert.equal((await f.fetch('blobs/'+manifest.sha256,{projectId:'another'})).status,404);
  assert.equal((await f.fetch('blobs/'+manifest.sha256,{actor:''})).status,401);
  assert.equal((await f.fetch('assets/'+sha256(png))).status,200);
  assert.deepEqual(await (await f.fetch('blobs/'+manifest.sha256,{method:'HEAD'})).text(),'');
});

test('optional workflows run on project-scoped alarms after membership authorizes the project',async t=>{
  const actions=[];
  const f=fixture(t,{createWorkflows:({projectId})=>({projectId,subscriptionsEnabled:true,runnerEnabled:false,
    dispatch:()=>actions.push('dispatch'),runPending:()=>actions.push('runPending')})});
  const {ctx}=f.instance();
  await f.fetch('session',{actor:''});
  assert.equal(ctx.storage.deadline,null);
  await f.fetch('session');
  assert(ctx.storage.deadline>Date.now());
  ctx.storage.deadline=null;
  await new f.Coordinator(ctx,f.env).alarm();
  assert.deepEqual(actions,['dispatch','runPending']);
  assert(ctx.storage.deadline>Date.now());
});

test('a live socket receives committed changes and rechecks membership before subsequent delivery',async t=>{
  const f=fixture(t), {revisionId}=await f.setup();
  const snap=await (await f.fetch('branches/main/snapshot')).json();
  const received=[], closed=[];
  const socket=new EventTarget();
  Object.assign(socket,{accept(){},send:s=>received.push(JSON.parse(s)),close:code=>closed.push(code)});
  const original=globalThis.Response, pair=globalThis.WebSocketPair;
  globalThis.WebSocketPair=class {constructor(){this[0]={};this[1]=socket;}};
  globalThis.Response=class extends original {
    constructor(body,init) {
      if (init?.status===101) return {status:101,webSocket:init.webSocket};
      super(body,init);
    }
  };
  t.after(()=>{globalThis.Response=original;if(pair)globalThis.WebSocketPair=pair;else delete globalThis.WebSocketPair;});
  const path='branches/main/subscribe?cursor='+encodeURIComponent(snap.cursor), headers={Upgrade:'websocket'};
  assert.equal((await f.fetch(path,{actor:'ash',headers})).status,101);
  const state=snap.revision.state;
  state.viewer.version=2;
  const first=await f.send('commits',{branch:'main',operationId:'first',expectedHeadRevisionId:revisionId,state});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(received.at(-1)?.changes[0].revisionId,first.revisionId);
  f.allowed.delete('ash');
  state.viewer.version=3;
  await f.send('commits',{branch:'main',operationId:'second',expectedHeadRevisionId:first.revisionId,state});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(closed,[1008]);
  assert.equal(received.length,1);
  assert.equal((await f.fetch(path,{actor:'ash',headers})).status,401);
});

test('optional coordinator alarm delivers a signed model request, resumes after replacement and publishes its verified completion',async t=>{
  let f,webhooks=0,submissions=0;
  f=fixture(t,{createWorkflows:context=>createProjectWorkflows({...context,
    subscriptions:[{id:'local-test',url:'https://house.test/api/projects/house/callbacks/runner',secret:'a'.repeat(36),types:['room.model_update_requested']}],
    send:async request=>{webhooks++;return routeProjectRequest(request,f.env.PROJECTS);},
    provider:{submit:async({job})=>{submissions++;return {providerRequestId:'provider:'+job.id};},verifyCompletion:({headers})=>headers.get('Test-Provider')==='yes'}
  })});
  const image=await (await f.fetch('assets',{method:'POST',body:png})).json();
  const model={schemaVersion:1,levels:[{id:'main-floor',name:'Main floor',elevationMm:0}],rooms:[{id:'study',name:'Study',levelId:'main-floor',polygonMm:[[0,0],[4000,0],[4000,3000],[0,3000]]}],walls:[{id:'west-wall',roomIds:['study'],startMm:[0,0],endMm:[0,3000],thicknessMm:150,heightMm:2800}],openings:[]};
  const seed=await f.send('setup',{branch:'main',operationId:'setup',state:{...initialState,model},floorPlan:{id:'floor',assetId:image.id,rooms:[mapped]}});
  const receipt=await f.send('jobs/model-updates',{branch:'main',expectedHeadRevisionId:seed.revisionId,operationId:'job',roomId:'study',instruction:'Add the proposed window.'});
  const instance=f.instance();instance.ctx.storage.deadline=null;
  instance.object=new f.Coordinator(instance.ctx,f.env);
  await instance.object.alarm();assert(instance.ctx.storage.deadline);
  const job=await (await f.fetch('jobs/'+receipt.jobId,{actor:'ash'})).json();assert.equal(job.status,'running');
  const body={jobId:job.id,providerRequestId:job.providerRequestId,completionId:'complete',edits:[{type:'add_window',id:'w',wallId:'west-wall',offsetMm:200,sillMm:600,widthMm:800,heightMm:1000}]};
  for(let i=0;i<2;i++) assert.equal((await f.fetch('callbacks/provider',{method:'POST',json:body,actor:'',headers:{'Test-Provider':'yes'}})).status,202);
  const result=await (await f.fetch('jobs/'+job.id)).json();assert.equal(result.status,'completed');
  assert.equal(result.proposal.revisionId,result.preview.revisionId);
  await instance.object.alarm();assert.equal(webhooks,1);assert.equal(submissions,1);
});


test('only trusted complete renderer builds can execute in an authenticated revision-pinned viewer',async t=>{
  const f=fixture(t), firstBuild=JSON.parse(f.staticFiles.get('turnkey-viewer.json')).buildId;
  const {revisionId}=await f.setup();
  const state=(await (await f.fetch('revisions/'+revisionId)).json()).state;
  assert.equal(state.viewer.buildId,firstBuild);
  const path='viewers/'+firstBuild+'/';
  assert.match(await (await f.fetch(path+'design.html')).text(),/\.\/bundle\/editor\.js/);
  assert.equal((await f.fetch(path+'bundle/editor.js',{actor:'',method:'HEAD'})).status,401);
  assert.equal((await f.fetch(path+'design.html',{actor:''})).status,401);
  assert.equal((await f.fetch(path+'bundle/editor.js',{projectId:'other'})).status,404);
  assert.equal((await f.fetch(path+'unregistered.js')).status,404);
  const saved=await (await f.fetch(path+'bundle/editor.js')).text();
  const untrusted=structuredClone(state);untrusted.viewer.buildId='0'.repeat(64);
  const bad=await f.send('commits',{branch:'main',expectedHeadRevisionId:revisionId,operationId:'change-viewer',state:untrusted},400);
  assert.equal(bad.error.code,'unverified_viewer');
  f.release('second');
  f.instance().object=new f.Coordinator(f.instance().ctx,f.env);
  assert.equal(await (await f.fetch(path+'bundle/editor.js')).text(),saved);
  const get=await f.fetch(path+'bundle/editor.js',{method:'HEAD'});
  assert.equal(get.headers.get('Content-Type'),'application/javascript');
  assert.equal(await get.text(),'');
  const newProject='partial';
  const img=await (await f.fetch('assets',{projectId:newProject,method:'POST',body:png})).json();
  const input={branch:'main',operationId:'new',state:initialState,floorPlan:{id:'plan',assetId:img.id,rooms:[mapped]}};
  const original=f.staticFiles.get('bundle/editor.js');
  f.staticFiles.set('bundle/editor.js',original.replace('second','forged'));
  const failed=await f.fetch('setup',{projectId:newProject,method:'POST',json:input});
  assert.equal(failed.status,400);
  assert.deepEqual((await (await f.fetch('branches',{projectId:newProject})).json()).branches,[]);
  f.staticFiles.set('bundle/editor.js',original);
  const retry=await f.fetch('setup',{projectId:newProject,method:'POST',json:input});
  assert.equal(retry.status,200,await retry.clone().text());
});

test('authenticated retained files revalidate without reading object bodies',async t=>{
  const f=fixture(t);
  const {revisionId}=await f.setup();
  const revision=await (await f.fetch('revisions/'+revisionId)).json();
  const script=f.staticFiles.get('bundle/editor.js'), hash=sha256(script);
  const paths=['viewers/'+revision.state.viewer.buildId+'/bundle/editor.js','blobs/'+hash];
  const bucket=f.env.PROJECT_ASSETS, get=bucket.get.bind(bucket);
  let gets=0, heads=0;
  bucket.get=key=>{gets++;return get(key);};
  bucket.head=key=>{heads++;const file=f.objects.get(key);return file && {size:file.size};};
  for (const path of paths) {
    const fresh=await f.fetch(path);
    const etag=fresh.headers.get('ETag');
    assert.equal(etag,'"'+hash+'"');
    assert.equal(await fresh.text(),script);
    const headers={'If-None-Match':'"other", W/'+etag};
    const cached=await f.fetch(path,{headers});
    assert.equal(cached.status,304);
    assert.equal(cached.headers.get('Cache-Control'),'private, no-cache');
    assert.equal(cached.headers.get('Vary'),'Authorization, Cookie');
    assert.equal(cached.headers.get('ETag'),etag);
    assert.equal(await cached.text(),'');
    assert.equal((await f.fetch(path,{headers,actor:''})).status,401);
    const head=await f.fetch(path,{method:'HEAD'});
    assert.equal(head.headers.get('Content-Length'),String(Buffer.byteLength(script)));
    assert.equal(await head.text(),'');
    assert.equal(await (await f.fetch(path,{headers:{'If-None-Match':'"stale"'}})).text(),script);
  }
  assert.deepEqual({gets,heads},{gets:4,heads:4});
  f.objects.delete('projects/house/blobs/'+hash);
  for (const path of paths) assert.equal((await f.fetch(path,{headers:{'If-None-Match':'*'}})).status,503);
});
