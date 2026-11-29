import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createProjectStore} from '../server/project-store.mjs';
import {createProjectService,createProjectWorkflows,handleProjectRequest} from '../server/project-api.mjs';
import {handleProjectMcpRequest} from '../server/project-mcp.mjs';

const projectId='fixture', origin='https://fixture.example', path='/api/projects/fixture/';
const roomId='study',wallId='south';
const model={schemaVersion:1,levels:[{id:'one',name:'One',elevationMm:0}],rooms:[{id:roomId,name:'Study',levelId:'one',polygonMm:[[0,0],[4000,0],[4000,3000],[0,3000]]}],
  walls:[{id:wallId,roomIds:[roomId],startMm:[0,0],endMm:[4000,0],heightMm:2500,thicknessMm:100}],openings:[]};
const edit={type:'add_window',id:'west',wallId,widthMm:700,heightMm:800,offsetMm:1000,sillMm:900};

function fixture(t) {
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const sql={exec:(q,...args)=>db.prepare(q).all(...args)};
  const transaction=fn=>{db.exec('BEGIN');try {const result=fn();db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}};
  const store=createProjectStore({projectId,sql,transaction});
  const state={model,records:{},repository:{commit:'a'.repeat(40)},design:{schemaVersion:1,geometryRevision:'a'.repeat(40),instances:[]},boards:{},viewer:{}};
  store.importHistory({actor:'editor',operationId:'import',revisions:[{id:'original',createdAt:'2026-01-01',parentRevisionIds:[],actor:null,completeness:'complete',state}],branches:[{name:'main',headRevisionId:'original'}]});
  const submissions=[], signed=[];
  let service,workflows,clock=10_000,dropAck=true,interruptProvider=false;
  const subscriptions=[{id:'runner',secret:'01234567890123456789012345678901',url:origin+path+'callbacks/runner',
    types:['room.model_update_requested','model.proposal_created'],roomId}];
  const api = async (suffix,body,token='editor',headers={}) => handleProjectRequest(new Request(origin+path+suffix,{method:body?'POST':'GET',headers:{
    Authorization:'Bearer '+token,'Content-Type':'application/json',...headers},...(body?{body:JSON.stringify(body)}:{})}),service);
  function restart() {
    workflows=createProjectWorkflows({store,sql,transaction,subscriptions,now:()=>clock,
      send:async request=>{
        signed.push({url:request.url,headers:new Headers(request.headers),body:await request.clone().text()});
        const received=await handleProjectRequest(request,service);
        if (dropAck) {dropAck=false;throw Error('Lost delivery acknowledgement');}
        return received;
      },
      provider:{
        async submit({job,revision,idempotencyKey}) {
          submissions.push({id:job.id,revisionId:revision.id,idempotencyKey});
          if (interruptProvider) {interruptProvider=false;throw Error('Lost provider response');}
          return {providerRequestId:'provider-'+job.id};
        },
        verifyCompletion:async({headers})=>headers.get('Fixture-Provider-Signature')==='accepted',
      }});
    service=createProjectService({store,workflows,authorize:async(request,{action})=>{
      const token=request.headers.get('Authorization');
      if(token==='Bearer editor') return {actor:'editor'};
      if(token==='Bearer reader' && action==='read') return {actor:'reader'};
      return null;
    }});
  }
  restart();
  const submit = (operationId='job')=>api('jobs/model-updates',{branch:'main',expectedHeadRevisionId:'original',operationId,roomId,instruction:'Add a study window'});
  const complete = body=>api('callbacks/provider',body,'none',{'Fixture-Provider-Signature':'accepted'});
  return {api,submit,complete,store,sql,submissions,signed,restart,get workflows(){return workflows;},get service(){return service;},
    tick:()=>{clock+=6000;},expire:()=>{clock+=400000;},interrupt:()=>{interruptProvider=true;}};
}

test('signed request, retry, restart and provider completion create a single pinned proposal and stop the trigger loop',async t=>{
  const f=fixture(t);
  const receipt=await (await f.submit()).json(), {jobId,eventId}=receipt;
  assert.ok(jobId);assert.deepEqual(await (await f.submit()).json(),receipt);
  assert.equal((await f.api('jobs/model-updates',{branch:'main',operationId:'denied',expectedHeadRevisionId:'original',roomId,instruction:'Test'},'reader')).status,401);
  assert.deepEqual(await f.workflows.dispatch(),{failed:1,delivered:0});
  assert.equal((await (await f.api('jobs/'+jobId,undefined,'reader')).json()).status,'queued');
  const tampered={...f.signed[0],body:f.signed[0].body+' '};
  const invalid=await handleProjectRequest(new Request(tampered.url,{method:'POST',body:tampered.body,headers:tampered.headers}),f.service);
  assert.equal(invalid.status,401);
  f.restart();
  assert.deepEqual(await f.workflows.dispatch(),{delivered:0,failed:0});
  f.tick();assert.deepEqual(await f.workflows.dispatch(),{delivered:1,failed:0});
  const reports=await (await f.api('events/'+eventId+'/deliveries',undefined,'reader')).json();
  assert.equal(reports.deliveries[0].attempts,2);
  assert.equal(reports.deliveries[0].state,'delivered');
  f.interrupt();assert.deepEqual(await f.workflows.runPending(),{submitted:0,retrying:1});
  f.restart();assert.deepEqual(await f.workflows.runPending(),{submitted:0});
  f.tick();assert.deepEqual(await f.workflows.runPending(),{submitted:1});
  assert.deepEqual(f.submissions[0],f.submissions[1]);
  const done={jobId,providerRequestId:'provider-'+jobId,completionId:'callback-1',edits:[edit]};
  assert.equal((await f.api('callbacks/provider',done,'none')).status,401);
  const success=await f.complete(done);
  assert.equal(success.status,202,JSON.stringify(await success.clone().json()));
  assert.equal((await success.json()).status,'completed');
  assert.equal((await f.complete(done)).status,202);
  assert.equal((await f.complete({...done,edits:[{...edit,widthMm:800}]})).status,409);
  const job=await (await f.api('jobs/'+jobId)).json();
  const revision=f.store.getRevision(job.proposal.revisionId);
  assert.deepEqual(revision.parentRevisionIds,['original']);
  assert.equal(revision.state.model.openings[0].id,'west');
  assert.equal(job.preview.revisionId,revision.id);
  assert.equal(job.preview.mimeType,'image/png');
  assert.equal(f.store.listBranches().find(b=>b.name==='main').headRevisionId,'original');
  const events=f.store.events().events;
  assert.equal(events.filter(e=>e.type==='room.model_update_requested').length,1);
  assert.equal(events.filter(e=>e.type==='model.proposal_created').length,1);
  assert.deepEqual(await f.workflows.dispatch(),{delivered:1,failed:0});
  assert.deepEqual(await f.workflows.runPending(),{submitted:0});
  f.expire();
  assert.equal((await handleProjectRequest(new Request(f.signed[0].url,{method:'POST',body:f.signed[0].body,headers:f.signed[0].headers}),f.service)).status,401);
});

test('intervening work and invalid results preserve the accepted head and publish no proposal',async t=>{
  const f=fixture(t);
  const rejected=await (await f.submit('bad')).json();
  const stale=await (await f.submit('stale')).json();
  await f.workflows.dispatch();f.tick();await f.workflows.dispatch();await f.workflows.runPending();
  const malformed=await f.complete({jobId:rejected.jobId,providerRequestId:'provider-'+rejected.jobId,completionId:'bad',edits:[{...edit,offsetMm:4100}]});
  assert.equal((await malformed.json()).status,'rejected');
  const receipt=f.store.commit({branch:'main',expectedHeadRevisionId:'original',operationId:'intervening',actor:'editor',state:f.store.getRevision('original').state});
  const response=await f.complete({jobId:stale.jobId,providerRequestId:'provider-'+stale.jobId,completionId:'stale',edits:[edit]});
  assert.equal((await response.json()).status,'stale');
  assert.deepEqual(f.store.listBranches(),[{name:'main',headRevisionId:receipt.revisionId}]);
  assert.equal(f.store.events().events.filter(e=>e.type==='model.proposal_created').length,0);
  const query={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'get_project_job',arguments:{projectId,jobId:stale.jobId}}};
  const mcp=await handleProjectMcpRequest(new Request(origin+'/mcp',{method:'POST',headers:{Authorization:'Bearer reader',Accept:'application/json, text/event-stream','Content-Type':'application/json'},body:JSON.stringify(query)}),f.service);
  assert.equal((await mcp.json()).result.structuredContent.status,'stale');
});

test('unconfigured providers and foreign workflow stores do not expose runner tools',t=>{
  const {store}=fixture(t);
  const service=createProjectService({store,authorize:()=>({actor:'editor'})});
  assert.equal(service.listTools().some(t=>t.name==='request_room_model_update'),false);
  assert.throws(()=>createProjectService({store,workflows:{projectId:'other'}}),/different project/);
});

test('restart finishes a recorded completion after the proposal commits but its acknowledgement is lost',async t=>{
  const f=fixture(t),receipt=await (await f.submit()).json();
  await f.workflows.dispatch();f.tick();await f.workflows.dispatch();await f.workflows.runPending();
  const real=f.store.createProposal;
  f.store.createProposal=input=>{real(input);throw Error('Interrupted after durable proposal');};
  const callback={jobId:receipt.jobId,providerRequestId:'provider-'+receipt.jobId,completionId:'accepted-edit',edits:[edit]};
  assert.equal((await f.complete(callback)).status,500);
  assert.equal(f.workflows.getJob(receipt.jobId).status,'preparing');
  f.store.createProposal=real;
  f.store.commit({actor:'editor',branch:'main',operationId:'other',expectedHeadRevisionId:'original',state:f.store.getRevision('original').state});
  f.restart();await f.workflows.runPending();
  const job=f.workflows.getJob(receipt.jobId);
  assert.equal(job.status,'completed');
  assert.equal(job.preview.revisionId,job.proposal.revisionId);
  assert.equal(f.store.events().events.filter(e=>e.type==='model.proposal_created').length,1);
  assert.equal((await f.complete(callback)).status,202);
});

test('a temporarily unavailable provider request leaves later independent jobs runnable',async t=>{
  const f=fixture(t);
  const first=await (await f.submit('first')).json(),second=await (await f.submit('second')).json();
  await f.workflows.dispatch();f.tick();await f.workflows.dispatch();
  f.interrupt();
  assert.deepEqual(await f.workflows.runPending(),{submitted:1,retrying:1});
  assert.equal(f.workflows.getJob(first.jobId).status,'queued');
  assert.equal(f.workflows.getJob(second.jobId).status,'running');
  assert.doesNotMatch(JSON.stringify(f.workflows.getJob(first.jobId)),/Lost provider/);
  f.restart();f.tick();
  assert.deepEqual(await f.workflows.runPending(),{submitted:1});
  assert.equal(f.workflows.getJob(first.jobId).status,'running');
  assert.equal(f.submissions[0].idempotencyKey,f.submissions[2].idempotencyKey);
});

test('a project does not enqueue a room which is outside its runner subscription',async t=>{
  const f=fixture(t),state=f.store.getRevision('original').state;
  state.model.rooms.push({...state.model.rooms[0],id:'outbuilding'});
  const head=f.store.commit({actor:'editor',branch:'main',expectedHeadRevisionId:'original',operationId:'extend',state});
  const response=await f.api('jobs/model-updates',{branch:'main',expectedHeadRevisionId:head.revisionId,operationId:'excluded',roomId:'outbuilding',instruction:'Revise roof.'});
  assert.equal(response.status,409);assert.equal((await response.json()).error.code,'runner_scope');
  assert.equal(f.store.events().events.some(e=>e.type==='room.model_update_requested'),false);
});
