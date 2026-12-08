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
