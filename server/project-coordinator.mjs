// The Worker routes every project capability to one SQLite-backed Durable Object.
import {projectNavigation, rejectHostedRequest} from './hosted-request.mjs';
import { createProjectService, handleProjectRequest, jsonResponse, matchesEntity, privateCacheHeaders, projectError, projectErrorHeaders } from './project-api.mjs';
import {createSourceWorkingCopies,guardSourcePublication} from './source-working-copies.mjs';
import { createProjectStore } from './project-store.mjs';
import {createProjectWorkHistory} from './project-work-history.mjs';
import {createDesignRequests} from './design-requests.mjs';
import {designEventDelivery} from './design-event-delivery.mjs';
import {designRequestEventActions} from './design-request-events.mjs';
import {designOwner, projectDesignTools} from './design-request-tools.mjs';
import { createProjectAssetService, createProjectUploadRegistry, storeProjectImage } from './project-assets.mjs';
import {withProjectOAuthTools} from './project-oauth.mjs';
import {createNativePreviews, nativeRenderer, validateNativePreview} from './project-native-preview.mjs';
import {createLayoutEditor} from './project-review-layout.mjs';
import {recordsOnly} from '../shared/project.mjs';
import {homePath} from '../shared/project-links.mjs';
import { handleProjectMcpRequest } from './project-mcp.mjs';
import {observeMcpToolCall} from './mcp-usage.mjs';
import { branchSubscriptionRoute, createBranchSubscriptions } from './branch-subscriptions.mjs';
import { createRetainedProjectBlobs, retainedBlobResponse, validatePublishedProject } from './project-coordinator-assets.mjs';
export { createRetainedProjectBlobs, validatePublishedAssets, validatePublishedProject } from './project-coordinator-assets.mjs';

export {createHostedViewer} from './project-hosted-viewer.mjs';
import {createHostedViewer} from './project-hosted-viewer.mjs';

const missing = () => jsonResponse({code:'not_found',error:'Project route was not found.'},404);
function selection(request) {
  const match = /^\/api\/projects\/([^/]+)(?:\/(.*))?$/.exec(new URL(request.url).pathname);
  if (!match) return null;
  let id;
  try { id=decodeURIComponent(match[1]); } catch { return null; }
  if (!id.trim() || id.length>1024 || /[/\\\u0000-\u001f\u007f]/.test(id)) return null;
  return {id,path:match[2] ?? ''};
}

export function routeProjectRequest(request,namespace,ctx) {
  const blocked=projectNavigation(request) ? null : rejectHostedRequest(request);
  if (blocked) return Promise.resolve(blocked);
  const target = selection(request);
  if (!target) return missing();
  const forward = () => namespace.get(namespace.idFromName(target.id)).fetch(request);
  return ctx && target.path === 'mcp' ? observeMcpToolCall(request,forward,{scope:'project',ctx}) : forward();
}
function failure(error) {
  const {status,error:body} = projectError(error);
  return jsonResponse({error:body},status,projectErrorHeaders(error));
}

// Private hosts can use this same gate for writes that bypass the HTTP service.
// Keep authority local to this project and request. Never serialize a role into
// the actor stored in history, idempotency receipts or working copies.
export function createMainAccess(env,projectId,mainOwner) {
  if (!mainOwner || !env.HOME_DIRECTORY) return;
  const owners=new WeakSet();
  return {
    async authorize(actor) {
      if (!actor?.id) return actor;
      const directory=env.HOME_DIRECTORY.get(env.HOME_DIRECTORY.idFromName(env.HOME_OBJECT));
      const writer=Object.freeze({...actor});
      const member=await directory.membership(writer.id,projectId);
      if (member?.role==='owner') owners.add(writer);
      return writer;
    },
    allows:actor=>owners.has(actor),
  };
}

export function createProjectCoordinator({authorize,validateState,createProjectExtensions,createWorkflows,createSourceAuthoring,imageFileOrigins,sendEventWebhook,roomEditProjects,
  namespace=env=>env.PROJECTS,bucket=env=>env.PROJECT_ASSETS,viewerAssets=env=>env.ASSETS,workflowIntervalMs=60_000}={}) {
  if (typeof authorize !== 'function') throw new TypeError('Supply a project membership authorizer.');
  if (!Number.isSafeInteger(workflowIntervalMs) || workflowIntervalMs<1000) throw new TypeError('Invalid workflow alarm interval.');
  return class ProjectCoordinator {
    constructor(ctx,env) {
      this.ctx=ctx;
      this.env=env;
      this.arm=Promise.resolve();
    }

    // Serialize getAlarm/setAlarm pairs. An upload racing with a workflow tick
    // may need an earlier deadline than the alarm that the other task observed.
    schedule(deadline) {
      if (deadline==null) return Promise.resolve();
      const task=this.arm.then(async ()=>{
        const next=await this.ctx.storage.getAlarm();
        if (next===null || next>deadline) await this.ctx.storage.setAlarm(deadline);
      });
      this.arm=task.catch(()=>{});
      return task;
    }

    open(projectId,home,homeStorage) {
      if (!namespace(this.env).idFromName(projectId).equals(this.ctx.id)) return null;
      if (this.runtime) return this.runtime;
      const {storage} = this.ctx, {sql} = storage, env=this.env, objects=homeStorage?.assets ?? bucket(env);
      const transaction=fn=>storage.transactionSync(fn);
      const auth=async (request,context)=>{
        const grant=await authorize(request,{...context,env});
        // Establish the dispatcher before an authenticated write can commit. An
        // unauthenticated request must never start a recurring project alarm.
        if (grant && (workflows?.subscriptionsEnabled || workflows?.runnerEnabled)) await this.schedule(Date.now()+workflowIntervalMs);
        if (!home && grant?.actor!=null && context.tool==='initialize_project' && !store.listBranches().length) {
          initialViewer.buildId=await viewer.ensureCurrent();
        }
        if (mainAccess && grant?.actor && context.action==='write')
          return {...grant,actor:await mainAccess.authorize(grant.actor)};
        return grant;
      };
      function uploadKey(key) {
        const prefix='uploads/'+encodeURIComponent(projectId)+'/';
        if (typeof key!=='string' || !key.startsWith(prefix) || !/^[0-9a-f-]{36}$/.test(key.slice(prefix.length))) {
          throw new Error('Invalid project upload generation.');
        }
        return key;
      }
      const retained=createRetainedProjectBlobs({sql,projectId,bucket:objects});
      const viewer=createHostedViewer({projectId,sql,transaction,retained,staticAssets:viewerAssets(env)});
      const initialViewer={schemaVersion:1,renderer:home?nativeRenderer:'turnkey'};
      const uploads=createProjectUploadRegistry({sql,transaction,projectId,scheduleSweep:deadline=>this.schedule(deadline),objects:{
        put:(key,bytes,asset)=>objects.put(uploadKey(key),bytes,{sha256:asset.sha256,httpMetadata:{contentType:asset.mimeType}}),
        async get(key,asset,{headOnly=false}={}) {
          const path=uploadKey(key);
          const value=headOnly && objects.head ? await objects.head(path) : await objects.get(path);
          return value && {body:value.body,mimeType:asset.mimeType,byteLength:value.size};
        },
        delete:key=>objects.delete(uploadKey(key)),
      }});
      const resolveAsset=id=>uploads.resolveAsset(id) ?? retained.resolveAsset(id);
      const mainOwner=designOwner(env,projectId);
      const mainAccess=createMainAccess(env,projectId,mainOwner);
      const store=createProjectStore({sql,transaction,projectId,mainOwner,canWriteMain:mainAccess?.allows,
        projectExtensions:createProjectExtensions?.({env,projectId}),
        validateState(state,parent,context) {
          guardSourcePublication(sourceAuthoring,state,parent,context);
          if (home && (state.viewer?.renderer===nativeRenderer || parent?.viewer?.renderer===nativeRenderer)) {
            if (state.viewer?.renderer!==nativeRenderer || parent && parent.viewer?.renderer!==nativeRenderer) {
              throw Object.assign(Error('Keep the project renderer.'),{status:400,code:'invalid_renderer'});
            }
            if (!recordsOnly(state,parent)) validateNativePreview(state,retained);
          }
          const build=state.viewer?.buildId, old=parent?.viewer?.buildId;
          if ((build && build!==old && !viewer.has(build)) || (old && !build && context.kind!=='project.reverted')) {
            throw Object.assign(new Error('The viewer build must be retained by this project.'),{status:400,code:'unverified_viewer'});
          }
          return validatePublishedProject(state,parent,context,{store,resolveAsset,info:retained.info,
            validateState:validateState && ((s,p,c)=>validateState(s,p,{...c,projectId,env}))});
        },
        onBranchAdvance(event) {
          const task=previews?.build(event.revisionId);
          if (task) ctx.waitUntil?.(task);
          return hub.notify(event);
        }});
      const ctx=this.ctx;
      const previews=home && createNativePreviews({store,sql,retained,bucket:homeStorage?.outputs ?? env.SOURCE_OUTPUTS});
      const sourceConfig=createSourceAuthoring?.({env,projectId,sql,transaction,store,retained});
      const sourceAuthoring=sourceConfig && createSourceWorkingCopies({store,projectId,sql,transaction,...sourceConfig,
        waitUntil:ctx.waitUntil?.bind(ctx)});
      const workflows=createWorkflows?.({env,store,sql,transaction,projectId});
      const roomLink=({revisionId,roomId})=>'/design.html?'+new URLSearchParams({projectId,revision:revisionId,room:roomId});
      const boardTools={resolveAsset,roomLink,initialViewer,imageFileOrigins};
      if (typeof objects?.put==='function') boardTools.uploadProjectImage=bytes=>storeProjectImage(bytes,uploads);
      if (home) {
        boardTools.viewerLink=async ({revisionId})=>{
          if (!env.HOME_DIRECTORY) return homePath(home,revisionId);
          // A provisioned home can change its slug after the runtime opens.
          // Never send a saved revision to a reassigned URL.
          try {
            const directory=env.HOME_DIRECTORY.get(env.HOME_DIRECTORY.idFromName(env.HOME_OBJECT));
            const current=await directory.projectById(projectId);
            if (current?.id===projectId) return homePath(current,revisionId);
          } catch { /* The immutable ID still addresses the saved revision. */ }
          return homePath({id:projectId},revisionId);
        };
        if (boardTools.uploadProjectImage) boardTools.uploadFloorPlan=bytes=>storeProjectImage(bytes,uploads,{pngOnly:true});
      }
      const designRequests=mainOwner && createDesignRequests({sql,transaction,store,sourceAuthoring,onActivity:()=>events?.notify()});
      const events=designRequests && env.HOME_DIRECTORY && designEventDelivery({projectId,env,sql,log:designRequests.eventLog,
        schedule:deadline=>this.schedule(deadline),send:sendEventWebhook ?? (request=>fetch(request))});
      const workHistory=createProjectWorkHistory({store,env,schedule:deadline=>this.schedule(deadline)});
      const service=createProjectService({store,authorize:auth,workflows,workHistory,sourceAuthoring,boardTools,roomEditProjects,logEdits:true,
        layoutEditor:createLayoutEditor({store,sourceAuthoring,retained,native:Boolean(home?.mallorn),transaction}),
        geometryAssets:{retained,sourceRepository:sourceConfig?.repository,readBuildFile(outputId,path,sha256) {
          const key = path === 'manifest.json' ? 'manifests/'+outputId : 'files/'+sha256;
          return env.SOURCE_OUTPUTS?.get('turnkey-source/'+encodeURIComponent(projectId)+'/'+key);
        }},
        tools:designRequests ? projectDesignTools(designRequests,mainOwner) : [],
        capabilities:designRequests ? {designRequests:true,protectedBranches:['main'],
          ...(events && {designRequestEvents:Object.keys(designRequestEventActions)})} : {}});
      if (events) service.events=events.endpoint;
      const hub=createBranchSubscriptions(async (request,branch,cursor,limit,includePatch=false)=>{
        await service.authenticate(request,'read','get_branch_changes');
        return store.branchChanges({branch,cursor,limit,includePatch});
      });
      const assets=createProjectAssetService({projectId,authorize:(req,{action,tool})=>service.authenticate(req,action,tool),backend:{
        put:uploads.put,
        async get(key) {
          const uploaded=await uploads.get(key);
          if (uploaded) return uploaded;
          const hash=key.slice('images/'.length);
          return retained.resolveAsset('image:'+hash) ? retained.get(hash) : null;
        },
      }});
      // Alarms can start a fresh isolate with no request URL. Persist only its
      // project selection, never the user credential presented to a socket.
      sql.exec('CREATE TABLE IF NOT EXISTS project_coordinator_identity (singleton INTEGER PRIMARY KEY CHECK(singleton=1), project TEXT NOT NULL)');
      sql.exec('INSERT OR IGNORE INTO project_coordinator_identity VALUES(1,?)',projectId);
      this.runtime={store,mainAccess,service,previews,assets,retained,uploads,hub,workflows,viewer,sourceAuthoring,designRequests,events,workHistory,sourcePreview:sourceConfig?.previewRoute};
      return this.runtime;
    }

    async fetch(request) {
      try {
        const target=selection(request);
        if (!target) return missing();
        const runtime=this.open(target.id);
        if (!runtime) return missing();
        const {service,assets,retained,uploads,hub}=runtime;
        if (target.path.endsWith('/subscribe')) {
          await service.authenticate(request,'read','get_branch_changes');
          const selector=branchSubscriptionRoute(request,target.id);
          if (!selector) return missing();
          if (request.method!=='GET' || request.headers.get('Upgrade')?.toLowerCase()!=='websocket') {
            return jsonResponse({code:'upgrade_required',error:'Use a WebSocket upgrade.'},426);
          }
          const attach=await hub.prepare(request,selector.branch,selector.cursor);
          const [client,server]=Object.values(new WebSocketPair());
          server.accept();
          attach(server);
          return new Response(null,{status:101,webSocket:client});
        }
        if (target.path.startsWith('source-previews/')) {
          if(!runtime.sourcePreview) return missing();
          const identity=await service.authenticate(request,'read','source_preview');
          return runtime.sourcePreview(request,runtime.sourceAuthoring,identity);
        }
        if (target.path.startsWith('viewers/')) {
          await service.authenticate(request,'read','get_project_viewer');
          if (request.method!=='GET' && request.method!=='HEAD') return jsonResponse({code:'method_not_allowed'},405);
          return await runtime.viewer.serve(request,target.path.slice('viewers/'.length));
        }
        if (target.path==='mcp') return await handleProjectMcpRequest(request,runtime.previews?withProjectOAuthTools(service):service);
        if (target.path==='assets' || target.path.startsWith('assets/')) return await assets(request) ?? missing();
        if (target.path.startsWith('blobs/')) {
          await service.authenticate(request,'read','get_project_blob');
          if (request.method!=='GET' && request.method!=='HEAD') return jsonResponse({code:'method_not_allowed'},405);
          const hash=target.path.slice(6);
          if (!/^[a-f0-9]{64}$/.test(hash)) return missing();
          const etag='"'+hash+'"', headers=privateCacheHeaders(etag);
          const unchanged=matchesEntity(request,etag), headOnly=request.method==='HEAD' || unchanged;
          const blob=await retained.get(hash,{headOnly}) ?? await uploads.get('images/'+hash,{headOnly});
          if (!blob) return missing();
          return unchanged ? new Response(null,{status:304,headers}) : retainedBlobResponse(blob,headOnly,headers);
        }
        return await handleProjectRequest(request,service);
      } catch (error) {return failure(error);}
    }

    async alarm() {
      const {sql}=this.ctx.storage;
      const row=Array.from(sql.exec('SELECT project FROM project_coordinator_identity WHERE singleton=1'))[0];
      if (!row) return;
      const {uploads,workflows,events,workHistory}=this.open(row.project);
      try {
        await events?.webhooks.dispatch();
        await uploads.sweep();
        if (workflows?.subscriptionsEnabled || workflows?.runnerEnabled) {
          await workflows.dispatch();
          await workflows.runPending();
        }
      } finally {
        if (events) await this.schedule(events.webhooks.nextDeadline());
        const expiry=uploads.nextExpiry();
        if (expiry!==null) await this.schedule(Math.max(Date.now()+1000,expiry));
        if (workflows?.subscriptionsEnabled || workflows?.runnerEnabled) await this.schedule(Date.now()+workflowIntervalMs);
        await workHistory?.dispatch();
      }
    }
  };
}
