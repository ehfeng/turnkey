// Copy beside node_modules in a clean install of the packed archive.
// Only use public package entry points and a disposable native project.
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {nodeDesignStorage} from 'turnkey/design-plugin';
import {createProjectStore} from 'turnkey/project-store';
import {createProjectService} from 'turnkey/project-api';
import {handleProjectMcpRequest} from 'turnkey/project-mcp';
import {createRoomAgent} from 'turnkey/room-agent';

test('packaged room agent verifies guards, reuses the saved room and supports one-off MCP receipts',async t=>{
  const projectId='ceramics',branch='main',roomId='kiln-room',levelId='annex',actor={id:'ceramist'};
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const store=createProjectStore({projectId,...nodeDesignStorage(db)});
  const {revisionId:base}=store.initializeProject({actor,branch,operationId:'measure',state:{
    model:{schemaVersion:1,placementValidationVersion:1,levels:[{id:levelId,name:'Annex',elevationMm:0}],
      rooms:[{id:roomId,name:'Kiln room',levelId,originMm:[0,0],polygonMm:[[0,0],[4900,0],[4900,3900],[0,3900]]}],
      walls:[],openings:[]},
    catalog:{assets:[{id:'cube',widthMm:500,depthMm:500,heightMm:600,
      placementEnvelope:{support:'floor',minMm:[-250,-250,0],maxMm:[250,250,600]}}]},
    design:{schemaVersion:1,geometryRevision:'measured',instances:['cart','stand'].map((id,i)=>({
      id,roomId,assetRevision:'cube',xMm:1000+i*2000,yMm:1800,zMm:0,yawDeg:0}))},
    boards:{},viewer:{},
  }});
  const head=()=>store.listBranches().find(b=>b.name===branch).headRevisionId;
  const service=createProjectService({store,authorize:()=>({actor})});
  async function rpc(method,params={}){
    const response=await handleProjectMcpRequest(new Request('https://studio.example/mcp',{
      method:'POST',headers:{'content-type':'application/json',accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),
    }),service);
    assert.equal(response.status,200);
    const {result,error}=await response.json();
    assert.equal(error,undefined);
    assert.ok(!result.isError,result.content?.[0]?.text);
    return result;
  }
  const {tools}=await rpc('tools/list');
  const schema=name=>tools.find(tool=>tool.name===name).inputSchema;
  assert.ok(['projectId','branch','roomId'].every(k=>schema('get_room_edit_context').required.includes(k)));
  for(const name of ['evaluate_room_edit','apply_room_edit']){
    assert.equal(schema(name).properties.receiptOnly.type,'boolean');
    assert.ok(!schema(name).required.includes('receiptOnly'));
    assert.equal(schema(name).required.includes('operationId'),name==='apply_room_edit');
  }
  const uri=tools.find(tool=>tool.name==='apply_room_edit')._meta.ui.resourceUri;
  const {contents:[card]}=await rpc('resources/read',{uri});
  assert.match(card.text,/turnkey\.place\/roomContext/);

  const calls=[];
  const direct=(name,args)=>rpc('tools/call',{name,arguments:args});
  const agent=createRoomAgent(async(name,args)=>{
    calls.push({name,args});
    return (await direct(name,args)).structuredContent;
  },()=>({projectId,branch,roomId,revisionId:head(),actor:actor.id,canEdit:true,
    live:true,accessVersion:'access-1',decisionVersion:'decision-1'}));
  assert.equal(await agent.preload(),true);
  const requiredGaps=[{instanceIds:['cart','stand'],minimumMm:1200}];
  const proposal={do:[{move:'cart',to:'stand',mm:300}],gaps:[{a:'cart',b:'stand',min:1200}]};
  const preview=await agent.prepare({requiredGaps});
  assert.equal(preview.packet.mode,'preview');
  assert.deepEqual(preview.packet.context.furniture.rows.map(row=>row[0]),['cart','stand']);
  const sample=await preview.submit(proposal);
  assert.equal(head(),base);
  assert.equal(sample.result.saved,false);
  assert.match(sample.confirmation,/Preview.*cart–stand 1200 mm/);
  const oneOff=await direct('evaluate_room_edit',{...calls[1].args,receiptOnly:true});
  assert.equal(oneOff.structuredContent.displayMode,'preview');
  assert.equal(oneOff.structuredContent.context,undefined);
  assert.deepEqual(oneOff._meta['turnkey.place/roomContext'],sample.result.context);
  assert.deepEqual(JSON.parse(oneOff.content[0].text),oneOff.structuredContent);
  assert.equal(head(),base);

  const save={mode:'save',operationId:'approach',requiredGaps};
  const invalid=await agent.prepare(save);
  await assert.rejects(invalid.submit({...proposal,gaps:[]}),/gap checks/);
  assert.equal(head(),base);
  assert.deepEqual(calls.map(c=>c.name),['get_room_edit_context','evaluate_room_edit']);

  // The proposed gap is exactly equal to its inclusive minimum.
  const accepted=await (await agent.prepare(save)).submit(proposal);
  const saved=head();
  assert.notEqual(saved,base);
  assert.equal(accepted.result.saved,true);
  assert.equal(accepted.result.revisionId,saved);
  assert.match(accepted.confirmation,/saved.*cart–stand 1200 mm/);
  const revision=store.getRevision(saved);
  assert.deepEqual(revision.parentRevisionIds,[base]);
  assert.equal(revision.operationId,save.operationId);
  assert.deepEqual(revision.state.design.instances.map(f=>f.xMm),[1300,3000]);

  const followUp=await agent.prepare({...save,operationId:'one-more'});
  const blocked=await followUp.submit({...proposal,do:[{move:'cart',to:'stand',mm:1}]});
  assert.deepEqual(calls.map(c=>c.name),['get_room_edit_context','evaluate_room_edit','apply_room_edit','apply_room_edit']);
  assert.equal(calls[3].args.baseRevisionId,saved);
  assert.equal(blocked.result.saved,false);
  assert.equal(blocked.result.status,'blocked');
  assert.match(blocked.confirmation,/Nothing was saved.*cart–stand 1199 mm.*1200 mm/);
  assert.equal(head(),saved);

  // Replaying the same operation with a different presentation is idempotent.
  // Both the human-readable and structured MCP channels omit the full room.
  const receipt=await direct('apply_room_edit',{...calls[2].args,receiptOnly:true});
  assert.equal(receipt.structuredContent.revisionId,saved);
  assert.equal(receipt.structuredContent.context,undefined);
  assert.deepEqual(JSON.parse(receipt.content[0].text),receipt.structuredContent);
  assert.deepEqual(receipt._meta['turnkey.place/roomContext'],accepted.result.context);
  const declined=await direct('apply_room_edit',{...calls[3].args,receiptOnly:true});
  assert.deepEqual(declined.structuredContent,blocked.result);
  assert.equal(head(),saved);
});
