import assert from 'node:assert/strict';
import test from 'node:test';
import {createCloudflareSourceHost} from '../server/source-cloudflare.mjs';
import {createSourceComputeServer} from '../server/source-compute-node.mjs';
import {verifiedInventory} from '../server/source-inventory.mjs';
import {digest,dispatch,remote,repositoryId,runtimeDigest} from './fixtures/asset-transfer.mjs';

function fixture(t) {
  const server=createSourceComputeServer({remotes:{[repositoryId]:remote},runtimeDigest});
  t.after(()=>server.close());
  const storage=new Map(),requests=[];
  const prefix='turnkey-source/foundry/';
  const sources={
    'index.html':'<main><canvas width="640" height="480"></canvas></main><p id="status">Loading</p><script src="viewer.js"></script>',
    'scene.json':'{}','viewer.css':'main{display:block}',
    'viewer.js':`const ctx=document.querySelector('canvas').getContext('2d');
      ctx.fillStyle=new URL(location).searchParams.get('orbitDeg')==='180'?'red':'blue';
      ctx.fillRect(0,0,640,480);document.getElementById('status').hidden=true;`
  };
  const files={};
  for (const [name,bytes] of Object.entries(sources)) {
    files[name]=digest(bytes);
    storage.set(prefix+'files/'+files[name],bytes);
  }
  const outputId=digest(JSON.stringify(files));
  const manifestPath=prefix+'manifests/'+outputId;
  storage.set(manifestPath,JSON.stringify({files}));
  const options={projectId:'foundry',runtimeDigest,id:repositoryId,name:'sculpture',initialCommit:'0'.repeat(40),
    artifacts:{get(){assert.fail('A camera change must not read Git');}},previewOrigin:'https://preview.invalid',
    previewSecret:'m'.repeat(48),retained:{get(){assert.fail('A render must not access builder inputs');}},
    bucket:{put(){assert.fail('Stills do not write scene outputs');},async get(key){
      return storage.has(key) ? new Response(storage.get(key)) : null;
    }},
    compute:{async fetch(request) {
      requests.push(request.method+' '+new URL(request.url).pathname);
      return dispatch(server,request);
    }}};
  const host=createCloudflareSourceHost(options);
  return {server,options,host,files,requests,storage,prefix,manifestPath,input:{cacheOwner:'artist',outputId,roomId:'hall'}};
}

test('camera requests fail closed on bad manifests, wrong receipts and unavailable compute',async t=>{
  const {options,input,storage,manifestPath,host,requests,files}=fixture(t);
  const render=response=>createCloudflareSourceHost({...options,compute:{fetch:async()=>response}}).renderStill(input);
  assert.equal(await render(new Response('Unknown operation',{status:404})),null);
  await assert.rejects(render(new Response('Busy',{status:503})),/Busy/);
  for(const changes of [{outputId:digest('different')},{runtimeDigest:digest('old')},{runtimeDigest:undefined}])
    await assert.rejects(render(Response.json({status:'ready',outputId:input.outputId,runtimeDigest,...changes})),/Mismatched/);
  assert.equal(await host.renderStill({...input,outputId:'../bad'}),null);
  storage.set(manifestPath,JSON.stringify({files:{...files,'viewer.js':digest('other')}}));
  await assert.rejects(host.renderStill(input),/invalid output inventory/);
  assert.deepEqual(requests,[]);
  for(const invalid of [{...files,'../viewer.js':digest('script')},{...files,'viewer.css':'bad'},{}]) {
    await assert.rejects(verifiedInventory(digest(JSON.stringify(invalid)),invalid),/invalid output inventory/);
  }
});

test('a cold render verifies retained bytes and always cleans up the upload job',async t=>{
  const {host,input,files,prefix,storage,requests}=fixture(t);
  storage.set(prefix+'files/'+files['viewer.js'],'replaced');
  await assert.rejects(host.renderStill(input),/digest mismatch/i);
  assert.ok(requests.includes('POST /render'));
  assert.match(requests.at(-1),/^DELETE \/jobs\//);
});

test('the private renderer binds repository, runtime, output and owner before loading a browser',async t=>{
  const {server,input}=fixture(t);
  const render=changes=>dispatch(server,new Request('http://compute/render',{method:'POST',
    body:JSON.stringify({...input,repositoryId,runtimeDigest,cacheOwner:digest('owner'),...changes})}));
  assert.equal((await (await render({})).json()).status,'missing');
  for (const changes of [{repositoryId:'other'},{runtimeDigest:'wrong'},{jobId:'expired'}])
    assert.equal((await render(changes)).status,409);
  for (const changes of [{cacheOwner:'invalid'},{outputId:'invalid'},{orbitDeg:361}])
    assert.equal((await render(changes)).status,400);
});

test('cold and warm hosted views render the requested angle from the same authorized scene',
  {skip:!process.env.TURNKEY_SOURCE_BROWSER},async t=>{
    const {decodeJpg}=await import('image-in-browser');
    const {host,input,requests,storage,prefix,files}=fixture(t);
    for(const orbitDeg of [0,180]) {
      const result=await host.renderStill({...input,orbitDeg});
      assert.equal(result.profile.warm,orbitDeg===180);
      const image=decodeJpg({data:Buffer.from(result.data,'base64')});
      const {r,b}=image.getPixel(320,240);
      assert.ok(orbitDeg ? r>240&&b<10 : b>240&&r<10);
      if(!orbitDeg) {
        assert.equal(requests.filter(r=>r.startsWith('PUT ')).length,4);
        requests.length=0;
      }
    }
    assert.deepEqual(requests,['POST /render']);
    storage.delete(prefix+'files/'+files['viewer.js']);
    assert.equal(await host.renderStill({...input,cacheOwner:'other'}),null);
  });

test('a retained scene change transfers only new content, scoped to the editor',async t=>{
  const {chromium}=await import('playwright-core');
  t.mock.method(chromium,'launch',async()=>({
    newContext:async()=>({
      route:async()=>{},newPage:async()=>({goto:async()=>{},waitForFunction:async()=>({jsonValue:async()=>'/9j/fixture'})})
    }),close:async()=>{}
  }));
  const {host,input,files,prefix,storage,requests,options}=fixture(t);
  const reads=[];
  const get=options.bucket.get;
  options.bucket.get=async key=>{
    if(key.startsWith(prefix+'files/')) reads.push(key.slice((prefix+'files/').length));
    return get(key);
  };
  function revision(scene,mesh) {
    const put=bytes=>{
      const hash=digest(bytes);
      storage.set(prefix+'files/'+hash,bytes);
      return hash;
    };
    const inventory={['blobs/'+digest('a')]:put('shared glass'),['blobs/'+digest('b')]:put('shared glass'),
      ['blobs/'+digest('c')]:put(mesh),...files,'scene.json':put(scene)};
    const ordered=Object.fromEntries(Object.keys(inventory).sort().map(name=>[name,inventory[name]]));
    const outputId=digest(JSON.stringify(ordered));
    storage.set(prefix+'manifests/'+outputId,JSON.stringify({files:ordered}));
    return {...input,outputId};
  }
  async function render(request,count) {
    const {profile}=await host.renderStill(request);
    assert.equal(profile.transferredFiles,count);
    assert.equal(profile.reusedFiles,6-count);
    assert.equal(requests.filter(r=>r.startsWith('PUT ')).length,count);
    requests.length=0;
    assert.equal(reads.length,count);
    return reads.splice(0).sort();
  }
  const original=revision('v1','spruce');
  await render(original,6);
  const moved=revision('v2','spruce');
  assert.deepEqual(await render(moved,1),[digest('v2')]);
  assert.deepEqual(await render(moved,0),[]);
  assert.deepEqual(await render(revision('v3','birch'),2),[digest('v3'),digest('birch')].sort());
  await render({...moved,cacheOwner:'other'},6);
});

test('render upload negotiation rejects mismatched inventories and supports earlier servers',async t=>{
  const {options,input,files}=fixture(t);
  const uploaded=[],cleaned=[];
  const render=reply=>createCloudflareSourceHost({...options,compute:{async fetch(request) {
    const path=new URL(request.url).pathname;
    if(path==='/render') {
      const {jobId,outputId,files:inventory}=await request.json();
      if(jobId) assert.deepEqual(inventory,files);
      return Response.json({outputId,runtimeDigest,...(jobId?{status:'ready',still:{}}:{status:'missing'})});
    }
    if(request.method==='PUT') uploaded.push(path.split('/').at(-1));
    if(request.method==='DELETE') cleaned.push(path);
    if(request.method!=='POST') return Response.json({});
    const id=path.split('/').at(-1);
    return Response.json(reply ? {id,renderOutputId:input.outputId,runtimeDigest,missingAssets:[],...reply} : {id});
  }}}).renderStill(input);
  for(const invalid of [{id:'other'},{renderOutputId:digest('other')},{runtimeDigest:digest('other')},
    {missingAssets:[digest('unrelated')]},{missingAssets:[files['viewer.js'],files['viewer.js']]},{missingAssets:null}])
    await assert.rejects(render(invalid),/Invalid render asset inventory/);
  assert.equal(cleaned.length,6);
  assert.deepEqual(uploaded,[]);
  assert.equal((await render()).profile.transferredFiles,4);
  assert.deepEqual(uploaded.sort(),Object.values(files).sort());
});
