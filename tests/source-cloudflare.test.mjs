import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createCloudflareSourceHost,serveCloudflareSourcePreview,sourceHostFromBindings} from '../server/source-cloudflare.mjs';
import {SourceCompute} from '../server/source-container.mjs';
import {createSourceComputeServer} from '../server/source-compute-node.mjs';

const digest=value=>createHash('sha256').update(value).digest('hex');
test('bindings explicitly opt into private prewarm and send no project data or credentials',async()=>{
  const requests=[];
  const compute={async fetch(req){requests.push(req);return Response.json({ok:true});}};
  const env={SOURCE_PROJECT_ID:'orchard',SOURCE_ARTIFACTS:{},SOURCE_REPOSITORY_NAME:'loft',SOURCE_REPOSITORY_ID:'studio',
    SOURCE_RUNTIME_SHA256:digest('runtime'),SOURCE_COMPUTE:{get:()=>compute,idFromName:name=>name},
    SOURCE_OUTPUTS:{put(){}},SOURCE_INITIAL_COMMIT:'c'.repeat(40),SOURCE_PREVIEW_ORIGIN:'https://preview.invalid',
    SOURCE_PREVIEW_SECRET:'secret'.repeat(8)};
  const host=()=>sourceHostFromBindings({env,projectId:'orchard',retained:{get(){}}});
  for(const option of [undefined,false,'true']) {
    env.SOURCE_PREWARM=option;
    assert.equal(host().prewarm,undefined);
  }
  env.SOURCE_PREWARM=true;
  const target=host();
  assert.equal(requests.length,0);
  await target.prewarm();
  assert.equal(requests.length,1);
  assert.equal(requests[0].url,'http://private-compute/prewarm');
  assert.equal(requests[0].method,'POST');
  assert.equal(requests[0].body,null);
  assert.equal(requests[0].headers.has('authorization'),false);
});

test('private source preview binds a retained inventory to an authorized actor, output and isolated origin',async t=>{
  const events=[];
  t.mock.method(console,'info',entry=>events.push(entry));
  const secret='p'.repeat(48);
  const storage=new Map();
  const bucket={
    head:async key=>storage.has(key),
    put:async(key,body,opts)=>{const bytes=Buffer.from(await new Response(body).arrayBuffer());if(opts) assert.equal(digest(bytes),opts.sha256);storage.set(key,bytes);},
    get:async key=>storage.has(key)?new Response(storage.get(key)):null
  };
  const files={'index.html':'html','scene.json':'{"s":1}','viewer.css':'css','viewer.js':'js'};
  const inventory=Object.fromEntries(Object.entries(files).map(([name,value])=>[name,digest(value)]));
  const outputId=digest(JSON.stringify(inventory));
  let revoked=false;
  const repo={info:async()=>({id:'private',remote:'https://example.invalid/private'}),createToken:async()=>({id:'t',plaintext:'ephemeral'}),
    revokeToken:async id=>{assert.equal(id,'t');revoked=true;}};
  const runtimeDigest=digest('turnkey-release');
  const profile={incremental:{eligible:2,reused:1,rebuilt:2,handoffHits:1,parts:[{partId:'private-mesh'}]},
    elapsedMs:71,metrics:{workerCpuMs:52},work:{builderRuns:2,builderInputBytes:129,serializeOutputMs:4,
      builderOutputBytes:136,builderExecMs:7,secret:'private-mesh'},
    geometry:{rebuiltBytes:120,preparedHits:1,preparedBytes:356,analysisHits:-1,analysisMisses:'private-mesh'},
    completedStagesMs:{'Run source builders':25,'Validate placements':15,'Assemble geometry':21}};
  const renderWarnings=[{kind:'coplanar_overlap',owners:['screen','panel'],pointM:[0,1,0],areaM2:1,message:'Check the panel.'}];
  const requests=[];
  let runningRelease=runtimeDigest,missingRoomMarker=false;
  const compute={async fetch(req){
    const path=new URL(req.url).pathname;
    if(path.endsWith('/build')) {
      const input=await req.json();
      assert.equal(input.token,'ephemeral');
      requests.push(input);
      const draft=input.draftRoomId && !missingRoomMarker ? {draftPreview:true,draftRoomId:input.draftRoomId} : {renderWarnings};
      return Response.json({status:'ready',...draft,runtimeDigest:runningRelease,manifest:{files:inventory},outputId,roomFingerprints:{atelier:digest('room')},profile});
    }
    if(path.includes('/output/')) {
      const bytes=files[path.split('/').at(-1)];
      return new Response(bytes,{headers:{'Content-Length':String(bytes.length)}});
    }
    return Response.json({});
  }};
  const previewOrigin='https://preview.invalid';
  const host=createCloudflareSourceHost({projectId:'atelier',artifacts:{get:async()=>repo},name:'house',id:'private',initialCommit:'c'.repeat(40),compute,
    runtimeDigest,bucket,retained:{get:async()=>null},previewOrigin,previewSecret:secret});
  const input={projectId:'atelier',sourceCommit:'c'.repeat(40),state:{}};
  const extensions={'studio.lights':{schemaVersion:1,dependsOn:[],data:{note:'private'}}};
  const result=await host.build({...input,state:{extensions},cacheOwner:'invited'});
  assert.deepEqual(requests[0].state,{});
  assert.equal(result.outputId,outputId);assert.ok(revoked);
  assert.deepEqual(result.profile,profile);
  assert.deepEqual(result.renderWarnings,renderWarnings);
  assert.equal(requests[0].cacheOwner,digest(JSON.stringify(['atelier','invited'])));
  assert.equal(requests[0].cleanBuild,false);
  await host.build({...input,cacheOwner:'neighbor',cleanBuild:true});
  assert.notEqual(requests[1].cacheOwner,requests[0].cacheOwner);
  assert.equal(requests[1].cleanBuild,true);
  await host.build(input);
  assert.ok(!Object.hasOwn(requests[2],'cacheOwner'));
  const reads=[],draftDetail={shelf:{maxTextureSize:384}};
  const configured=createCloudflareSourceHost({projectId:'atelier',artifacts:{get:async()=>repo},name:'house',id:'private',
    initialCommit:'c'.repeat(40),compute,runtimeDigest,bucket,retained:{get:async hash=>{reads.push(hash);return null;}},
    previewOrigin,previewSecret:secret,roomDrafts:true,draftDetail});
  const roomRequest={...input,draftPreview:true,view:{roomId:'loft'},state:{
    model:{rooms:[{id:'loft'},{id:'shop'}],meshes:['loft','shop'].map(roomId=>({id:roomId,roomId,assetRevision:digest(roomId)}))}}};
  const scoped=await configured.build({...roomRequest,deferValidation:true});
  assert.equal(requests.at(-1).deferValidation,true);
  assert.equal(scoped.renderWarnings,undefined);
  assert.equal(configured.roomDrafts,true);
  assert.equal(scoped.draftRoomId,'loft');
  assert.deepEqual(reads.splice(0),[digest('loft')]);
  assert.deepEqual(requests.at(-1).draftDetail,draftDetail);
  await configured.build({...roomRequest,cleanBuild:true,deferValidation:true});
  assert.equal(requests.at(-1).deferValidation,undefined);
  assert.deepEqual(reads.splice(0),[digest('loft'),digest('shop')]);
  assert.equal(requests.at(-1).draftRoomId,undefined);
  assert.equal(requests.at(-1).draftDetail,undefined);
  missingRoomMarker=true;
  await assert.rejects(configured.build(roomRequest),/requested draft scope/);
  runningRelease=digest('previous release');
  await assert.rejects(host.build({projectId:'atelier',sourceCommit:'c'.repeat(40),state:{}}),/configured Turnkey release/);
  assert.equal(host.logSourcePerformance,true);
  assert.deepEqual(events.map(e=>[e.mode,e.roomDraft,e.cleanBuild,e.outcome]),[
    ['strict',false,false,'ready'],['strict',false,true,'ready'],['strict',false,false,'ready'],
    ['deferred',true,false,'ready'],['preview',false,true,'ready'],['preview',true,false,'error'],['strict',false,false,'error']
  ]);
  assert.equal(events[0].outputFiles,4);
  for(const [key,value] of Object.entries({compilerMs:71,workerCpuMs:52,builderRuns:2,builderInputBytes:129,
    builderOutputBytes:136,builderExecMs:7,serializeOutputMs:4,rebuiltBytes:120,eligibleParts:2,reusedParts:1,
    rebuiltParts:2,handoffHits:1,preparedHits:1,preparedBytes:356,buildersMs:25,placementMs:15,assemblyMs:21})) {
    assert.equal(events[0][key],value,key);
  }
  assert.ok(!('analysisHits' in events[0]) && !('analysisMisses' in events[0]));
  assert.ok(!JSON.stringify(events).includes('private-mesh'));
  assert.equal(events[0].writtenFiles,4);
  assert.equal(events[0].writtenBytes,Object.values(files).join('').length);
  assert.equal(events[1].writtenFiles,0);
  assert.equal(events[1].writtenBytes,0);
  for(const event of events) {
    assert.equal(event.event,'source_build');
    assert.equal(event.parallel,false);
    assert.equal(event.checkoutMs,undefined);
    for(const key of ['durationMs','prepareMs','uploadMs','buildMs','cleanupMs',...(event.outcome==='ready'?['outputMs']:[])])
      assert.ok(Number.isSafeInteger(event[key]) && event[key]>=0);
  }
  for(const value of [secret,outputId,'incremental','ephemeral','atelier','invited','loft',runtimeDigest,'example.invalid',renderWarnings[0].message])
    assert.ok(!JSON.stringify(events).includes(value));
  const start=new Request('https://app.invalid'+result.viewerUrl);
  const auth={canView:(id,actor)=>id===outputId && actor==='invited'};
  assert.equal((await host.previewRoute(start,auth,'other')).status,404);
  const redirect=await host.previewRoute(start,auth,'invited');
  assert.equal(redirect.status,302);
  const link=new URL(redirect.headers.get('Location'));
  const serve=async u=>serveCloudflareSourcePreview(new Request(u),{bucket,previewSecret:secret,allowedOrigin:previewOrigin});
  assert.equal(await (await serve(link)).text(),'html');
  assert.equal(await (await serve(new URL('./scene.json',link))).text(),files['scene.json']);
  assert.equal((await serve(new URL('./unlisted.json',link))).status,404);
  assert.equal((await serve(link.href.replace(link.host,'wrong.invalid'))).status,404);
  const parts=link.pathname.split('/');parts[2]='0'.repeat(64);
  assert.equal((await serve(new URL(parts.join('/'),previewOrigin))).status,404);
});

test('a trusted retained policy reaches compute and a changed policy replaces the old process',async()=>{
  const runtimeDigest=digest('release'), policy=[digest('studio')], launches=[];
  const env={SOURCE_RUNTIME_SHA256:runtimeDigest,SOURCE_REPOSITORY_ID:'studio',
    SOURCE_REPOSITORY_REMOTE:'https://example.invalid/studio.git',SOURCE_RUNTIME:{get:async()=>({body:'archive'})}};
  // https://developers.cloudflare.com/containers/api/durable-object-container/#inspect
  const container={
    running:false,
    start({labels,image}){this.running=true;this.labels=labels;this.image=image;},
    async inspect(){return this.running?{image:this.image,labels:this.labels}:null;},
    async destroy(){this.running=false;},
    async setInactivityTimeout(){},
    getTcpPort(){return {fetch:async()=>Response.json({ok:true,runtimeDigest})};},
    async exec([command,...args],{env}){
      if(command==='sh') return {output:async()=>({exitCode:0})};
      assert.equal(command,'node');
      assert.equal(env.TURNKEY_RUNTIME_SHA256,runtimeDigest);
      assert.match(args.at(-1),/incrementalPolicy:JSON.parse\(process.env.TURNKEY_INCREMENTAL_RETAINED/);
      launches.push(env.TURNKEY_INCREMENTAL_RETAINED);
      return {output:()=>new Promise(()=>{})};
    }
  };
  const start=setting=>new SourceCompute({container},{...env,SOURCE_INCREMENTAL_RETAINED:setting}).start();
  await start();
  assert.equal(container.labels.runtime,runtimeDigest);
  await start([]);
  await start(policy);
  await start(JSON.stringify(policy));
  container.labels={};
  await start(policy);
  await start();
  assert.deepEqual(launches,[undefined,JSON.stringify(policy),JSON.stringify(policy),undefined]);
  for(const invalid of [{},['not-a-digest'],Array(129).fill(policy[0])]) {
    await assert.rejects(start(invalid),/Invalid retained builder policy/);
    assert.throws(()=>createSourceComputeServer({remotes:{},runtimeDigest,incrementalPolicy:invalid}),/Invalid retained builder policy/);
  }
});

test('private draft geometry revalidates across signed outputs only with a current grant and listed asset',async()=>{
  const previewOrigin='https://preview.invalid',previewSecret='s'.repeat(48);
  const prefix='turnkey-source/atelier/',storage=new Map();
  const mesh=digest('mesh');
  let blobReads=0;
  const bucket={put(){},async get(key){
    if(key.includes('/files/')) blobReads++;
    return storage.has(key)?new Response(storage.get(key)):null;
  }};
  const host=createCloudflareSourceHost({projectId:'atelier',previewOrigin,previewSecret,bucket,
    compute:{fetch:assert.fail},retained:{get:assert.fail},artifacts:{get:assert.fail},
    name:'atelier',id:'fixture',initialCommit:'e'.repeat(40)});
  const serve=(url,headers)=>serveCloudflareSourcePreview(new Request(url,{headers}),{bucket,previewSecret,allowedOrigin:previewOrigin});
  async function sign(scene,owner='artist',include=true) {
    const data={...(include?{['blobs/'+mesh]:'mesh'}:{}),'index.html':'html','scene.json':scene,'viewer.css':'css','viewer.js':'js'};
    const files={};
    for(const [name,bytes] of Object.entries(data)) {
      files[name]=digest(bytes);
      storage.set(prefix+'files/'+files[name],bytes);
    }
    const output=digest(JSON.stringify(files));
    storage.set(prefix+'manifests/'+output,JSON.stringify({files}));
    const redirect=await host.previewRoute(new Request('https://app.invalid/api/projects/atelier/source-previews/'+output+'/index.html'),
      {canView:()=>true},{actor:{id:owner}});
    const link=new URL(redirect.headers.get('location'));
    const scope=(await serve(new URL('./scene.json',link))).headers.get('X-Turnkey-Geometry');
    return {url:previewOrigin+'/geometry/'+scope+'/'+mesh,grant:link.pathname};
  }
  const first=await sign('v1'),second=await sign('v2'),other=await sign('v2','guest'),removed=await sign('v3','artist',false);
  assert.equal(first.url,second.url);
  assert.notEqual(first.url,other.url);
  const response=await serve(first.url,{'X-Turnkey-Preview':first.grant});
  assert.equal(await response.text(),'mesh');
  assert.match(response.headers.get('Cache-Control'),/private, no-cache/);
  const cached=grant=>serve(first.url,{'If-None-Match':response.headers.get('ETag'),'X-Turnkey-Preview':grant});
  blobReads=0;
  assert.equal((await cached(second.grant)).status,304);
  for(const invalid of [other.grant,removed.grant,second.grant.replace(/\/[a-f0-9]{64}\//,'/'+'0'.repeat(64)+'/'),'']) {
    assert.equal((await cached(invalid)).status,404);
  }
  assert.equal(blobReads,0);
});
