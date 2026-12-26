import { canonical, copy, projectError, required } from '../shared/project.mjs';
import { withoutProjectExtensions } from '../shared/project-extensions.mjs';
import { projectWebhooks } from './project-webhooks.mjs';

// The host provides a project-scoped database, delivery transport, and (optionally)
// a provider with idempotent submit() and independently authenticated completions.
export function createProjectWorkflows({store,sql,transaction,subscriptions=[],send,provider,preparePreview,now=Date.now,makeId=()=>crypto.randomUUID()}) {
  const {projectId} = store;
  const runnerSubscriptions=subscriptions.filter(subscription=>subscription.types?.includes('room.model_update_requested'));
  if (provider && (typeof provider.submit !== 'function' || typeof provider.verifyCompletion !== 'function' || !runnerSubscriptions.length)) {
    throw new TypeError('A room-model runner requires idempotent submission, verified callbacks and an explicit request-event subscription.');
  }
  const webhooks = projectWebhooks({store,sql,subscriptions,send,now});
  const first = (q,...args) => Array.from(sql.exec(q,...args))[0];
  sql.exec('CREATE TABLE IF NOT EXISTS project_jobs(project TEXT NOT NULL,id TEXT NOT NULL,document TEXT NOT NULL,PRIMARY KEY(project,id))');
  sql.exec('CREATE TABLE IF NOT EXISTS project_runner_receipts(project TEXT NOT NULL,kind TEXT NOT NULL,id TEXT NOT NULL,job TEXT NOT NULL,request TEXT NOT NULL,PRIMARY KEY(project,kind,id))');
  const put = job => sql.exec('UPDATE project_jobs SET document=? WHERE project=? AND id=?',canonical(job),projectId,job.id);
  const iso = () => new Date(now()).toISOString();
  function getJob(id) {
    const row = first('SELECT document FROM project_jobs WHERE project=? AND id=?',projectId,required(id,'job ID'));
    if (!row) throw projectError(404,'job_not_found','The project job was not found.');
    return JSON.parse(row.document);
  }
  function requestUpdate(input) {
    if (!provider) throw projectError(503,'runner_unavailable','The project has no room model runner.');
    const {operationId,actor,branch,expectedHeadRevisionId,roomId,instruction} = input;
    required(operationId,'operation ID'); required(branch,'branch'); required(roomId,'room ID');
    if (!actor || input.projectId !== undefined && input.projectId !== projectId) throw projectError(403,'project_forbidden','A trusted project actor is required.');
    if (typeof instruction !== 'string' || !instruction.trim() || instruction.length>8192) throw projectError(400,'invalid_instruction','Describe the room update in 1–8192 characters.');
    const request = canonical({kind:'request_room_model_update',input});
    return transaction(() => {
      const receipt = first('SELECT request,result FROM project_operations WHERE project=? AND id=?',projectId,operationId);
      if (receipt) {
        if (receipt.request !== request) throw projectError(409,'operation_reused','Operation ID already identifies different arguments or actor.');
        return JSON.parse(receipt.result);
      }
      if (store.listBranches().find(b=>b.name===branch)?.headRevisionId !== expectedHeadRevisionId) throw projectError(409,'branch_conflict','Read the latest branch revision before requesting a model update.');
      const revision = store.getRevision(expectedHeadRevisionId);
      if (!revision.state.model?.rooms?.some(room=>room.id===roomId)) throw projectError(404,'room_not_found','No editable room model exists at that revision.');
      if (!runnerSubscriptions.some(sub=>(!sub.branch || sub.branch===branch) && (!sub.roomId || sub.roomId===roomId))) {
        throw projectError(409,'runner_scope','No configured runner subscription accepts requests for this branch and room.');
      }
      const id=makeId(),eventId=makeId(),createdAt=iso();
      const job={id,projectId,schemaVersion:1,kind:'room.model_update',status:'requested',actor,operationId,branch,
        baseRevisionId:revision.id,roomId,instruction,eventId,createdAt,updatedAt:createdAt};
      const event={id:eventId,projectId,schemaVersion:1,type:'room.model_update_requested',origin:'editor',createdAt,
        actor,operationId,jobId:id,branch,roomIds:[roomId],affectedObjectIds:[roomId],revisionId:revision.id,previousRevisionId:revision.id};
      const result={schemaVersion:1,projectId,jobId:id,eventId,revisionId:revision.id};
      sql.exec('INSERT INTO project_jobs VALUES(?,?,?)',projectId,id,canonical(job));
      sql.exec('INSERT INTO project_events(project,id,document) VALUES(?,?,?)',projectId,eventId,canonical(event));
      sql.exec('INSERT INTO project_operations VALUES(?,?,?,?)',projectId,operationId,request,canonical(result));
      return result;
    });
  }
  function savedReceipt(kind,id,job,request) {
    const prior=first('SELECT job,request FROM project_runner_receipts WHERE project=? AND kind=? AND id=?',projectId,kind,id);
    if (prior && (prior.job!==job || prior.request!==request)) throw projectError(409,'completion_reused','Delivery or completion ID already identifies different data.');
    return Boolean(prior);
  }
  async function receiveWebhook(request) {
    const event = await webhooks.verify(request,await readCallbackBody(request));
    // An explicit editor request is the only trigger. Receiving our own proposal
    // or publication event has no effect, even under an overly broad subscription.
    if (!provider || event.type!=='room.model_update_requested' || event.origin!=='editor') return {accepted:false};
    return transaction(()=>{
      const job=getJob(event.jobId);
      if (event.id!==job.eventId || event.revisionId!==job.baseRevisionId || event.branch!==job.branch || event.operationId!==job.operationId) throw projectError(409,'event_mismatch','Event does not match the recorded model request.');
      const key=canonical({jobId:job.id,eventId:event.id});
      if (!savedReceipt('event',event.id,job.id,key)) {
        sql.exec('INSERT INTO project_runner_receipts VALUES(?,?,?,?,?)',projectId,'event',event.id,job.id,key);
        if (job.status === 'requested') put({...job,status:'queued',updatedAt:iso()});
      }
      return {accepted:true,jobId:job.id};
    });
  }

  function runnerRevision(id) {
    const revision=store.getRevision(id);
    return {...revision,state:withoutProjectExtensions(revision.state),components:withoutProjectExtensions(revision.components)};
  }
  async function advanceJob(id) {
    const job=getJob(id);
    if (job.status === 'preparing') {
      await complete(JSON.parse(job.completionRequest));
      return 0;
    }
    if (job.status !== 'queued') return 0;
    const revision=runnerRevision(job.baseRevisionId);
    if (store.listBranches().find(b=>b.name===job.branch)?.headRevisionId !== revision.id) {
      transaction(()=>{if (getJob(id).status==='queued') put({...job,status:'stale',updatedAt:iso()});});
      return 0;
    }
    // A process may exit between submit and put. The provider must return the
    // same request ID for this same project/job key on every retry.
    const result=await provider.submit({job:copy(job),revision,idempotencyKey:JSON.stringify([projectId,id])});
    const providerRequestId=required(result?.providerRequestId,'provider request ID');
    return transaction(()=>{
      const latest=getJob(id);
      if (latest.providerRequestId && latest.providerRequestId!==providerRequestId) throw projectError(409,'provider_request_changed','Provider returned a different request ID for the same job.');
      if (latest.status!=='queued') return 0;
      const {retryAt,...running}=latest;
      put({...running,status:'running',providerRequestId,updatedAt:iso()});
      return 1;
    });
  }

  async function runPending({limit=20}={}) {
    if (!provider) return {submitted:0};
    if (!Number.isInteger(limit) || limit<1 || limit>100) throw projectError(400,'invalid_limit','Run 1–100 queued jobs at a time.');
    const rows = Array.from(sql.exec(`SELECT id FROM project_jobs WHERE project=?
      AND json_extract(document,'$.status') IN ('queued','preparing') AND COALESCE(json_extract(document,'$.retryAt'),0)<=?
      ORDER BY COALESCE(json_extract(document,'$.retryAt'),0),rowid LIMIT ?`,projectId,now(),limit));
    let submitted=0,retrying=0;
    for (const {id} of rows) {
      try {submitted+=await advanceJob(id);}
      catch {
        // Provider or storage errors may contain credentials. Persist only the
        // retry schedule, and let other independent jobs in this page proceed.
        transaction(()=>{
          const job=getJob(id);
          if (job.status!=='queued' && job.status!=='preparing') return;
          const attempts=(job.retryAttempts??0)+1;
          const delay=5000*2**Math.min(attempts-1,6);
          put({...job,retryAttempts:attempts,retryAt:now()+delay,updatedAt:iso()});
          retrying++;
        });
      }
    }
    return retrying ? {submitted,retrying} : {submitted};
  }

  async function complete(input) {
    const {jobId,completionId,providerRequestId,edits} = input;
    required(completionId,'completion ID');
    const job=getJob(jobId);
    if (!job.providerRequestId || job.providerRequestId!==providerRequestId) throw projectError(409,'provider_request_mismatch','Completion must identify the recorded provider request.');
    if (!Array.isArray(edits) || !edits.length || edits.length>100) throw projectError(400,'invalid_edit','A model proposal needs 1–100 typed edits.');
    const request=canonical({jobId,completionId,providerRequestId,edits});
    const replay = savedReceipt('completion',completionId,jobId,request);
    if (job.status==='completed' || job.status==='stale' || job.status==='rejected') {
      if (replay) return jobStatus(jobId);
      throw projectError(409,'job_finished','This job already has a terminal result.');
    }
    // Save immutable completion identity before publishing. A different callback
    // cannot substitute its edits while the first is preparing its preview.
    transaction(()=>{
      const latest=getJob(jobId);
      if (latest.completionRequest && latest.completionRequest!==request) throw projectError(409,'completion_reused','The provider already submitted a different completion for this job.');
      if (!savedReceipt('completion',completionId,jobId,request)) sql.exec('INSERT INTO project_runner_receipts VALUES(?,?,?,?,?)',projectId,'completion',completionId,jobId,request);
      if (!latest.completionRequest) put({...latest,status:'preparing',completionRequest:request,updatedAt:iso()});
    });
    let preview, published, failure;
    try {
      const revision=runnerRevision(job.baseRevisionId);
      if (preparePreview) {
        preview=await preparePreview({job,revision,edits});
      } else {
        const {applyModelOperations} = await import('../shared/project-model.mjs');
        const {renderRoomPlan} = await import('./room-preview.mjs');
        preview=renderRoomPlan({revision:{...revision,state:applyModelOperations(revision.state,edits)},roomId:job.roomId});
      }
      if (typeof preview?.data !== 'string' || !preview.data || !['image/png','image/jpeg','image/webp'].includes(preview.mimeType)) {
        throw projectError(400,'preview_unavailable','A successful immutable image preview is required.');
      }
      published=store.createProposal({operationId:'model-proposal:'+job.id,actor:job.actor,jobId,roomId:job.roomId,originEventId:job.eventId,
        branch:job.branch,expectedHeadRevisionId:job.baseRevisionId,proposalBranch:'proposal/'+job.id,edits});
    } catch (error) {
      if (!Number.isInteger(error.status) || error.status>=500) throw error;
      failure = {code:error.code,message:error.message,details:error.details??{}};
    }
    return transaction(()=>{
      const {completionRequest,retryAt,...completed}=getJob(jobId);
      if (completed.status !== 'preparing') return completed;
      completed.status=published?'completed':failure.code==='branch_conflict'?'stale':'rejected';
      if (failure) completed.failure = failure;
      completed.completionId=completionId;
      completed.updatedAt=iso();
      if (published) {
        completed.proposal=published;
        completed.preview={...preview,revisionId:published.revisionId,roomId:job.roomId};
      }
      put(completed);
      return completed;
    });
  }
  async function receiveCompletion(request) {
    if (!provider?.verifyCompletion) throw projectError(403,'completion_forbidden','Provider callbacks are disabled.');
    const body=await readCallbackBody(request);
    if (!await provider.verifyCompletion({headers:request.headers,body})) throw projectError(401,'invalid_completion','Invalid provider completion signature.');
    let input;
    try {input=JSON.parse(body);} catch {throw projectError(400,'invalid_json','A JSON completion is required.');}
    const job=await complete(input);
    return {jobId:job.id,status:job.status};
  }
  function jobStatus(id) {
    const {completionRequest,...visible}=getJob(id);
    return visible;
  }
  return {projectId,runnerEnabled:Boolean(provider),subscriptionsEnabled:subscriptions.length>0,requestUpdate,getJob:jobStatus,
    deliveries:webhooks.deliveries,dispatch:webhooks.dispatch,receiveWebhook,receiveCompletion,runPending,complete};
}

async function readCallbackBody(request) {
  if (request.method!=='POST') throw projectError(405,'method_not_allowed','Use POST.');
  const reader=request.body?.getReader();
  if (!reader) throw projectError(400,'invalid_json','Missing callback body.');
  const limit=2*1024*1024, chunks=[];
  let total=0;
  try {
    while (true) {
      const {done,value}=await reader.read();
      if (done) break;
      total+=value.byteLength;
      if (total>limit) {await reader.cancel();throw projectError(413,'request_too_large','Callback exceeds the size limit.');}
      chunks.push(value);
    }
  } finally {reader.releaseLock();}
  return new Blob(chunks).text();
}
