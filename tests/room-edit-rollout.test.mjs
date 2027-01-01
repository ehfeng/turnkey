import test from 'node:test';
import assert from 'node:assert/strict';
import {createHostedWorker} from '../hosted/worker.mjs';
import {createProjectService} from '../server/project-api.mjs';
import {createAccountMcpService} from '../server/account-mcp.mjs';
import {roomEditResource} from '../server/room-edit-card-mcp.mjs';
import {connectRpc,homeApp,origin} from './fixtures/home-app.mjs';
import {setupArguments} from './fixtures/native-home.mjs';

const pilot='pilot-studio',control='another-studio';
const names=['get_room_edit_context','evaluate_room_edit','apply_room_edit'];
const roomNames=tools=>tools.map(tool=>tool.name).filter(name=>names.includes(name)).sort();
const invoke=(rpc,name,projectId,args={})=>rpc('tools/call',{name,arguments:{projectId,...args}}).then(r=>r.json());
const docs=(rpc,id,topic)=>invoke(rpc,'get_model_documentation',id,{topic});
async function read(rpc,method,params={}){
  const {result,error}=await (await rpc(method,params)).json();
  assert.equal(error,undefined);
  return result;
}
function register({env,directory},id){
  env.PROJECTS.get(env.PROJECTS.idFromName(id)).provisionProject({id,slug:id});
  directory.registerHome({id,name:id,slug:id,publicBranches:[],members:[{subject:'editor',role:'owner'}]});
}
async function discovery(rpc,enabled){
  const init=await read(rpc,'initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'fixture',version:'1'}});
  assert.equal(init.instructions.includes('get_room_edit_context'),enabled);
  const {tools}=await read(rpc,'tools/list');
  assert.deepEqual(roomNames(tools),enabled?[...names].sort():[]);
  assert.ok(tools.some(t=>t.name==='apply_project_edits'));
  const {resources}=await read(rpc,'resources/list');
  assert.equal(resources.some(r=>r.uri===roomEditResource.uri),enabled);
}
async function disabled(rpc,id){
  const index=(await docs(rpc,id)).result.structuredContent;
  assert.ok(index.tools.some(t=>t.name==='get_room_context'));
  assert.deepEqual(roomNames(index.tools),[]);
  assert.ok(!index.topics.includes('room_edits'));
  assert.ok(!index.workflows.some(w=>w.tools.some(name=>names.includes(name))));
  for(const name of names){
    const denied=await invoke(rpc,name,id);
    assert.equal(denied.result.structuredContent.error.code,'unsupported_tool');
    assert.equal((await docs(rpc,id,'tool/'+name)).result.structuredContent.error.code,'unknown_topic');
  }
  assert.equal((await docs(rpc,id,'room_edits')).result.structuredContent.error.code,'unknown_topic');
}

test('only the selected project discovers and executes room tools through both OAuth paths',async t=>{
  const app=homeApp(t,undefined,{roomEditProjects:[pilot]});
  const cookie=await app.login('editor');
  // Empty accounts normally advertise the post-creation native catalog.
  const account=await connectRpc(app.request,cookie);
  await discovery(account,false);
  register(app,control);
  await discovery(account,false);
  await disabled(account,control);
  const direct=id=>connectRpc(app.request,cookie,'/api/projects/'+id+'/mcp');
  const other=await direct(control);
  await discovery(other,false);
  await disabled(other,control);
  assert.ok((await (await other('resources/read',{uri:roomEditResource.uri})).json()).error);
  register(app,pilot);
  const selected=await direct(pilot);
  const roomId='clay-studio';
  const {state}=setupArguments('unused',{roomId,levelId:'annex'});
  const setup=await invoke(account,'initialize_project',pilot,{branch:'main',operationId:'setup',state});
  assert.equal(setup.result.isError,false);
  for(const rpc of [account,selected]){
    await discovery(rpc,true);
    assert.ok((await docs(rpc,pilot,'room_edits')).result.structuredContent.text.includes('apply_room_edit'));
    const context=await invoke(rpc,'get_room_edit_context',pilot,{roomId,branch:'main'});
    assert.equal(context.result.structuredContent.roomId,roomId);
    assert.equal(context.result.structuredContent.revisionId,setup.result.structuredContent.revisionId);
  }
  // A shared catalog is a union, never authorization for another project.
  await disabled(account,control);
  await app.settle();
});

test('an account rollback hides tools even from a currently unrestricted coordinator',async t=>{
  const app=homeApp(t);
  const cookie=await app.login('editor');
  register(app,control);
  const {fetch}=createHostedWorker(undefined,undefined,{roomEditProjects:[pilot]});
  const request=(path,init)=>fetch(new Request(new URL(path,origin),init),app.env);
  const account=await connectRpc(request,cookie);
  await discovery(account,false);
  await disabled(account,control);
});

test('a legacy coordinator cannot mask or advertise tools from a pilot project in the same group',async()=>{
  const visited=[];
  const service=createAccountMcpService({roomEditProjects:[pilot],toolGroup:()=>'standard',
    projectService:id=>{
      visited.push(id);
      const store={projectId:id,supportedEditTypes:['move_furniture'],getRevision(){},listBranches(){},
        relatedDecisions(){},createEditEvaluator(){},...(id===pilot && {applyRoomEdit(){}})};
      return createProjectService({store,roomEditProjects:[pilot]});
    },
  });
  for(const ids of [[control,pilot],[pilot,control],[control]]){
    const tools=await service.listTools(null,{homes:ids.map(id=>({id}))});
    assert.deepEqual(visited.splice(0),ids);
    assert.deepEqual(roomNames(tools),ids.includes(pilot)?[...names].sort():[]);
    assert.ok(!JSON.stringify(tools).includes(pilot));
  }
});

test('legacy project stores and malformed configurations cannot opt into the rollout',()=>{
  const store={projectId:pilot,supportedEditTypes:['move_furniture'],getRevision(){},listBranches(){},
    relatedDecisions(){},createEditEvaluator(){},applyRoomEdit(){}};
  const list=(roomEditProjects,overrides)=>roomNames(createProjectService({
    store:{...store,...overrides},roomEditProjects}).listTools());
  assert.deepEqual(list(undefined),[...names].sort());
  assert.deepEqual(list([pilot]),[...names].sort());
  for(const config of [[],[pilot+'-other'],[pilot,null],null,true,{},pilot,['*'],[pilot,'']])
    assert.deepEqual(list(config),[]);
  assert.deepEqual(list([pilot],{applyRoomEdit:undefined}),[]);
});
