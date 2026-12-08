import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fetchProject} from '../hosted/worker.mjs';
import {digest} from '../hosted/worker-storage.mjs';
import {workerConfig} from '../hosted/build-worker.mjs';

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
async function fixture() {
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
  const geometry=await put(source,'turnkey-source/courtyard/files/',sceneDoc);
  const files={'scene.json':geometry.sha256};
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
test('editing requires membership, a same-origin request and the coordinator edit service',async()=>{
  const {get,testToken}=await fixture();
  const options={method:'POST',headers:{Origin:site,'Content-Type':'application/json'},body:'{"revisionId":"first"}'};
  assert.equal((await get('/api/review-layout/review',options)).status,401);
  options.headers.Cookie='__Host-turnkey-editor='+testToken;
  options.headers.Origin='https://other.example';
  assert.equal((await get('/api/review-layout/review',options)).status,403);
  options.headers.Origin=site;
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
  assert.throws(()=>workerConfig({...profile,compatibilityWorker:profile.name}),/different Worker/);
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

test('signing in resumes the original private wall and pinned project revision', async () => {
  const {env, get, testToken} = await fixture();
  env.COMPATIBILITY.fetch = async () => Response.redirect(site + '/edit?returnTo=%2Fdesign.html', 302);
  const query = '?branch=draft&revision=option-private&scope=wall%2Fstudio%2Fnorth';
  const response = await get('/index.html' + query);
  assert.equal(response.status, 302);
  const login = new URL(response.headers.get('Location'), site);
  assert.equal(login.pathname, '/edit');
  assert.equal(login.searchParams.get('returnTo'), '/' + query);
  assert.equal(login.searchParams.get('publicView'), '/');
  const signedIn = await get(login.searchParams.get('returnTo'), {headers:{Cookie:'__Host-turnkey-editor=' + testToken}});
  assert.match(await signedIn.text(), /data-project-revision="option-private"/);
  env.COMPATIBILITY.fetch = async () => Response.redirect(site + '/history/retained/', 302);
  assert.equal((await get('/' + query)).headers.get('Location'), site + '/history/retained/');
});
