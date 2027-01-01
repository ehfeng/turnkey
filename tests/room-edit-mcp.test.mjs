import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {nodeDesignStorage} from '../server/design-plugin.mjs';
import {createProjectStore} from '../server/project-store.mjs';
import {createProjectService,validateToolArguments} from '../server/project-api.mjs';
import {handleProjectMcpRequest} from '../server/project-mcp.mjs';
import {createAccountMcpService} from '../server/account-mcp.mjs';
import {DesignError} from '../shared/design.mjs';
import {preloadRoomEdit,resumeRoomEdit} from 'turnkey/room-edit-session';
import {connectRpc,homeApp} from './fixtures/home-app.mjs';
import {mcpVersion} from '../server/mcp-catalog.mjs';
import {setupArguments} from './fixtures/native-home.mjs';

const scope={projectId:'indigo',branch:'main',roomId:'loft'};
const actor={id:'editor'};
const change={actions:[{type:'move_toward',id:'stool',targetId:'desk',distanceMm:300}],
  clearances:[{instanceIds:['stool','desk'],minimumMm:1200}]};
const operationId='nudge-1';

function roomState(roomId) {
  const {state}=setupArguments('fixture',{roomId,levelId:'attic'});
  state.model.placementValidationVersion=1;
  state.catalog={assets:[{id:'block',widthMm:500,depthMm:400,heightMm:440,
    placementEnvelope:{support:'floor',minMm:[-250,-200,0],maxMm:[250,200,440]}}]};
  state.design.instances=['stool','desk'].map((id,i)=>({
    roomId,id,assetRevision:'block',xMm:1000+i*2000,yMm:1000,zMm:0,yawDeg:0,
  }));
  return state;
}

function fixture(t,{logEdits=false}={}) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const {projectId,branch,roomId}=scope;
  const store=createProjectStore({projectId,...nodeDesignStorage(db)});
  const state=roomState(roomId);
  const {revisionId}=store.initializeProject({operationId:'seed',actor,branch,state:{...state,boards:{},viewer:{}}});
  const service=createProjectService({store,logEdits,authorize(request,{action}){
    const token=request.headers.get('Authorization');
    if (token==='Bearer '+action || token==='Bearer editor') return {actor};
    throw new DesignError(403,'insufficient_scope','Missing '+action+' access.');
  }});
  const account=createAccountMcpService({
    authenticate:()=>({actor,homes:[{id:projectId,name:'Study'}],canWrite:true}),
    projectService:()=>service,
  });
  const request=(token,body)=>new Request('https://rooms.example/mcp',{method:'POST',headers:{
    'Content-Type':'application/json',Accept:'application/json, text/event-stream',Authorization:'Bearer '+token,
  },body:JSON.stringify(body)});
  async function rpc(method,params,token='editor',target=account) {
    const response=await handleProjectMcpRequest(request(token,{jsonrpc:'2.0',method,id:1,params}),target);
    const {result,error}=await response.json();
    if (error || result?.isError) {
      const problem=error?.data??result?.structuredContent.error;
      throw Object.assign(new Error(problem?.message??error?.message),problem);
    }
    return result;
  }
  const calls=[];
  async function call(name,args,token) {
    calls.push(name);
    const {structuredContent}=await rpc('tools/call',{name,arguments:args},token);
    const schema=service.listTools().find(tool=>tool.name===name)?.outputSchema;
    if(schema) validateToolArguments(structuredContent,schema);
    return structuredContent;
  }
  const head=()=>store.listBranches()[0].headRevisionId;
  return {service,store,head,call,calls,rpc,revisionId,request};
}

test('account catalog and per-project documentation agree on checked room actions',async t=>{
  const {rpc,call,store}=fixture(t);
  const {tools}=await rpc('tools/list',{});
  const docs=topic=>call('get_model_documentation',{projectId:scope.projectId,topic});
  const index=await docs();
  assert.ok(index.topics.includes('room_edits'));
  assert.equal((await docs('room_edits')).example.tool,'apply_room_edit');
  for (const name of ['get_room_edit_context','evaluate_room_edit','apply_room_edit']) {
    const tool=tools.find(row=>row.name===name);
    assert.equal(tool.annotations.readOnlyHint,name!=='apply_room_edit');
    assert.equal(tool.inputSchema.properties.projectId.const,undefined);
    const doc=await docs('tool/'+name);
    assert.deepEqual(tool.inputSchema,doc.inputSchema);
    assert.deepEqual(tool.outputSchema,doc.outputSchema);
    assert.ok(index.workflows.some(group=>group.tools.includes(name)));
  }
  const limited=createProjectService({store:{...store,applyRoomEdit:undefined},authorize:()=>({actor})});
  assert.ok(!limited.listTools().some(tool=>tool.name.includes('room_edit')));
  const {resources}=await rpc('resources/list',{},'editor',limited);
  assert.ok(!resources.some(item=>item.uri.startsWith('ui://turnkey/room-edit-')));
  await assert.rejects(rpc('tools/call',{name:'get_model_documentation',
    arguments:{projectId:scope.projectId,topic:'room_edits'}},'editor',limited),{code:'unknown_topic'});
});

test('host preloads once, keeps preview out of the next turn and retries against the original head',async t=>{
  const {call,calls,head,revisionId}=fixture(t);
  const pending=preloadRoomEdit(call,scope);
  assert.deepEqual(calls,['get_room_edit_context']);
  const room=await pending;
  assert.equal(room.context.revisionId,revisionId);
  const preview=await room.evaluate({...change,operationId,branch:'other',baseRevisionId:'ignored'});
  assert.equal(preview.saved,false);
  assert.equal(preview.displayMode,'preview');
  assert.equal(preview.clearances[0].distanceMm,1200);
  assert.equal(preview.context.furniture[0].xMm,1000);
  assert.equal(head(),revisionId);
  const result=await room.apply({...change,operationId});
  assert.equal(result.saved,true);
  assert.equal(result.revisionId,head());
  assert.equal(result.context.furniture[0].xMm,1300);
  const next=resumeRoomEdit(call,result.context);
  const followUp=await next.apply({operationId:'nudge-2',actions:[{type:'move_by',id:'desk',dyMm:100}]});
  assert.equal(followUp.saved,true);
  assert.equal(followUp.baseRevisionId,result.revisionId);
  assert.deepEqual(calls,['get_room_edit_context','evaluate_room_edit','apply_room_edit','apply_room_edit']);
  const replay=await room.apply({...change,operationId});
  assert.equal(replay.revisionId,result.revisionId);
  assert.equal(replay.context.stale,true);
  assert.equal(replay.displayMode,'saved');
  assert.equal(replay.context.canEdit,false);
  assert.throws(()=>resumeRoomEdit(call,replay.context).evaluate(change),/current/);
  await assert.rejects(room.apply({...change,operationId:'stale'}),{code:'branch_conflict'});
  assert.equal(head(),followUp.revisionId);
});

test('room editing enforces membership, read and write access, and action-specific fields',async t=>{
  const {call,revisionId,service,request,head}=fixture(t);
  const input={...scope,baseRevisionId:revisionId,...change,operationId};
  const read=await preloadRoomEdit((name,args)=>call(name,args,'read'),scope);
  assert.equal(read.context.canEdit,false);
  assert.equal((await read.evaluate(change)).saved,false);
  assert.throws(()=>read.apply(input),/write access/);
  await assert.rejects(call('get_room_edit_context',{...scope,projectId:'other'}),{code:'project_not_found'});
  for (const token of ['read','write'])
    await assert.rejects(service.execute('apply_room_edit',input,request(token)),{code:'insufficient_scope'});
  for (const actions of [[{type:'unknown'}],[{...change.actions[0],dxMm:100}],
    [{type:'move_by',id:'stool'}],[{type:'rotate_by',id:'stool',degrees:1.25}]])
    await assert.rejects(call('apply_room_edit',{...input,actions}),{code:'invalid_arguments'});
  await assert.rejects(call('get_room_edit_context',{...scope,workingCopyId:'copy'}),{code:'invalid_arguments'});
  await assert.rejects(preloadRoomEdit(async()=>({...read.context,roomId:'other'}),scope),/roomId/);
  for (const patch of [{scope:'source_inputs'},{editPath:'working_copy'},{truncated:true},{incomplete:true}])
    assert.throws(()=>resumeRoomEdit(call,{...read.context,...patch}).evaluate(change),/complete/);
  assert.equal(head(),revisionId);
});

test('a passing no-op save stays unchanged and never becomes a hypothetical edit',async t=>{
  const {call,head,revisionId}=fixture(t);
  const room=await preloadRoomEdit(call,scope);
  const result=await room.apply({actions:[change.actions[0],{...change.actions[0],type:'move_away'}],operationId});
  assert.equal(result.status,'pass');
  assert.equal(result.saved,false);
  assert.equal(result.displayMode,'unchanged');
  assert.equal(head(),revisionId);
});

test('failed guard keeps current context and saved receipt survives a failed refresh',async t=>{
  const {call,revisionId,store,head}=fixture(t,{logEdits:true});
  const logs=[];
  t.mock.method(console,'info',row=>logs.push(row));
  const room=await preloadRoomEdit(call,scope);
  const result=await room.apply({...change,operationId:'guard',
    clearances:[{...change.clearances[0],minimumMm:1201}]});
  assert.equal(result.status,'blocked');
  assert.equal(result.displayMode,'unchanged');
  assert.equal(result.saved,false);
  assert.equal(result.context.revisionId,revisionId);
  assert.equal(result.clearances[0].met,false);
  const broken=t.mock.method(store,'relatedDecisions',()=>{throw Error('Refresh failed');});
  const receipt=await room.apply({...change,operationId});
  assert.equal(receipt.saved,true);
  assert.equal(receipt.contextUnavailable,true);
  assert.equal(receipt.displayMode,'saved');
  assert.equal(receipt.revisionId,head());
  broken.mock.restore();
  const retry=await room.apply({...change,operationId});
  assert.equal(retry.context.revisionId,receipt.revisionId);
  assert.deepEqual(logs.filter(row=>row.event==='project_edit').map(row=>row.outcome),['unchanged','success','success']);
});

test('both hosted OAuth routes link the same isolated card to read-only previews and authorized saves',async t=>{
  const {directory,request,login,settle}=homeApp(t);
  const cookie=await login('editor');
  const {id:projectId}=(await directory.changeHome('editor','create',{name:'Gallery',slug:'gallery',requestId:'gallery'})).project;
  const editor=await connectRpc(request,cookie);
  async function result(rpc,method,params={}) {
    const response=await rpc(method,params);
    const {result,error}=await response.json();
    assert.equal(response.status,200,error?.message);
    assert.equal(error,undefined);
    assert.ok(!result.isError,result.content?.[0].text);
    return result;
  }
  const {branch,roomId}=scope;
  const call=(rpc,name,input)=>result(rpc,'tools/call',{name,arguments:{projectId,...input}});
  const {structuredContent:{revisionId:baseRevisionId}}=await call(editor,'initialize_project',
    {branch,operationId:'setup',state:roomState(roomId)});
  const edit={branch,roomId,baseRevisionId,...change};
  const save={name:'apply_room_edit',arguments:{projectId,...edit,operationId}};
  const uri='ui://turnkey/room-edit-'+mcpVersion+'.html';
  for (const path of ['/mcp','/api/projects/'+projectId+'/mcp']) {
    const reader=await connectRpc(request,cookie,path,'turnkey:read');
    const {tools}=await result(reader,'tools/list');
    const linked=tools.filter(tool=>tool._meta?.ui?.resourceUri===uri);
    assert.deepEqual(linked.map(tool=>tool.name).sort(),['apply_room_edit','evaluate_room_edit']);
    for (const tool of linked) {
      assert.deepEqual(tool._meta.ui.visibility,['model']);
      assert.equal(tool._meta['openai/outputTemplate'],uri);
      assert.deepEqual(tool._meta.securitySchemes,tool.securitySchemes);
      const scopes=tool.name==='apply_room_edit'?['turnkey:read','turnkey:write']:['turnkey:read'];
      assert.deepEqual(tool.securitySchemes,[{type:'oauth2',scopes}]);
      assert.ok(tool.outputSchema.required.includes('displayMode'));
      assert.deepEqual(tool.outputSchema.properties.displayMode.enum,['saved','preview','unchanged']);
    }
    const resource=(await result(reader,'resources/list')).resources.find(item=>item.uri===uri);
    assert.equal(resource.mimeType,'text/html;profile=mcp-app');
    const {contents:[app]}=await result(reader,'resources/read',{uri});
    assert.equal(app.uri,uri);
    assert.deepEqual(resource._meta.ui,app._meta.ui);
    assert.equal(app._meta.ui.preferredDisplayMode,'inline');
    assert.deepEqual(app._meta.ui.csp,{connectDomains:[],resourceDomains:[]});
    assert.deepEqual(app._meta['openai/widgetCSP'],{connect_domains:[],resource_domains:[]});
    assert.match(app.text,/ui\/notifications\/tool-result/);
    assert.ok(!app.text.includes(projectId));
    const preview=await call(reader,'evaluate_room_edit',edit);
    assert.deepEqual(JSON.parse(preview.content[0].text),preview.structuredContent);
    assert.equal(preview.structuredContent.displayMode,'preview');
    assert.equal(preview.structuredContent.context.furniture[0].xMm,1000);
    assert.equal(preview.structuredContent.edits[0].pose.xMm,1300);
    assert.equal((await reader('tools/call',save)).status,403);
    await reader.revoke();
    assert.equal((await reader('resources/read',{uri})).status,401);
  }
  const blocked={...edit,clearances:[{...change.clearances[0],minimumMm:1201}]};
  for (const name of ['evaluate_room_edit','apply_room_edit']) {
    const {structuredContent:denied}=await call(editor,name,{...blocked,...(name==='apply_room_edit'&&{operationId:'blocked'})});
    assert.equal(denied.displayMode,'unchanged');
    assert.equal(denied.context.furniture[0].xMm,1000);
  }
  const {structuredContent:saved}=await result(editor,'tools/call',save);
  assert.equal(saved.displayMode,'saved');
  assert.equal(saved.context.revisionId,saved.revisionId);
  assert.equal(saved.context.furniture[0].xMm,1300);
  await settle();
});

test('applyWithPreview shows checked geometry before the pinned write and isolates observer mutations',async t=>{
  const {call,head,revisionId}=fixture(t);
  const input=structuredClone({...change,operationId});
  const events=[],requests=[];
  const room=await preloadRoomEdit((name,args)=>{
    events.push(name);
    requests.push(structuredClone(args));
    return call(name,args);
  },scope);
  const pending=room.applyWithPreview(input,result=>{
    events.push(result.displayMode);
    if (result.displayMode==='preview') {
      events.push(head());
      input.actions[0].distanceMm=900;
      input.clearances[0].instanceIds.reverse();
      room.context.revisionId='foreign';
      throw Error('Renderer unavailable');
    }
    result.saved=false;
    return Promise.reject(Error('Detached card'));
  });
  input.operationId='different';
  input.clearances[0].minimumMm=1600;
  const receipt=await pending;
  assert.deepEqual(events,['get_room_edit_context','evaluate_room_edit','preview',revisionId,'apply_room_edit','saved']);
  assert.deepEqual(requests[1],{...scope,baseRevisionId:revisionId,...change});
  assert.deepEqual(requests[2],{...requests[1],operationId});
  assert.equal(receipt.saved,true);
  assert.equal(receipt.revisionId,head());
  assert.equal(receipt.context.furniture[0].xMm,1300);
});

test('applyWithPreview rejects invalid access before evaluation and stops at a failed clearance',async t=>{
  const {call,calls,head,revisionId}=fixture(t);
  const room=await preloadRoomEdit(call,scope);
  const show=t.mock.fn();
  const input={...change,operationId};
  for(const patch of [{stale:true},{truncated:true},{incomplete:true},{editPath:'working_copy'},
    {scope:'source_inputs'},{canEdit:false},{canEdit:'yes'}]) {
    const invalid=resumeRoomEdit(call,{...room.context,...patch});
    await assert.rejects(invalid.applyWithPreview(input,show),/native context|write access/);
  }
  for(const id of [undefined,'   ',42,'line\nbreak','x'.repeat(1025)])
    await assert.rejects(room.applyWithPreview({...input,operationId:id},show),/operationId/);
  await assert.rejects(room.applyWithPreview(input),/callback/);
  assert.equal(show.mock.callCount(),0);
  assert.deepEqual(calls,['get_room_edit_context']);
  const result=await room.applyWithPreview({...input,clearances:[{...change.clearances[0],minimumMm:1201}]},show);
  assert.equal(result.status,'blocked');
  assert.equal(show.mock.callCount(),1);
  assert.equal(show.mock.calls[0].arguments[0].displayMode,'unchanged');
  assert.deepEqual(calls,['get_room_edit_context','evaluate_room_edit']);
  assert.equal(head(),revisionId);
});

test('a mismatched or ineligible preview cannot trigger a write or a false confirmation',async t=>{
  const {call,calls,head,revisionId}=fixture(t);
  const room=await preloadRoomEdit(call,scope);
  const preview=await room.evaluate(change);
  const show=t.mock.fn();
  for(const patch of [{projectId:'other'},{baseRevisionId:'other'},{saved:true,displayMode:'saved'},
    {displayMode:'unchanged'},{truncated:true},{context:null},{context:{...preview.context,canEdit:false}},
    {context:{...preview.context,stale:true}}]) {
    const client=resumeRoomEdit((name,args)=>name==='evaluate_room_edit'?{...preview,...patch}:call(name,args),room.context);
    await assert.rejects(client.applyWithPreview({...change,operationId},show),/Unexpected|Refresh/);
  }
  assert.equal(show.mock.callCount(),0);
  assert.deepEqual(calls,['get_room_edit_context','evaluate_room_edit']);
  assert.equal(head(),revisionId);
});

test('ambiguous saves leave the preview unsaved until a single-call retry recovers the receipt',async t=>{
  const {call,calls,head}=fixture(t);
  let dropped=false;
  const room=await preloadRoomEdit(async(name,args)=>{
    const result=await call(name,args);
    if (name==='apply_room_edit'&&!dropped) {
      dropped=true;
      throw Error('Response lost');
    }
    return result;
  },scope);
  const modes=[],input={...change,operationId};
  await assert.rejects(room.applyWithPreview(input,row=>modes.push(row.displayMode)),/Response lost/);
  assert.deepEqual(modes,['preview']);
  const saved=head();
  const retry=await room.apply(input);
  assert.equal(retry.revisionId,saved);
  assert.equal(retry.displayMode,'saved');
  assert.equal(head(),saved);
  assert.deepEqual(calls,['get_room_edit_context','evaluate_room_edit','apply_room_edit','apply_room_edit']);
});
