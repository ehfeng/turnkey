import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHostedWorker} from '../hosted/worker.mjs';
import {digest} from '../hosted/worker-storage.mjs';
import {renderView} from '../hosted/worker-render.mjs';
import {build} from 'vite';
import * as THREE from 'three';
import {fileURLToPath} from 'node:url';

const origin='https://meadow.example', project='meadow', revision='survey-v2';
const prefix='turnkey-source/'+project+'/';
const bytes=value=>new TextEncoder().encode(JSON.stringify(value));
const binding=value=>({idFromName:id=>id,get:()=>value});

// Browser Run POST /script and /script/{sessionId}, via the Worker binding.
// https://developers.cloudflare.com/browser-run/script/#return-values
const image = '/9j/4AAQSkZJRgABAQEAAAAAAAD/2Q==';
const reply = (value=image,headers={})=>Response.json({success:true,result:value},{headers});

async function fixture(script,bundle='test renderer') {
  const scene = {model:{schemaVersion:1,levels:[{id:'terrace',name:'Terrace',elevationMm:0}],
    rooms:[{id:'potting',name:'Potting room',levelId:'terrace',originMm:[0,0],polygonMm:[[0,0],[4900,0],[4900,4050],[0,4050]]}],
    walls:[{id:'north',roomIds:['potting'],startMm:[0,0],endMm:[4900,0],heightMm:2750,thicknessMm:120}],openings:[]},
    design:{schemaVersion:1,geometryRevision:'base',instances:[]},records:{evidence:[{text:'never-include-private-notes'}]}};
  const bench = new THREE.Mesh(new THREE.BoxGeometry(1.2,.6,.5), new THREE.MeshStandardMaterial({color:'#006544'}));
  const asset=bytes(bench.toJSON()), key=await digest(asset);
  scene.model.meshes=[{id:'bench',roomId:'potting',positionMm:[2500,1700,300],assetRevision:key,editableParameters:[]}];
  const hash=await digest(bytes(scene)), files={'scene.json':hash,['blobs/'+key]:key}, outputId=await digest(bytes(files));
  const objects=new Map([[prefix+'files/'+key,asset],[prefix+'manifests/'+outputId,bytes({files})],[prefix+'files/'+hash,bytes(scene)]]);
  const coordinator={
    browserSelection:async input=>({revisionId:revision,outputId}),publicBrowserOutput:async()=>false,
  };
  const token='c'.repeat(64), allowed=await digest(new TextEncoder().encode(token));
  const env={PROJECT_ID:project,PROJECTS:binding(coordinator),BROWSER:{script,async closeSession(){}},
    SESSION_DIRECTORY:binding({getEditorSession:async hash=>hash===allowed?{subject:'member'}:null}),
    SOURCE_OUTPUTS:{get:async key=>objects.has(key)?new Response(objects.get(key)):null,
      put:async (key,value)=>objects.set(key,value)},
    APP_ASSETS:{fetch:async request=>new Response(bundle)}};
  const worker=createHostedWorker();
  const post=(view={},headers={},rev=revision)=>worker.fetch(new Request(origin+'/api/projects/'+project+'/render-view/'+rev,{
    method:'POST',headers:{Origin:origin,'Content-Type':'application/json',Cookie:'__Host-turnkey-editor='+token,...headers},
    body:JSON.stringify(view)}),env);
  return {post,env,objects,coordinator};
}

test('only a member can request a same-origin view of the selected immutable model, including cache hits',async()=>{
  let calls=0;
  const {post,env,objects}=await fixture(async code=>{
    assert.doesNotMatch(code,/never-include-private-notes|__Host-turnkey-editor/);
    calls++;
    return reply();
  });
  assert.equal((await post({}, {Origin:'https://elsewhere.example'})).status,403);
  assert.equal((await post({}, {Cookie:''})).status,403);
  assert.equal((await post({}, {},'wrong')).status,404);
  for(const view of [null,[],{width:4096},{angle:1},{url:'https://elsewhere.example'}, {zoom:'1'}, {scope:'room/a/b'}])
    assert.equal((await post(view)).status,400);
  assert.equal((await post({scope:'room/unknown'})).status,404);
  assert.equal(calls,0);
  const response=await post();
  assert.equal(response.status,200);
  assert.equal(response.headers.get('Content-Type'),'image/jpeg');
  assert.match(response.headers.get('Cache-Control'),/private, no-store/);
  assert.equal(Buffer.from(await response.arrayBuffer()).toString('base64'),image);
  assert.ok([...objects.keys()].some(k=>k.startsWith(prefix+'renders/')));
  assert.equal((await post({scope:'house',angle:0})).status,200);
  assert.equal((await post({}, {Cookie:''})).status,403);
  assert.equal(calls,1);
  await post({scope:'level/terrace'});
  await post({angle:45});
  await post({zoom:2});
  await post({width:1280});
  assert.equal(calls,5);
  delete env.BROWSER;
  assert.equal((await post()).status,404);
});

test('same view reuses a leased page, retries an expired session once and never caches a failed image',async()=>{
  const calls=[];
  const {post}=await fixture(async (code,options)=>{
    calls.push(options);
    if(calls.length===1)return reply(image,{'cf-browser-session-id':'session','cf-browser-target-id':'tab'});
    if(calls.length===2)return new Response(null,{status:410});
    if(calls.length===3)return reply();
    if(calls.length===4)return Response.json({success:false,result:image});
    if(calls.length===5)return reply('bad');
    return reply();
  },'isolated test');
  assert.equal((await post()).status,200);
  assert.equal((await post({angle:45})).status,200);
  assert.equal(calls[1].sessionId,'session');
  assert.equal(calls[1].targetId,'tab');
  assert.equal(calls[2].sessionId,undefined);
  assert.equal((await post({angle:90})).status,503);
  assert.equal((await post({angle:90})).status,503);
  assert.equal((await post({angle:90})).status,200);
  assert.equal(calls.length,6);
});

test('Browser Run script draws distinct views using the bundled project stage without external requests',{
  skip:!process.env.PLAYWRIGHT_MODULE,timeout:60000,
},async t=>{
  const entry=fileURLToPath(new URL('../preview/render-page.mjs',import.meta.url));
  const output=await build({configFile:false,publicDir:false,logLevel:'silent',build:{write:false,lib:{entry,name:'TestPage',formats:['iife']}}});
  const bundle=(Array.isArray(output)?output[0]:output).output[0].code;
  const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE,args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
  t.after(()=>browser.close());
  const page=await browser.newPage(),urls=[];
  await page.route(/^https?:/,route=>{urls.push(route.request().url());return route.abort();});
  const sessions=[];
  const {env,coordinator}=await fixture(async (code,options)=>{
    sessions.push(options.sessionId);
    // Browser Run restores its default viewport on reconnect.
    if (options.sessionId) await page.setViewportSize({width:1280,height:720});
    const run=Function('return ('+code+')')();
    return reply(await run({page}),{'cf-browser-session-id':'page','cf-browser-target-id':'tab'});
  },bundle);
  const draw=async options=>{
    const response=await renderView(env,project,coordinator,revision,options);
    assert.equal(response.status,200);
    const bytes=Buffer.from(await response.arrayBuffer());
    assert.ok(bytes.length>2000);
    return bytes;
  };
  const first=await draw({scope:'room/potting'});
  const other=await draw({scope:'room/potting',angle:90,zoom:1.5});
  assert.notDeepEqual(first,other);
  assert.deepEqual(sessions,[undefined,'page']);
  assert.deepEqual(urls,[]);
});

test('a managed home cannot repopulate the render cache after the coordinator closes',async()=>{
  const {env,coordinator,objects}=await fixture(async()=>reply(),'late render');
  env.HOME_DIRECTORY={};
  env.PROJECT_ID='original';
  coordinator.cacheHomeRender=async id=>{ assert.equal(id,project); return false; };
  assert.equal((await renderView(env,project,coordinator,revision,{})).status,404);
  assert.ok(![...objects.keys()].some(key=>key.startsWith(prefix+'renders/')));
});
