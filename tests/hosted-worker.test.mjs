import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHostedWorker, fetchProject} from '../hosted/worker.mjs';
import {digest} from '../hosted/worker-storage.mjs';
import {unpackGeometryBuffers} from '../shared/geometry-buffers.mjs';
import {workerConfig} from '../hosted/build-worker.mjs';
import {createAppAssets} from '../hosted/worker-app-assets.mjs';

const encoder=new TextEncoder(), site='https://courtyard.example';
const binding=value=>({idFromName:name=>name,get:()=>value});
class Bucket {
  files=new Map();
  add(key,bytes){this.files.set(key,bytes);}
  async head(key) {
    const bytes=this.files.get(key);
    return bytes ? {size:bytes.length} : null;
  }
  async get(key) {
    const bytes=this.files.get(key);
    return bytes ? {size:bytes.length,body:bytes, arrayBuffer:async()=>bytes, json:async()=>JSON.parse(new TextDecoder().decode(bytes))} : null;
  }
}
async function fixture({hinged=false,sliding,geometries}={}) {
  const projectAssets=new Bucket(),source=new Bucket(),assets='turnkey-projects/courtyard/review/files/';
  const put=async(bucket,prefix,value)=>{
    const bytes=encoder.encode(JSON.stringify(value)),hash=await digest(bytes);
    bucket.add(prefix+hash,bytes);return {sha256:hash,byteLength:bytes.length};
  };
  const descriptor=await put(projectAssets,assets,{schemaVersion:1,lengthUnit:'mm'});
  const inventory=await put(projectAssets,assets,{schemaVersion:1,files:{'review.json':descriptor}});
  const privateDescriptor=await put(projectAssets,assets,{schemaVersion:1,lengthUnit:'in'});
  const privateInventory=await put(projectAssets,assets,{schemaVersion:1,files:{'review.json':privateDescriptor}});
  const sceneDoc={model:{levels:[{id:'mezzanine',name:'Mezzanine'}],rooms:[{id:'studio',name:'Studio'}],meshes:[]},
    design:{instances:[]},catalog:{assets:[]},records:{evidence:[{title:'Private site report'}]}};
  const seat=await put(source,'turnkey-source/courtyard/files/',{
    metadata:{type:'Object'},geometries,object:{type:'Group',name:hinged||sliding?'private-entrance':'private-bed',matrix:[1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1],
      ...(sliding?{userData:{inlineSlidingDoor:sliding}}:{}),
      ...(hinged?{userData:{hingedDoor:{position:1,angleRad:-Math.PI/2,closedRotationY:0,privateNote:'not public'}}}:{})},
  });
  sceneDoc.model.meshes.push({id:'fixture',assetRevision:seat.sha256});
  source.add('turnkey-public/render-v2/geometry/'+seat.sha256,encoder.encode('{"object":{}}'));
  const geometry=await put(source,'turnkey-source/courtyard/files/',sceneDoc);
  const files={'scene.json':geometry.sha256,['blobs/'+seat.sha256]:seat.sha256};
  const output=await digest(encoder.encode(JSON.stringify(files)));
  source.add('turnkey-source/courtyard/manifests/'+output,encoder.encode(JSON.stringify({files})));
  const known=new Map([['first',inventory.sha256],['option-private',privateInventory.sha256],['before-import',null]]);
  const testToken='a'.repeat(64);
  const storedHash=await digest(encoder.encode(testToken));
  const coordinator={
    async browserSelection({revision,branch,checkpoint},publicOnly) {
      const id=revision || (checkpoint==='saved'?'first':branch==='draft'?'option-private':'first');
      if(!known.has(id) || id==='option-private' && publicOnly) return null;
      return {revisionId:id,outputId:output,branch};
    },
    async publicBrowserOutput(hash) {return hash===output;},
    async productionBrowserRead(path) {
      const id=decodeURIComponent(path.split('/').at(-1));
      assert.ok(known.has(id));
      const hash=known.get(id);
      return Response.json({id,state:{records:{evidence:hash?[{id:'turnkey:house-review',sha256:hash}]:[]}}});
    },
    async productionLayout(subject,action,input) {return {status:200,value:{subject,action,...input}};}
  };
  const env={PROJECT_ID:'courtyard',PROJECT_TITLE:'Brick Courtyard',PROJECTS:binding(coordinator),
    PROJECT_ASSETS:projectAssets,SOURCE_OUTPUTS:source,SESSION_OBJECT:'membership',
    SESSION_DIRECTORY:binding({getEditorSession:async hash=>hash===storedHash?{subject:'editor-1'}:null}),
    COMPATIBILITY:{fetch:async request=>new Response('archived '+new URL(request.url).pathname,{status:200})}};
  const get=(path,options={})=>fetchProject(new Request(site+path,options),env);
  return {env,get,output,testToken};
}

test('host resolves branch, checkpoint and private revision before serving the app or reviewed project bytes',async()=>{
  const {get,testToken}=await fixture();
  const html=await (await get('/?checkpoint=saved&scope=room/studio')).text();
  assert.match(html,/Brick Courtyard/);
  assert.match(html,/first/);
  assert.match(html,/\/app\/house-review\.js/);
  assert.match(html,/\/api\/projects\/courtyard\/review\/first\/review\.json/);
  assert.equal(await (await get('/?revision=before-import')).text(),'archived /');
  const prefix='/api/projects/courtyard/review/';
  const publicFile=await get(prefix+'first/review.json');
  assert.equal((await publicFile.json()).lengthUnit,'mm');
  const etag=publicFile.headers.get('ETag');
  assert.equal((await get(prefix+'first/review.json',{headers:{'If-None-Match':etag}})).status,304);
  assert.equal((await get(prefix+'option-private/review.json')).status,404);
  assert.equal((await get(prefix+'first/notes.txt')).status,404);
  assert.equal((await get(prefix+'first/%2e%2e%2fnotes.txt')).status,404);
  const headers={Cookie:'__Host-turnkey-editor='+testToken};
  const option=await get(prefix+'option-private/review.json',{headers});
  assert.equal(option.headers.get('Cache-Control'),'private, no-store');
  assert.equal((await option.json()).lengthUnit,'in');
  assert.equal((await get('/?projectId=other')).status,404);
  const head=await get(prefix+'first/review.json',{method:'HEAD'});
  assert.equal(head.status,200);assert.equal(await head.text(),'');
});
test('fixed-project sign-in resumes the original private wall, branch and revision', async () => {
  const {env,get,testToken}=await fixture();
  const query='?branch=draft&revision=option-private&scope=wall%2Fstudio%2Fnorth';
  env.COMPATIBILITY.fetch=async()=>Response.redirect(site+'/edit?returnTo=%2Fdesign.html',302);
  const response=await get('/index.html'+query);
  assert.equal(response.status,302);
  const login=new URL(response.headers.get('Location'),site);
  assert.equal(login.origin,site);
  assert.equal(login.pathname,'/edit');
  assert.equal(login.searchParams.get('returnTo'),'/'+query);
  assert.equal(login.searchParams.get('publicView'),'/');
  assert.equal(response.headers.get('Cache-Control'),'private, no-store');
  const signedIn=await get(login.searchParams.get('returnTo'),{headers:{Cookie:'__Host-turnkey-editor='+testToken}});
  assert.match(await signedIn.text(),/data-project-revision="option-private"/);
});

test('editor responses opt out of indexing while the public project stays indexable', async () => {
  const {env,get}=await fixture();
  const cookies=['login_state=fixture; Secure; HttpOnly', 'editor_hint=fixture; Secure'];
  env.COMPATIBILITY.fetch=async request => {
    if (request.method === 'POST') return Response.redirect(site+'/auth/google',303);
    const headers = new Headers({'Cache-Control':'private, no-store'});
    for (const cookie of cookies) headers.append('Set-Cookie',cookie);
    return new Response(request.method === 'HEAD' ? null : 'Sign in',{headers});
  };
  for (const path of ['/edit','/edit?returnTo=%2Fdesign.html&publicView=%2F']) {
    for (const method of ['GET','HEAD']) {
      const response=await get(path,{method});
      assert.equal(response.status,200);
      assert.equal(response.headers.get('X-Robots-Tag'),'noindex');
      assert.equal(response.headers.get('Cache-Control'),'private, no-store');
      assert.deepEqual(response.headers.getSetCookie(),cookies);
      assert.equal(await response.text(),method === 'GET' ? 'Sign in' : '');
    }
  }
  const redirect=await get('/edit',{method:'POST'});
  assert.equal(redirect.status,303);
  assert.equal(redirect.headers.get('Location'),site+'/auth/google');
  assert.equal(redirect.headers.get('X-Robots-Tag'),'noindex');

  const unavailable=await fetchProject(new Request(site+'/edit'),{});
  assert.equal(unavailable.status,503);
  assert.equal(unavailable.headers.get('X-Robots-Tag'),'noindex');

  const publicPage=await get('/?projectId=courtyard&designBranch=main');
  assert.equal(publicPage.status,200);
  assert.doesNotMatch(publicPage.headers.get('X-Robots-Tag') ?? '', /noindex/i);
  const html=await publicPage.text();
  assert.match(html,/Brick Courtyard/);
  assert.doesNotMatch(html,/<meta\b[^>]*\bnoindex\b/i);
});

test('fixed-project fallback leaves archive and external redirects untouched', async () => {
  const {env,get}=await fixture();
  for (const target of [site+'/design-archive/prior/', 'https://other.example/edit']) {
    env.COMPATIBILITY.fetch=async()=>Response.redirect(target,307);
    const response=await get('/?branch=draft&revision=option-private');
    assert.equal(response.status,307);
    assert.equal(response.headers.get('Location'),target);
  }
});

test('the current viewer build pins its entry and style while unversioned and stale URLs revalidate',async()=>{
  const {env,get}=await fixture();
  const script='/app/house-review.js', style='/app/house.css', chunk='/app/chunks/three.core-Boan2DvF.js';
  const asset={body:btoa('js'),size:2,etag:'a'.repeat(64)};
  env.APP_ASSETS=createAppAssets({[script]:asset,[style]:{...asset,etag:'b'.repeat(64)},[chunk]:asset});
  const page=await (await get('/?branch=main')).text();
  const versioned=script+'?v='+asset.etag;
  assert.ok(page.includes('src="'+versioned+'"'));
  assert.ok(page.includes('href="'+style+'?v='+'b'.repeat(64)+'"'));
  for (const path of [versioned,chunk]) assert.equal((await get(path)).headers.get('Cache-Control'),'public, max-age=7776000, immutable');
  for (const path of [script,style,script+'?v=old']) assert.match((await get(path)).headers.get('Cache-Control'),/must-revalidate/);
});
test('retained model output is checked for visibility and projected before public delivery',async()=>{
  const {get,output}=await fixture();
  const path='/api/public/courtyard/preview/'+output+'/';
  const scene=await (await get(path+'scene.json')).json();
  assert.equal(scene.model.rooms[0].id,'studio');
  assert.deepEqual(scene.records,{});
  assert.equal((await get(path+'blobs/'+'f'.repeat(64))).status,404);
  assert.equal((await get(path.replace(output,'9'.repeat(64))+'scene.json')).status,404);
  assert.equal((await get('/api/review-model/option-private/'+output+'/scene.json')).status,403);
});
test('only published, manifest-pinned projected geometry gets 90 days of browser reuse',async()=>{
  const {get,output,env}=await fixture();
  const base='/api/public/courtyard/preview/';
  const page=await get('/?branch=main');
  assert.equal(page.headers.get('Cache-Control'),'private, no-store');
  const html=await page.text();
  assert.ok(html.includes('rel="preload" as="fetch" href="'+base+output+'/scene.json?render=9" crossorigin="anonymous"'));
  assert.ok(html.includes('rel="preload" as="fetch" href="/api/projects/courtyard/review/first/review.json"'));
  const scene=await (await get(base+output+'/scene.json?render=9')).json();
  const hash=scene.model.meshes[0].assetRevision;
  assert.deepEqual(scene.geometryFiles,{[hash]:hash});
  const path=base+'geometry/v9/'+hash+'/'+hash;
  const headers={'X-Turnkey-Output':output};
  const asset=await get(path,{headers});
  assert.equal(asset.status,200);
  assert.equal(asset.headers.get('Cache-Control'),'private, max-age=7776000, immutable');
  assert.equal(asset.headers.get('Vary'),null);
  assert.equal((await asset.json()).object.name,undefined);
  const validators={...headers,'If-None-Match':asset.headers.get('ETag')};
  assert.equal((await get(path,{headers:validators})).status,304);
  assert.equal((await get(path,{method:'POST',headers})).status,405);
  for (const [url,opts] of [
    [path,{}], [path,{headers:{...validators,'X-Turnkey-Output':'0'.repeat(64)}}],
    [path.replace(hash,'1'.repeat(64)),{headers:validators}],
    [path.slice(0,-64)+'2'.repeat(64),{headers:validators}],
  ]) {
    const reply=await get(url,opts);
    assert.equal(reply.status,404);
    assert.match(reply.headers.get('Cache-Control'),/no-store/);
  }
  env.SOURCE_OUTPUTS.files.delete('turnkey-source/courtyard/files/'+hash);
  const fallback=await get(path,{headers});
  assert.deepEqual(await fallback.json(),{object:{}});
  assert.match(fallback.headers.get('Cache-Control'),/no-store/);
  assert.equal(fallback.headers.get('ETag'),null);
  env.PROJECTS.get().publicBrowserOutput=()=>false;
  assert.equal((await get(path,{headers:validators})).status,404);
});

test('v9 compacts projected attributes without changing old tabs, retained files or direct blob reads',async()=>{
  const positions=Array.from({length:900},(_,i)=>Math.sin(i));
  const geometries=[{type:'BufferGeometry',name:'private mesh',data:{attributes:{
    position:{type:'Float32Array',itemSize:3,array:positions},
  }}}];
  const {get,output,env}=await fixture({geometries});
  const base='/api/public/courtyard/preview/';
  const scene=await (await get(base+output+'/scene.json')).json();
  const hash=scene.model.meshes[0].assetRevision;
  const url=version=>base+'geometry/'+version+'/'+hash+'/'+hash;
  const headers={'X-Turnkey-Output':output};
  const array=doc=>doc.geometries[0].data.attributes.position.array;
  const blob=base+output+'/blobs/'+hash;
  const ordinary=await (await get(blob)).json();
  assert.deepEqual(array(ordinary),positions);
  const old=await get(url('v5'),{headers});
  assert.deepEqual(await old.json(),ordinary);
  const current=await get(url('v9'),{headers:{...headers,'If-None-Match':old.headers.get('ETag')}});
  assert.equal(current.status,200);
  assert.notEqual(current.headers.get('ETag'),old.headers.get('ETag'));
  const packed=await current.json();
  for (const version of ['v6','v7','v8']) {
    const previous=await get(url(version),{headers});
    assert.notEqual(previous.headers.get('ETag'),current.headers.get('ETag'));
    assert.deepEqual(await previous.json(),packed);
  }
  assert.equal(typeof array(packed).turnkeyFloat32LE,'string');
  assert.equal(packed.geometries[0].name,undefined);
  assert.equal(packed.object.name,undefined);
  // Existing public projections take the same path as newly projected files.
  env.SOURCE_OUTPUTS.add('turnkey-public/render-v5/geometry/'+hash,encoder.encode(JSON.stringify(ordinary)));
  assert.deepEqual(await (await get(url('v9'),{headers})).json(),packed);
  assert.deepEqual(await (await get(blob)).json(),ordinary);
  assert.deepEqual(array(unpackGeometryBuffers(packed)),Float32Array.from(positions));
  assert.equal((await get(url('v10'),{headers})).status,404);
  assert.equal((await get(url('v5'))).status,404);
  const head=await get(url('v9'),{headers,method:'HEAD'});
  assert.equal(head.status,200);
  assert.equal(await head.text(),'');
  const bucket=env.SOURCE_OUTPUTS, read=bucket.get.bind(bucket);
  bucket.get=key=>key.startsWith('turnkey-public/render-v5/geometry/') ? {
    size:32*1024*1024,body:JSON.stringify(ordinary),json:()=>assert.fail('Large projections must stream'),
  } : read(key);
  assert.deepEqual(await (await get(url('v9'),{headers})).json(),ordinary);
});

test('a private page selects a cache partition but cannot grant access to another session or output',async()=>{
  const {get,output,testToken,env}=await fixture();
  const coordinator=env.PROJECTS.get();
  coordinator.publicBrowserOutput=()=>false;
  const Cookie='__Host-turnkey-editor='+testToken;
  const page=await get('/?branch=draft',{headers:{Cookie}});
  assert.equal(page.headers.get('Cache-Control'),'private, no-store');
  const html=await page.text();
  assert.doesNotMatch(html,/rel="preload"[^>]*scene\.json/);
  const base='/api/review-model/option-private/'+output+'/';
  const directory=/data-output="([^"]+)"/.exec(html)[1];
  assert.ok(directory.startsWith(base));
  const key=directory.slice(base.length,-1);
  assert.match(key,/^cache-v9-[0-9a-f]{64}$/);
  const headers={Cookie,'X-Turnkey-View':key};
  const scene=directory+'scene.json?render=9';
  const {model}=await (await get(scene,{headers})).json();
  const hash=model.meshes[0].assetRevision;
  const compact='/api/projects/courtyard/review-model/geometry/v9/'+hash+'/'+hash;
  const special={...headers,'X-Turnkey-Output':output,'X-Turnkey-Revision':'option-private'};
  for (const [path,opts] of [[scene,headers],[directory+'blobs/'+hash,headers],[compact,special]]) {
    const res=await get(path,{headers:opts});
    assert.equal(res.status,200);
    assert.equal(res.headers.get('Cache-Control'),'private, max-age=0');
    assert.match(res.headers.get('Vary'),/^Cookie, X-Turnkey-View,/);
    const cached={...opts,'If-None-Match':res.headers.get('ETag')};
    assert.equal((await get(path,{headers:cached})).status,304);
    assert.equal((await get(path,{headers:{...cached,Cookie:''}})).status,403);
    const wrong=await get(path,{headers:{...cached,'X-Turnkey-View':key+'0'}});
    assert.equal(wrong.status,404);
    assert.match(wrong.headers.get('Cache-Control'),/no-store/);
  }
  // A pre-upgrade page uses its own version in the URL and session digest.
  const cookieHash=await digest(encoder.encode(testToken));
  for (const version of [6, 7, 8]) {
    const oldKey='cache-v'+version+'-'+await digest(encoder.encode(JSON.stringify([
      'turnkey:private-view',version,'courtyard','option-private',output,'editor-1',cookieHash,cookieHash,
    ])));
    const oldScene=base+oldKey+'/scene.json?render='+version;
    const oldHeaders={...special,'X-Turnkey-View':oldKey};
    for (const path of [oldScene,compact.replace('/v9/','/v'+version+'/')]) {
      assert.equal((await get(path,{headers:oldHeaders})).status,200);
      assert.equal((await get(path,{headers:{...oldHeaders,Cookie:''}})).status,403);
      assert.equal((await get(path,{headers:{...oldHeaders,'X-Turnkey-View':key.replace('v9','v'+version)}})).status,404);
    }
  }
  // A different revision of the same project points at identical bytes.
  assert.equal((await get(scene.replace('option-private','first'),{headers})).status,404);
  assert.equal((await get(compact,{headers:{...special,'X-Turnkey-Revision':'first'}})).status,404);
  assert.equal((await get(scene.replace(output,'a'.repeat(64)),{headers})).status,404);
  assert.equal((await get(base+'scene.json',{headers})).status,404);
  assert.match((await get(scene,{headers:{Cookie}})).headers.get('Cache-Control'),/must-revalidate/);
  assert.match((await get('/?branch=draft',{headers:{Cookie}})).headers.get('Cache-Control'),/no-store/);
  env.SOURCE_OUTPUTS.files.delete('turnkey-source/courtyard/files/'+hash);
  assert.match((await get(directory+'blobs/'+hash,{headers})).headers.get('Cache-Control'),/no-store/);
});

test('private scenes and direct geometry revalidate the selected output and session on every reuse',async()=>{
  const {get,output,testToken,env}=await fixture();
  const headers={Cookie:'__Host-turnkey-editor='+testToken};
  const base='/api/review-model/option-private/'+output+'/';
  const scene=await get(base+'scene.json?render=9',{headers});
  const {model,records}=await scene.clone().json();
  assert.deepEqual(records,{});
  const hash=model.meshes[0].assetRevision;
  const blob=base+'blobs/'+hash;
  const geometry=await get(blob,{headers});
  assert.equal((await geometry.json()).object.name,undefined);
  assert.notEqual(scene.headers.get('ETag'),geometry.headers.get('ETag'));
  for (const [path,initial] of [[base+'scene.json?render=9',scene],[blob,geometry]]) {
    const tag=initial.headers.get('ETag');
    assert.ok(tag);
    const validators={...headers,'If-None-Match':'"old", W/'+tag};
    for (const method of ['GET','HEAD']) {
      const cached=await get(path,{method,headers:validators});
      assert.equal(cached.status,304);
      assert.equal(cached.body,null);
      for (const reply of [initial,cached]) {
        assert.equal(reply.headers.get('ETag'),tag);
        assert.equal(reply.headers.get('Cache-Control'),'private, no-cache, must-revalidate');
        assert.equal(reply.headers.get('Vary'),'Cookie');
      }
    }
    const changed=await get(path,{headers:{...headers,'If-None-Match':'"old"'}});
    assert.equal(changed.status,200);
    assert.ok(changed.body);
    for (const [url,cookie,status] of [
      [path,'',403], [path.replace('option-private','unknown'),headers.Cookie,404],
      [path.replace(output,'2'.repeat(64)),headers.Cookie,404],
    ]) {
      const reply=await get(url,{headers:{...validators,Cookie:cookie}});
      assert.equal(reply.status,status);
      assert.match(reply.headers.get('Cache-Control'),/no-store/);
      assert.equal(reply.headers.get('ETag'),null);
    }
  }
  const validators={...headers,'If-None-Match':geometry.headers.get('ETag')};
  assert.equal((await get(blob.replace(hash,'a'.repeat(64)),{headers:{...headers,'If-None-Match':'*'}})).status,404);
  env.SOURCE_OUTPUTS.files.delete('turnkey-source/courtyard/files/'+hash);
  const fallback=await get(blob,{headers:validators});
  assert.deepEqual(await fallback.json(),{object:{}});
  assert.equal(fallback.headers.get('Cache-Control'),'private, no-store');
  assert.equal(fallback.headers.get('ETag'),null);
});

test('private projected geometry revalidates membership and selected revision before returning 304',async()=>{
  const {get,output,testToken,env}=await fixture();
  const headers={Cookie:'__Host-turnkey-editor='+testToken,'X-Turnkey-Output':output,'X-Turnkey-Revision':'option-private'};
  const scene=await (await get('/api/review-model/option-private/'+output+'/scene.json?render=9',{headers})).json();
  const hash=scene.model.meshes[0].assetRevision;
  const path='/api/projects/courtyard/review-model/geometry/v9/'+hash+'/'+scene.geometryFiles[hash];
  const res=await get(path,{headers});
  assert.equal(res.status,200);
  assert.equal(res.headers.get('Cache-Control'),'private, no-cache, must-revalidate');
  assert.equal(res.headers.get('Vary'),'Cookie');
  assert.equal((await res.json()).object.name,undefined);
  const validators={...headers,'If-None-Match':res.headers.get('ETag')};
  assert.equal((await get(path,{headers:validators})).status,304);
  assert.equal((await get(path,{headers:{...validators,'X-Turnkey-Revision':'missing'}})).status,404);
  assert.equal((await get(path,{headers:{...validators,'X-Turnkey-Output':'1'.repeat(64)}})).status,404);
  assert.equal((await get(path,{headers:{...validators,Cookie:''}})).status,403);
  env.SESSION_DIRECTORY.get().getEditorSession=async()=>null;
  assert.equal((await get(path,{headers:validators})).status,403);
});
test('hosted models refresh old projections for seat hints and preserve source-less archives',async()=>{
  const {get,output,env}=await fixture();
  const path='/api/public/courtyard/preview/'+output+'/';
  const {model}=await (await get(path+'scene.json?render=3')).json();
  const hash=model.meshes[0].assetRevision;
  const blob=path+'blobs/'+hash+'?render=3';
  const {object}=await (await get(blob)).json();
  assert.deepEqual(object.userData,{walkSeat:true,sourceFootprint:true});
  assert.equal(object.name,undefined);
  env.SOURCE_OUTPUTS.files.delete('turnkey-source/courtyard/files/'+hash);
  assert.deepEqual(await (await get(blob)).json(),{object:{}});
});
test('hosted models regenerate an older cached projection when hinge metadata is now supported',async()=>{
  const {get,output,env}=await fixture({hinged:true});
  const path='/api/public/courtyard/preview/'+output+'/';
  const {model}=await (await get(path+'scene.json?render=4')).json();
  const hash=model.meshes[0].assetRevision;
  const blob=path+'blobs/'+hash+'?render=4';
  const stale={object:{userData:{}}};
  env.SOURCE_OUTPUTS.add('turnkey-public/render-v3/geometry/'+hash,encoder.encode(JSON.stringify(stale)));
  // Existing source remains authoritative even if a prior projection is present.
  const {object}=await (await get(blob)).json();
  assert.equal(object.type,'Group');
  assert.deepEqual(object.userData,{hingedDoor:{position:1,angleRad:-Math.PI/2,closedRotationY:0}});
  env.SOURCE_OUTPUTS.files.delete('turnkey-source/courtyard/files/'+hash);
  // Source-less archives remain accessible from the most recent old projection.
  assert.deepEqual(await (await get(blob)).json(),stale);
});
test('sliding panels replace v4 projections but archived geometry survives without source',async()=>{
  const sliding={widthMm:1200,heightMm:2050,thicknessMm:20,clearanceMm:8,position:-1};
  const {get,output,env}=await fixture({sliding:{...sliding,source:'private'}});
  const base='/api/public/courtyard/preview/';
  const {model}=await (await get(base+output+'/scene.json?render=9')).json();
  const hash=model.meshes[0].assetRevision;
  const headers={'X-Turnkey-Output':output};
  const path=base+'geometry/v9/'+hash+'/'+hash;
  const prior={object:{type:'Group',userData:{}}};
  env.SOURCE_OUTPUTS.add('turnkey-public/render-v4/geometry/'+hash,encoder.encode(JSON.stringify(prior)));
  const fresh=await get(path,{headers});
  assert.deepEqual((await fresh.json()).object.userData,{inlineSlidingDoor:sliding});
  env.SOURCE_OUTPUTS.files.delete('turnkey-source/courtyard/files/'+hash);
  const archive=await get(path,{headers});
  assert.deepEqual(await archive.json(),prior);
  assert.equal(archive.headers.get('ETag'),null);
  assert.match(archive.headers.get('Cache-Control'),/no-store/);
});
test('editing requires membership, a same-origin request and the coordinator edit service',async()=>{
  const {get,testToken}=await fixture();
  const options={method:'POST',headers:{Origin:site,'Content-Type':'application/json'},body:'{"revisionId":"first"}'};
  assert.equal((await get('/api/review-layout/review',options)).status,401);
  options.headers.Cookie='__Host-turnkey-editor='+testToken;
  options.headers.Origin='https://other.example';
  assert.equal((await get('/api/review-layout/review',options)).status,403);
  options.headers.Origin=site;
  assert.equal((await get('/api/review-layout/save',{...options,headers:{...options.headers,Upgrade:'websocket'}})).status,405);
  assert.deepEqual(await (await get('/api/review-layout/review',options)).json(),{subject:'editor-1',action:'review',revisionId:'first'});
  options.headers.Cookie+='; __Host-turnkey-editor='+testToken;
  assert.equal((await get('/api/review-layout/review',options)).status,401);
});
test('a build profile supplies all project-specific deployment resources',()=>{
  const profile={name:'courtyard-app',projectId:'courtyard',projectCoordinator:{script:'courtyard-db',className:'Coordinator'},
    compatibilityWorker:'courtyard-archive',projectAssets:'courtyard-objects',sourceOutputs:'courtyard-outputs'};
  const config=workerConfig(profile);
  assert.equal(config.vars.PROJECT_ID,'courtyard');
  assert.equal(config.durable_objects.bindings[0].script_name,'courtyard-db');
  assert.deepEqual(config.routes,[]);
  const reviewRooms={script:'courtyard-rooms',className:'ReviewRoom'};
  const withRooms=flags=>workerConfig({...profile,reviewRooms:{...reviewRooms,...flags}});
  assert.equal(Object.hasOwn(withRooms({}).vars,'REVIEW_ROOMS_ORIGINAL_ONLY'),false);
  for (const originalOnly of [true,false])
    assert.equal(withRooms({originalOnly}).vars.REVIEW_ROOMS_ORIGINAL_ONLY,originalOnly);
  assert.throws(()=>withRooms({originalOnly:'false'}),/reviewRooms.originalOnly must be a boolean/);
  assert.throws(()=>workerConfig({...profile,compatibilityWorker:profile.name}),/different Worker/);
  const hooks={...profile,homeDirectory:{script:'directory',className:'Directory',objectName:'homes'},
    identityOrigin:site,designRequestProjects:['courtyard'],mcpEventWebhookOrigins:['https://receiver.example']};
  assert.deepEqual(workerConfig(hooks).vars.MCP_EVENT_WEBHOOK_ORIGINS,hooks.mcpEventWebhookOrigins);
  assert.throws(()=>workerConfig({...hooks,designRequestProjects:[]}),/requires designRequestProjects/);
  assert.throws(()=>workerConfig({...hooks,mcpEventWebhookOrigins:['https://localhost:8080']}));
});
test('Collaboration creates only authorised rooms and leaves socket sessions with the existing namespace',async()=>{
  const {env,get,testToken}=await fixture();
  const calls=[];
  env.REVIEW_ROOMS={newUniqueId:()=>'new-room', idFromString:text=>{if(text!=='kept')throw Error('invalid');return text;},
    get:id=>({fetch:async(request,init)=>{calls.push({id,request,init});return Response.json({id});}})};
  const invite=(revision,branch,headers={})=>get('/api/rooms',{method:'POST',headers:{Origin:site,...headers},
    body:JSON.stringify({revision,branch,view:{revision},protocolVersion:1})});
  assert.equal((await invite('first','main',{Origin:'https://elsewhere.example'})).status,403);
  assert.equal((await invite('option-private','draft')).status,404);
  assert.equal(calls.length,0);
  assert.equal((await invite('first','main')).status,200);
  assert.deepEqual(JSON.parse(calls[0].init.body),{revision:'first',view:{revision:'first'},access:'invite'});
  const cookie='__Host-turnkey-editor='+testToken;
  assert.equal((await invite('option-private','draft',{Cookie:cookie})).status,200);
  assert.equal(JSON.parse(calls[1].init.body).access,'members');
  assert.equal((await get('/api/rooms/ws?room=kept',{headers:{Origin:site,Upgrade:'websocket',Cookie:cookie}})).status,200);
  assert.equal(calls[2].id,'kept');assert.equal(calls[2].request.headers.get('Cookie'),cookie);
  assert.equal((await get('/api/rooms/ws?room=invalid',{headers:{Origin:site,Upgrade:'websocket'}})).status,400);
  assert.equal((await invite('first','main',{Origin:'null'})).status,403);
});
test('only the canonical origin can dispatch the allowed OAuth and editor operations to identity storage',async()=>{
  const {env,get}=await fixture();env.IDENTITY_ORIGIN=site;
  const calls=[];
  env.SESSION_DIRECTORY=binding({fetch:async request=>{calls.push(request);return new Response('identity');}});
  const mcp=await get('/api/mcp',{method:'POST',headers:{Authorization:'Bearer example-token'},body:'{}'});
  assert.equal(await mcp.text(),'identity');
  assert.equal(calls[0].headers.get('Authorization'),'Bearer example-token');
  assert.equal(await calls[0].text(),'{}');
  assert.equal(await (await get('/.well-known/oauth-protected-resource')).text(),'identity');
  assert.equal((await fetchProject(new Request('https://preview.example/api/mcp'),env)).status,404);
  assert.equal((await get('/api/editor/sign-out')).status,405);
  assert.equal(await (await get('/api/editor/sign-in',{method:'POST',headers:{Origin:site},body:'fixture'})).text(),'identity');
  assert.equal(await (await get('/oauth/unknown')).text(),'archived /oauth/unknown');
  assert.equal(calls.length,3);
});

test('the consolidated app serves new and retained routes with the original storage bindings',async()=>{
  const {env,testToken}=await fixture();
  delete env.COMPATIBILITY;
  env.IDENTITY_ORIGIN=site;
  env.ASSETS={fetch:async request=>new Response('retained '+new URL(request.url).pathname)};
  const appAssets={fetch:async request=>new Response('current '+new URL(request.url).pathname)};
  const legacyPaths=[];
  const ctx={waitUntil() {}};
  const legacy=async (request,bindings,context)=>{
    const {pathname,searchParams}=new URL(request.url);
    legacyPaths.push(pathname);
    assert.equal(bindings.ASSETS,env.ASSETS);
    assert.equal(bindings.LAYOUTS,env.LAYOUTS);
    assert.equal(context,ctx);
    if(pathname==='/') {
      assert.equal(searchParams.get('revision'),'before-import');
      return Response.redirect(site+'/design-archive/prior/?scope=room%2Fstudio',302);
    }
    return bindings.ASSETS.fetch(request);
  };
  const membership=env.SESSION_DIRECTORY.get();
  const directory={
    idFromName(name) {assert.equal(name,'membership');return name;},
    get() {
      return {...membership,async fetch(request) {
        assert.equal(request.headers.get('Authorization'),'Bearer retained');
        return new Response('existing identity');
      }};
    },
  };
  env.LAYOUTS=directory;
  env.SESSION_DIRECTORY=directory;
  env.REVIEW_ROOMS={idFromString:id=>id,get:id=>({async fetch() {
    assert.equal(id,'original-room');
    return new Response('existing room');
  }})};
  const worker=createHostedWorker(legacy,appAssets);
  const get=(path,options)=>worker.fetch(new Request(site+path,options),env,ctx);
  const signedIn={headers:{Cookie:'__Host-turnkey-editor='+testToken}};
  const privatePage=await get('/?branch=draft&revision=option-private&scope=wall/studio/north',signedIn);
  assert.match(await privatePage.text(),/data-project-revision="option-private"/);
  assert.equal(await (await get('/app/house-review.js')).text(),'current /app/house-review.js');
  const workspace='/design.html?projectId=courtyard&revision=first';
  assert.equal((await get(workspace)).status,302);
  const privateWorkspace=await get(workspace,signedIn);
  assert.equal(privateWorkspace.headers.get('Cache-Control'),'private, no-store');
  assert.equal(await privateWorkspace.text(),'current /app/workspace/design.html');
  assert.equal(await (await get('/api/mcp',{method:'POST',headers:{Authorization:'Bearer retained'}})).text(),'existing identity');
  assert.equal(await (await get('/api/rooms/ws?room=original-room',{
    headers:{Origin:site,Upgrade:'websocket'}
  })).text(),'existing room');
  const archived=await get('/?revision=before-import');
  assert.equal(archived.status,302);
  const archiveUrl=new URL(archived.headers.get('Location'));
  assert.equal(archiveUrl.searchParams.get('scope'),'room/studio');
  assert.equal(await (await get(archiveUrl.pathname+'index.html')).text(),'retained /design-archive/prior/index.html');
  assert.equal(await (await get('/edit')).text(),'retained /edit');
  assert.deepEqual(legacyPaths,['/','/design-archive/prior/index.html','/edit']);
});
