import assert from 'node:assert/strict';
import test from 'node:test';
import {handleProjectMcpRequest} from '../server/project-mcp.mjs';
import {validateToolArguments} from '../server/project-api.mjs';
import {connectRpc,homeApp} from './fixtures/home-app.mjs';
import {setupArguments} from './fixtures/native-home.mjs';

const roomId='sunrise',branch='main',key='turnkey.place/roomContext';
const move={type:'move_toward',id:'red',targetId:'blue',distanceMm:200};
const gap={instanceIds:['red','blue'],minimumMm:1200};
const evaluate='evaluate_room_edit',apply='apply_room_edit';

async function setup(t) {
  const {state}=setupArguments('fixture',{roomId,levelId:'lane'});
  state.model.placementValidationVersion=1;
  state.catalog={assets:[{id:'bench',widthMm:600,depthMm:400,heightMm:500,
    placementEnvelope:{support:'floor',minMm:[-300,-200,0],maxMm:[300,200,500]}}]};
  state.design.instances=['red','blue'].map((id,i)=>({
    roomId,id,assetRevision:'bench',xMm:1000+i*2000,yMm:1200,zMm:0,yawDeg:0,
  }));
  const {directory,request,login,settle}=homeApp(t);
  const cookie=await login('editor');
  const {id:projectId}=(await directory.changeHome('editor','create',{name:'Receipt',slug:'receipt',requestId:'receipt'})).project;
  const editor=await connectRpc(request,cookie);
  const call=(rpc,name,args)=>ok(rpc,'tools/call',{name,arguments:{projectId,...args}});
  const {structuredContent:{revisionId:baseRevisionId}}=await call(editor,'initialize_project',{branch,operationId:'seed',state});
  const edit={projectId,branch,roomId,baseRevisionId,actions:[move],clearances:[gap]};
  return {edit,editor,call,settle,connect:(path,scope)=>connectRpc(request,cookie,path,scope)};
}

async function ok(rpc,method,params={}) {
  const response=await rpc(method,params);
  const {result,error}=await response.json();
  assert.equal(response.status,200,error?.message);
  assert.equal(error,undefined);
  assert.ok(!result.isError,result.content?.[0].text);
  return result;
}

function compare(full,compact) {
  const {context,...receipt}=full.structuredContent;
  assert.ok(context);
  assert.equal(full._meta?.[key],undefined);
  assert.deepEqual(compact.structuredContent,receipt);
  assert.deepEqual(compact.content,[{type:'text',text:JSON.stringify(receipt)}]);
  assert.deepEqual(compact._meta[key],context);
}

function kept(result) {
  assert.equal(result._meta?.[key],undefined);
  assert.ok(result.structuredContent.context||result.structuredContent.contextUnavailable);
  assert.deepEqual(JSON.parse(result.content[0].text),result.structuredContent);
  return result.structuredContent;
}

test('both OAuth routes advertise and deliver an opt-in receipt without changing permissions or operation identity',async t=>{
  const {edit,editor,call,connect,settle}=await setup(t);
  const save={...edit,operationId:'toward',receiptOnly:true};
  const projectPath='/api/projects/'+edit.projectId+'/mcp';
  for (const path of ['/mcp',projectPath]) {
    const reader=await connect(path,'turnkey:read');
    const {tools}=await ok(reader,'tools/list');
    const docs=async topic=>(await call(reader,'get_model_documentation',{topic})).structuredContent;
    assert.match(JSON.stringify(await docs('room_edits')),/receiptOnly/);
    assert.ok(!tools.find(tool=>tool.name==='get_room_edit_context').inputSchema.properties.receiptOnly);
    for (const name of [apply,evaluate]) {
      const {inputSchema}=tools.find(tool=>tool.name===name);
      assert.equal(inputSchema.properties.receiptOnly.type,'boolean');
      assert.ok(!inputSchema.required.includes('receiptOnly'));
      assert.deepEqual((await docs('tool/'+name)).inputSchema.properties.receiptOnly,inputSchema.properties.receiptOnly);
    }
    const full=await call(reader,evaluate,edit);
    const compact=await call(reader,evaluate,{...edit,receiptOnly:true});
    compare(full,compact);
    const version='2026-07-28';
    const modern=await reader('tools/call',{name:evaluate,arguments:{...edit,receiptOnly:true},_meta:{
      'io.modelcontextprotocol/protocolVersion':version,'io.modelcontextprotocol/clientCapabilities':{},
    }},path,{'MCP-Protocol-Version':version,'Mcp-Method':'tools/call','Mcp-Name':evaluate});
    const {result}=await modern.json();
    assert.equal(result.resultType,'complete');
    assert.ok(result._meta['io.modelcontextprotocol/serverInfo']);
    compare(full,result);
    validateToolArguments(compact.structuredContent,tools.find(tool=>tool.name===evaluate).outputSchema);
    assert.equal(compact.structuredContent.edits[0].pose.xMm,1200);
    assert.equal(compact.structuredContent.clearances[0].distanceMm,1200);
    assert.equal(compact._meta[key].canEdit,false);
    assert.equal((await reader('tools/call',{name:apply,arguments:save})).status,403);
  }
  const refused=await editor('tools/call',{name:apply,arguments:{...save,receiptOnly:'true'}});
  assert.equal((await refused.json()).result?.isError,true);
  for (const clearances of [undefined,[{instanceIds:gap.instanceIds}]]) {
    const input={...edit,clearances};
    compare(await call(editor,evaluate,input),await call(editor,evaluate,{...input,receiptOnly:true}));
  }
  const twice={...edit,actions:[move,{type:'rotate_by',id:'red',degrees:180}]};
  compare(await call(editor,evaluate,twice),await call(editor,evaluate,{...twice,receiptOnly:true}));
  const blocked={...save,operationId:'blocked',clearances:[{...gap,minimumMm:1201}]};
  assert.equal(kept(await call(editor,apply,blocked)).displayMode,'unchanged');
  const noop={...save,operationId:'undo',actions:[move,{...move,type:'move_away'}]};
  assert.equal(kept(await call(editor,apply,noop)).saved,false);
  assert.equal(kept(await call(editor,evaluate,{...edit,actions:noop.actions,receiptOnly:true})).saved,false);
  const compact=await call(editor,apply,save);
  assert.equal(compact.structuredContent.saved,true);
  const project=await connect(projectPath);
  const full=await call(project,apply,{...edit,operationId:save.operationId});
  compare(full,compact);
  compare(await call(editor,apply,{...save,receiptOnly:false}),compact);
  for (const [code,patch] of [['operation_reused',{actions:[{...move,distanceMm:190}]}],['branch_conflict',{operationId:'late'}]]) {
    const {result}=await (await editor('tools/call',{name:apply,arguments:{...save,...patch}})).json();
    assert.equal(result.isError,true);
    assert.equal(result.structuredContent.error.code,code);
    assert.equal(result._meta[key],undefined);
  }
  assert.equal(compact._meta[key].furniture.find(item=>item.id==='red').xMm,1200);
  const next=await call(editor,apply,{...save,baseRevisionId:compact.structuredContent.revisionId,
    operationId:'away',actions:[{...move,type:'move_away'}]});
  assert.equal(next.structuredContent.saved,true);
  const replay=kept(await call(editor,apply,save));
  assert.equal(replay.context.stale,true);
  assert.equal(replay.revisionId,compact.structuredContent.revisionId);
  await settle();
});

test('receiptOnly keeps review information for partial, stale, unsupported or uncertain results',async t=>{
  const {edit,editor,call,settle}=await setup(t);
  const {structuredContent:pass}=await call(editor,evaluate,edit);
  const params={name:evaluate,arguments:{...edit,receiptOnly:true}};
  async function projectResult(result,requestParams=params) {
    const request=new Request('https://fixture.example/mcp',{method:'POST',
      headers:{Accept:'application/json, text/event-stream','Content-Type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:requestParams})});
    const response=await handleProjectMcpRequest(request,{authenticate:()=>true,execute:()=>result});
    return (await response.json()).result;
  }
  assert.deepEqual((await projectResult(pass))._meta?.[key],pass.context);
  const rounding={...pass,clearances:[{...pass.clearances[0],distanceMm:1199.9999999999}]};
  assert.deepEqual((await projectResult(rounding))._meta?.[key],pass.context);
  for (const patch of [{stale:true},{truncated:true},{incomplete:true},{omitted:{constraints:1}},{constraints:[{}]},
    {roomId:'other'},{branch:'other'},{revisionId:'other'},{projectId:'other'},
    {schemaVersion:2},{room:{...pass.context.room,polygonMm:null}},{furniture:[{placementEnvelope:'unknown'}]},
    {scope:'source_inputs'},{editPath:'working_copy'},{relatedDecisions:[{}]},{recordedDecisions:[{}]}]) {
    const result={...pass,context:{...pass.context,...patch}};
    assert.deepEqual(kept(await projectResult(result)),result);
  }
  for (const patch of [{truncated:true},{status:'unknown'},{issues:[{}]},{warnings:[{}]},
    {counts:{issues:1,warnings:0}},{clearances:[]},{clearances:[{status:'unknown'}]},
    {clearances:[{...pass.clearances[0],distanceMm:1199}]},
    {clearances:[{...pass.clearances[0],instanceIds:['red','blue','extra']}]},
    {affectedObjectIds:['blue']},{affectedObjectIds:['red','red']},
    {edits:[{...pass.edits[0],pose:{zMm:5}}]},{edits:[{...pass.edits[0],pose:{xMm:'1200'}}]},
    {clearances:[{...pass.clearances[0],met:false}]},{clearances:[{...pass.clearances[0],instanceIds:['red','other']}]},
    {clearances:[{...pass.clearances[0],minimumMm:1100}]},{contextUnavailable:true},{constraints:[{}]}]) {
    const result={...pass,...patch};
    assert.deepEqual(kept(await projectResult(result)),result);
  }
  const save={...edit,operationId:'confirm'};
  const {structuredContent:saved}=await call(editor,apply,save);
  const saveRequest={name:apply,arguments:{...save,receiptOnly:true}};
  assert.deepEqual((await projectResult(saved,saveRequest))._meta?.[key],saved.context);
  for (const patch of [{id:'absent'},{id:'blue'},{pose:{xMm:1201}},{pose:{}}]) {
    const result={...saved,edits:[{...saved.edits[0],...patch}]};
    assert.deepEqual(kept(await projectResult(result,saveRequest)),result);
  }
  await settle();
});
