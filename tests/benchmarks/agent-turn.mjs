// node tests/benchmarks/agent-turn.mjs
// Uncompressed account MCP JSON-RPC bodies. No network, model, or hosted storage.
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createAccountMcpService} from '../../server/account-mcp.mjs';
import {nodeDesignStorage} from '../../server/design-plugin.mjs';
import {createProjectService} from '../../server/project-api.mjs';
import {handleProjectMcpRequest} from '../../server/project-mcp.mjs';
import {createProjectStore} from '../../server/project-store.mjs';
import {createSourceWorkingCopies,guardSourcePublication} from '../../server/source-working-copies.mjs';
import {applyModelOperations} from '../../shared/project-model.mjs';
import {queryGeometry} from '../../shared/spatial-queries.mjs';
import {setupArguments} from '../fixtures/native-home.mjs';

const projectId='hazel',roomId='breezeway',branch='main',actor={id:'owner'};
const {state}=setupArguments('unused',{roomId,levelId:'stone'});
state.model.placementValidationVersion=1;
state.catalog={assets:[{id:'bench',widthMm:600,depthMm:400,heightMm:500,
  placementEnvelope:{support:'floor',minMm:[-300,-200,0],maxMm:[300,200,500]}}]};
const bench=(id,xMm)=>({id,roomId,assetRevision:'bench',xMm,yMm:1200,zMm:0,yawDeg:0});
state.design.instances=[bench('oak',1000),bench('elm',3000)];
const move=xMm=>[{type:'move_furniture',id:'oak',pose:{xMm}}];
const bytes={};
let builds=0;

function fixture(source=false) {
  const db=new DatabaseSync(':memory:'),storage=nodeDesignStorage(db);
  let sourceAuthoring;
  const store=createProjectStore({projectId,...storage,...(source && {
    validateState:(s,parent,ctx)=>parent && guardSourcePublication(sourceAuthoring,s,parent,ctx),
  })});
  const repository={id:'seed',initialCommit:'a'.repeat(40)};
  const {revisionId}=store.initializeProject({actor,operationId:'initial',branch,state:{...state,boards:{},viewer:{},
    ...(source && {source:{repositoryId:repository.id,commit:repository.initialCommit}})}});
  if (source) sourceAuthoring=createSourceWorkingCopies({store,...storage,repository,
    build(){builds++;assert.fail('Draft editing must not invoke the compiler.');}});
  const service=createProjectService({store,sourceAuthoring,authorize:()=>({actor})});
  const request=(name,args)=>new Request('https://fixture.example/mcp',{method:'POST',
    headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:{projectId,...args}}})});
  const account=createAccountMcpService({
    authenticate:()=>({actor,canWrite:true,homes:[{id:projectId,role:'owner'}]}),
    projectService:()=>({execute:(name,args)=>handleProjectMcpRequest(request(name,args),service)}),
  });
  async function call(name,args,label) {
    const raw=await (await handleProjectMcpRequest(request(name,args),account)).text();
    const {result,error}=JSON.parse(raw);
    assert.equal(result?.isError,false,JSON.stringify(error??result?.structuredContent?.error));
    if (label) bytes[label]=Buffer.byteLength(raw);
    return result.structuredContent;
  }
  return {db,store,revisionId,call,head:()=>store.listBranches()[0].headRevisionId};
}

const native=fixture(),source=fixture(true);
try {
  const {call,revisionId,head}=native;
  for (const topic of [undefined,'edits']) {
    const doc=await call('get_model_documentation',{revisionId,topic},topic??'index');
    assert.equal(doc.editPath,'typed');
  }
  const base={branch,baseRevisionId:revisionId},queries=[{type:'clearance',instanceIds:['oak','elm']}];
  const candidates=[1200,1300,1400].map(x=>({id:'move'+(x-1000),edits:move(x)}));
  for (const preview of [false,true]) {
    const report=await call('evaluate_layouts',{...base,roomId,queries,candidates,preview},preview?'withImages':'withoutImages');
    assert.deepEqual(report.candidates.map(c=>c.results[0].distanceMm),[1200,1100,1000]);
    assert.ok(report.candidates.every(c=>Boolean(c.preview?.data)===preview));
  }
  const edits=move(1200);
  const check=await call('evaluate_project_edits',{...base,edits,queries},'evaluate');
  assert.equal(check.status,'pass');
  const {previousDistanceMm,distanceMm}=check.results[0];
  assert.deepEqual([previousDistanceMm,distanceMm],[1400,1200]);
  assert.equal(head(),revisionId);
  const save={...base,edits,expectedHeadRevisionId:revisionId,operationId:'east'};
  const receipt=await call('apply_project_edits',save,'save');
  assert.deepEqual(await call('apply_project_edits',save),receipt);
  assert.equal(head(),receipt.revisionId);
  assert.notEqual(head(),revisionId);
  assert.equal(native.store.getRevision(head()).state.design.instances.find(row=>row.id==='oak').xMm,1200);

  const fromRevisionId=source.revisionId;
  assert.equal((await source.call('get_model_documentation',{revisionId:fromRevisionId,topic:'edits'})).editPath,'working_copy');
  const {workingCopyId}=await source.call('open_working_copy',{branch,fromRevisionId,operationId:'open'});
  let input=source.store.getRevision(fromRevisionId).state,expectedDraftVersion=0;
  const drafts=[];
  for (const [xMm,expectedGap] of [[1200,1200],[1600,800],[2800,0]]) {
    const diagnostics=[],edits=move(xMm);
    input=applyModelOperations(input,edits,diagnostics);
    const issues=diagnostics.map(({kind,penetrationMm})=>({kind,penetrationMm}));
    assert.deepEqual(issues,xMm===2800?[{kind:'solid_overlap',penetrationMm:400}]:[]);
    // The proposed feedback would use the private inputs, before compiling generated geometry.
    const gap=queryGeometry(input,queries[0]);
    assert.equal(gap.status,'measured');
    assert.equal(gap.distanceMm,expectedGap);
    const args={workingCopyId,expectedDraftVersion,operationId:'move-'+xMm,edits};
    const draft=await source.call('edit_working_model',args,'draft'+xMm);
    assert.deepEqual(await source.call('edit_working_model',args),draft);
    expectedDraftVersion++;
    assert.equal(draft.draftVersion,expectedDraftVersion);
    const saved=await source.call('read_working_input',{workingCopyId,draftVersion:draft.draftVersion,component:'design'});
    assert.deepEqual(saved.value,input.design);
    assert.equal(source.head(),fromRevisionId);
    drafts.push({xMm,modeledGapMm:gap.distanceMm,typedIssues:issues,receiptDiagnostics:draft.diagnostics??null});
  }
  assert.equal((await source.call('get_working_copy',{workingCopyId})).draftVersion,expectedDraftVersion);
  assert.equal(builds,0);
  console.log(JSON.stringify({bytes,previousDistanceMm,distanceMm,drafts,builds},null,2));
} finally {
  native.db.close();
  source.db.close();
}
