import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {nodeDesignStorage} from '../server/design-plugin.mjs';
import {createProjectAssetService,createProjectUploadRegistry} from '../server/project-assets.mjs';
import {createProjectStore} from '../server/project-store.mjs';
import {createProjectService,handleProjectRequest} from '../server/project-api.mjs';
import {handleProjectMcpRequest} from '../server/project-mcp.mjs';
import {DesignError} from '../shared/design.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==','base64');
const origin='https://projects.example',projectId='studio',roomId='workroom',branch='main';
const root=origin+'/api/projects/'+projectId;
const editor={issuer:'example',subject:'editor'};
const state={
  model:{schemaVersion:1,levels:[{id:'ground',name:'Ground floor',elevationMm:0}],
    rooms:[{id:roomId,name:'Workroom',levelId:'ground',polygonMm:[[0,0],[3200,0],[3200,2400],[0,2400]]}],
    walls:[],openings:[]},
  design:{schemaVersion:1,geometryRevision:'survey-1',instances:[]},
  viewer:{packageVersion:'fixture'},
};
function fixture(t) {
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const storage=nodeDesignStorage(db),blobs=new Map();
  const store=createProjectStore({...storage,projectId});
  const objects={put:(key,body,asset)=>blobs.set(key,{body,mimeType:asset.mimeType}),get:key=>blobs.get(key),delete:key=>blobs.delete(key)};
  const uploads=createProjectUploadRegistry({...storage,projectId,objects});
  function authorize(request,{action}) {
    switch(request.headers.get('Authorization')) {
      case 'editor':return {actor:editor};
      case 'reader':
        if(action==='read') return {actor:{issuer:'example',subject:'reader'}};
        throw new DesignError(403,'forbidden','A project editor is required.');
      default:return null;
    }
  }
  const assets=createProjectAssetService({backend:uploads,authorize,projectId});
  const service=createProjectService({store,authorize,boardTools:{resolveAsset:uploads.resolveAsset}});
  async function http(path,input,token='editor',status=200) {
    const request=new Request(root+'/'+path,{method:input===undefined?'GET':'POST',
      headers:{Authorization:token,'Content-Type':'application/json'},body:input===undefined?undefined:JSON.stringify(input)});
    const response=await handleProjectRequest(request,service),data=await response.json();
    assert.equal(response.status,status,JSON.stringify(data));return data;
  }
  async function mcp(method,params,token='editor',status=200) {
    const request=new Request(root+'/mcp',{method:'POST',
      headers:{Authorization:token,Accept:'application/json, text/event-stream','Content-Type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
    const response=await handleProjectMcpRequest(request,service);
    assert.equal(response.status,status);const envelope=await response.json();return envelope.result ?? envelope.error;
  }
  const call=async(name,args,token)=>{
    const result=await mcp('tools/call',{name,arguments:{projectId,...args}},token);
    assert.equal(result.isError,false,JSON.stringify(result));return result.structuredContent;
  };
  return {store,assets,http,mcp,call};
}

test('a reader can discover a blank project and reopen an editor’s measured, evidenced design at a named checkpoint',async t=>{
  const {store,assets,http,mcp,call}=fixture(t);
  const listed=await mcp('tools/list',{},'reader');
  const batch=listed.tools.find(t=>t.name==='apply_project_edits');
  assert.equal(batch.inputSchema.properties.projectId.const,projectId);
  assert.equal(listed.tools.find(t=>t.name==='initialize_project').inputSchema.properties.projectId.const,projectId);
  for(const name of ['add_evidence','add_measurement','record_decision','record_permit','record_validation']) {
    assert.ok(batch.inputSchema.properties.edits.items.oneOf.some(op=>op.properties.type.const===name));
    assert.ok(!listed.tools.some(t=>t.name===name));
  }
  assert.equal((await http('session',undefined,'reader')).canEdit,false);
  const upload=token=>assets(new Request(root+'/assets',{method:'POST',headers:{Authorization:token},body:png}));
  assert.equal((await upload('reader')).status,403);
  const response=await upload('editor');assert.equal(response.status,201);
  const image=await response.json();
  const floorPlan={id:'survey',assetId:image.id,rooms:[{id:roomId,name:'Workroom',polygon:[[0,0],[1,0],[1,1],[0,1]]}]};
  const setup={branch,operationId:'setup',state,floorPlan};
  await http('setup',setup,'reader',403);
  assert.deepEqual(store.listBranches(),[]);
  const start=await http('setup',setup);
  assert.deepEqual(await call('initialize_project',setup),start);
  const snapshot=await http('branches/main/snapshot',undefined,'reader');
  assert.equal(snapshot.revisionId,start.revisionId);
  const photo={id:'survey-image',assetId:image.id,sha256:image.sha256};
  const evidenceRequest={branch,baseRevisionId:start.revisionId,operationId:'evidence',record:photo};
  await http('tools/add_evidence',evidenceRequest,'reader',403);
  const evidence=await call('apply_project_edits',{branch,baseRevisionId:start.revisionId,operationId:'evidence',edits:[{type:'add_evidence',record:photo}]});
  assert.deepEqual(await http('tools/add_evidence',evidenceRequest),evidence);
  const reading={id:'height',roomId,evidenceIds:[photo.id],classification:'reported',original:{value:9,unit:'ft'},normalizedMm:2743.2};
  const measured=await http('tools/add_measurement',{branch,operationId:'reading',baseRevisionId:evidence.revisionId,record:reading});
  const corrected={...reading,id:'checked-height',classification:'measured',original:{value:270,unit:'cm'},normalizedMm:2700};
  const correctedReceipt=await call('add_measurement',{branch,operationId:'check-reading',baseRevisionId:measured.revisionId,record:corrected,supersedesId:reading.id});
  const decision={id:'ceiling',questionId:'ceiling-plan',status:'accepted',choice:'retain',roomId,evidenceIds:[photo.id]};
  const args={branch,operationId:'decision',baseRevisionId:correctedReceipt.revisionId,record:decision};
  const denied=await mcp('tools/call',{name:'record_decision',arguments:{projectId,...args}},'reader',403);
  assert.equal(denied.data.code,'forbidden');
  const chosen=await call('record_decision',args);
  const permit={id:'survey-release',roomId,status:'submitted',scope:'Survey plan.\nMeasure return wall.',
    frozenRelease:{revisionId:chosen.revisionId,artifacts:[{sha256:image.sha256}]}};
  const submit={branch,operationId:'permit',baseRevisionId:chosen.revisionId,edits:[{type:'record_permit',record:permit}]};
  const release=await http('edits',submit);
  assert.deepEqual(await call('apply_project_edits',submit),release);
  const validation={id:'review',roomId,valid:true,ruleRevision:'survey-review-v1',inputRevisionId:chosen.revisionId,evidenceIds:[photo.id]};
  const validated=await http('tools/record_validation',{branch,operationId:'validate',baseRevisionId:release.revisionId,record:validation});
  const checkpoint=await http('checkpoints',{name:'Survey accepted',operationId:'checkpoint',revisionId:validated.revisionId});
  const selected=await call('get_design_checkpoint',{checkpointId:checkpoint.id},'reader');
  const room=await http('rooms/'+roomId+'/context?revisionId='+selected.revisionId,undefined,'reader');
  assert.deepEqual(room.records.evidence,[photo]);
  assert.deepEqual(room.records.measurements.find(r=>r.id===reading.id),{...reading,supersededById:corrected.id});
  assert.deepEqual(room.records.measurements.find(r=>r.id===corrected.id),{...corrected,supersedesId:reading.id});
  assert.deepEqual(room.records.decisions,[{...decision,actor:editor}]);
  assert.deepEqual(room.records.permits,[permit]);
  assert.deepEqual(room.records.validations,[validation]);
  const historical=await call('get_room_context',{roomId,revisionId:measured.revisionId},'reader');
  assert.deepEqual(historical.records.measurements,[reading]);
  assert.deepEqual(historical.records.decisions,[]);
  const changes=await http('branches/main/changes?cursor='+encodeURIComponent(snapshot.cursor),undefined,'reader');
  assert.equal(changes.changes.at(-1).revisionId,selected.revisionId);
  const pinned=await assets(new Request(root+'/assets/'+image.sha256,{headers:{Authorization:'reader'}}));
  assert.deepEqual(Buffer.from(await pinned.arrayBuffer()),png);
});

test('a choice follows a chair moved directly, with filters for its original review scope',async t=>{
  const {http,call}=fixture(t);
  const layout={...structuredClone(state),boards:{}};
  layout.model.rooms.push({id:'porch',levelId:'ground',name:'Porch',originMm:[3200,0],polygonMm:[[3200,0],[6400,0],[6400,2400],[3200,2400]]});
  layout.model.walls.push({id:'shared',roomIds:[roomId,'porch'],startMm:[3200,0],endMm:[3200,2400],heightMm:2500,thicknessMm:120});
  layout.design.instances.push({id:'chair',roomId,assetRevision:'oak',xMm:900,yMm:700,zMm:0,yawDeg:0});
  const {revisionId}=await http('setup',{state:layout,operationId:'start',branch});
  await http('branches',{fromRevisionId:revisionId,name:'option',operationId:'option'});
  layout.design.instances[0].xMm=1100;
  const edited=await http('commits',{state:layout,branch:'option',expectedHeadRevisionId:revisionId,operationId:'slide'});
  const plan=await http('merge-plans',{operationId:'plan',sourceBranch:'option',targetBranch:branch,
    expectedSourceHeadRevisionId:edited.revisionId,expectedTargetHeadRevisionId:revisionId});
  const merged=await http('merge-plans/'+plan.id+'/commit',{operationId:'save',summary:'Keep the oak chair',
    choices:[{summary:'Retain the chair for reading',objectIds:['chair']}]});
  const inPorch=id=>call('get_room_context',{roomId:'porch',revisionId:id},'reader');
  assert.deepEqual((await inPorch(merged.revisionId)).relatedDecisions,[]);
  layout.design.instances[0].roomId='porch';
  const moved=await http('commits',{branch,state:layout,expectedHeadRevisionId:merged.revisionId,operationId:'move'});
  const {relatedDecisions}=await inPorch(moved.revisionId);
  assert.deepEqual(relatedDecisions.map(d=>d.id),[merged.decisionId]);
  const path='decisions?branch=main&outcome=accepted&roomId=workroom&objectId=chair';
  assert.deepEqual((await http(path,undefined,'reader')).decisions,relatedDecisions);
  assert.deepEqual((await http('decisions?roomId=porch')).decisions,[]);
  await http(path,undefined,'outside',401);
  await http('decisions?outcome=pending',undefined,'reader',400);
});
