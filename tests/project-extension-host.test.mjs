import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startLocalProject} from 'turnkey/local-project';
import {extensionComponents} from 'turnkey/project-extensions';
import {connectRpc,homeApp} from './fixtures/home-app.mjs';
import {setupArguments} from './fixtures/native-home.mjs';

const namespace='workshop.sockets', roomId='seedling-room', branch='main';
const projectExtensions={[namespace]:{
  schemaVersion:1,dependsOn:['model'],description:'Store the room and its outlet count.',
  validate({roomId,count},{model}) {return model.rooms.some(room=>room.id===roomId) && Number.isSafeInteger(count);},
}};
const data={roomId,count:3}, edit={type:'set_extension',namespace,schemaVersion:1,data};
const {state}=setupArguments('unused',{roomId,levelId:'sun-deck'});

function client(projectId,rpc) {
  return async (name,args={})=>{
    const response=await rpc('tools/call',{name,arguments:{projectId,...args}});
    assert.equal(response.status,200);
    const message=await response.json();
    assert.equal(message.error,undefined);
    assert.equal(message.result.isError,false,JSON.stringify(message.result.structuredContent?.error));
    return message.result.structuredContent;
  };
}

async function save(call) {
  const doc=await call('get_model_documentation',{topic:'extensions'});
  assert.deepEqual(doc.definitions.map(d=>d.namespace),[namespace]);
  const {revisionId:baseRevisionId}=await call('initialize_project',{branch,state,operationId:'survey'});
  const batch={branch,baseRevisionId,edits:[edit]};
  assert.deepEqual((await call('evaluate_project_edits',batch)).issues,[]);
  const {revisionId}=await call('apply_project_edits',{...batch,operationId:'sockets'});
  return revisionId;
}

async function reopen(call,revisionId) {
  const doc=await call('get_model_documentation',{topic:'extensions',revisionId});
  assert.deepEqual(doc.definitions,[]);
  const {state}=await call('get_project_revision',{revisionId});
  assert.deepEqual(state.extensions[namespace].data,data);
  const {revisionId:next}=await call('apply_project_edits',{branch,baseRevisionId:revisionId,operationId:'light',
    edits:[{type:'add_catalog_asset',id:'bulb',name:'Bulb',widthMm:65,depthMm:65,heightMm:70}]});
  const current=await call('get_project_revision',{revisionId:next});
  assert.deepEqual(current.state.extensions,state.extensions);
  assert.deepEqual(current.parentRevisionIds,[revisionId]);
}

test('a project coordinator restart can return a home to main with one design history',async t=>{
  let enabled;
  const app=homeApp(t,undefined,{createProjectExtensions:({projectId})=>projectId===enabled?projectExtensions:{}});
  const cookie=await app.login('operator');
  const {id}= (await app.directory.changeHome('operator','create',{name:'Nursery',slug:'nursery',requestId:'nursery'})).project;
  enabled=id;
  app.restart(id);
  const call=client(id,await connectRpc(app.request,cookie,'/api/projects/'+id+'/mcp'));
  const head=await save(call);
  await app.settle();
  enabled=undefined;
  app.restart(id);
  await reopen(call,head);
  await app.settle();
});

test('the public local editor API reopens a fork database through MCP without a registry',async t=>{
  assert.ok(extensionComponents.includes('model'));
  const directory=await mkdtemp(join(tmpdir(),'turnkey-extension-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const projectId='garden-room';
  async function run(registry,callback) {
    const app=await startLocalProject({directory,projectId,port:0,projectExtensions:registry});
    try {
      let id=0;
      const call=client(projectId,(method,params)=>fetch(app.url+'/mcp',{
        method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
        body:JSON.stringify({jsonrpc:'2.0',id:++id,method,params}),
      }));
      return await callback(call);
    } finally { await app.close(); }
  }
  const head=await run(projectExtensions,save);
  await run(undefined,call=>reopen(call,head));
});
