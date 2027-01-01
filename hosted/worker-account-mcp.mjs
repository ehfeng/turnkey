import {observeMcpToolCall} from '../server/mcp-usage.mjs';
import {createAccountMcpService} from '../server/account-mcp.mjs';
import {designEventEndpoint} from '../server/design-event-mcp.mjs';
import {handleProjectMcpRequest} from '../server/project-mcp.mjs';
import {renderView} from './worker-render.mjs';
import {viewTools, addViewDocumentation, renderViewImage} from './worker-render-mcp.mjs';
import {projectStorage} from './worker-homes.mjs';
import {canCopyMallorn, createAccountHome} from './worker-mallorn.mjs';
import {connectorPath} from '../shared/project-links.mjs';
import {isReviewerCopyId,isReviewerHomeId,isReviewerSubject} from '../shared/reviewer.mjs';
import {DesignError} from '../shared/design.mjs';
import {roomEditsEnabled} from '../server/room-edit-tools.mjs';

// The directory verifies the bearer token. Only the resulting subject and
// scope cross the private binding to a coordinator, never a cookie or token.
export function serveAccountMcp(request, env, directory, render = renderView, ctx, homeToolGroup) {
  const service = hostedAccountService(request, env, directory, render, homeToolGroup);
  return observeMcpToolCall(request, () => handleProjectMcpRequest(request, service),
    {scope:'account',ctx,isReviewer:()=>service.isReviewer()});
}

export function hostedAccountService(request, env, directory, render = renderView, homeToolGroup) {
  let reviewer = false;
  const roomEditProjects=env.ROOM_EDIT_PROJECTS;
  const options = {
    roomEditProjects,
    async authenticate(req, action) {
      const grant = await directory.authorizeAccount(req.headers.get('Authorization'), action, {projectRoles:true});
      if (!grant.actor) throw Object.assign(new Error(grant.message), grant);
      if (grant.reviewer || isReviewerSubject(grant.actor.id) || grant.homes?.some(home=>isReviewerHomeId(home.id))) {
        if (grant.reviewer !== true || !isReviewerSubject(grant.actor.id) || grant.canWrite !== isReviewerCopyId(grant.homes?.[0]?.id) ||
            grant.canManageHomes !== false || grant.homes?.length !== 1 || !isReviewerHomeId(grant.homes[0].id) ||
            grant.homes[0].id === env.PROJECT_ID || grant.homes[0].id === env.SOURCE_PROJECT_ID)
          throw new DesignError(403,'forbidden','Invalid reviewer permissions.');
      }
      reviewer = grant.reviewer === true;
      return grant;
    },
    createHome:env.ALLOW_CREATION === true
      ? (subject, input) => createAccountHome(env, directory, subject, input, request.headers.get('Authorization'), {fromMcp:true})
      : undefined,
    mallorn:canCopyMallorn(env),
    manageHome:(subject, action, input) => directory.changeHome(subject, action, input),
    listProjectMembers:(subject, projectId, req) => directory.projectMembers(subject, projectId,
      {authorization:req.headers.get('Authorization')}),
    changeProjectMember:(subject, action, input, req) => directory.changeProjectMember(subject, action, input,
      {authorization:req.headers.get('Authorization')}),
    sharing:(subject, action, input, req) => directory.sharing(subject, action, input,
      {authorization:req.headers.get('Authorization')}),
    // Keep the original source catalog separate. Hosts with different sets
    // of native operations can group homes using trusted deployment code.
    toolGroup:id => id === env.PROJECT_ID ? 'original' : 'homes:'+(homeToolGroup?.(id) ?? ''),
    publicDesignEnabled:id=>env.DESIGN_REQUEST_PROJECTS?.includes(id),
    publicDesign:env.DESIGN_REQUEST_PROJECTS?.length ? async (name,args,identity)=>{
      if (!env.DESIGN_REQUEST_PROJECTS.includes(args.projectId) || !await directory.projectById(args.projectId))
        return {status:404,error:{code:'unavailable',message:'Fork proposals are unavailable.'}};
      const {coordinator}=projectStorage(env,args.projectId);
      return coordinator.productionDesignRequest(name,args,identity);
    } : undefined,
    projectService(projectId, {actor, canWrite, reviewer, homes}) {
      const copy = reviewer === true && isReviewerCopyId(projectId);
      const readOnly = homes.find(home=>home.id===projectId)?.role === 'reviewer';
      const original = projectId === env.PROJECT_ID;
      const {coordinator} = projectStorage(env,projectId);
      const path = original && env.ORIGINAL_CONNECTOR === 'legacy' ? '/api/mcp' : connectorPath(projectId);

      async function rpc(method, params, id) {
        const headers = new Headers({'Content-Type':'application/json', Accept:'application/json, text/event-stream'});
        // The app terminates modern routing and forwards an independent
        // tools-only RPC that also works with older coordinators.
        for (const key of reviewer ? ['Origin'] : ['Origin','X-Turnkey-Editor']) {
          if (request.headers.has(key)) headers.set(key, request.headers.get(key));
        }
        headers.set('MCP-Protocol-Version','2025-06-18');
        const forwarded = new Request(env.IDENTITY_ORIGIN+path, {method:'POST', headers,
          body:JSON.stringify({jsonrpc:'2.0', id, method, params})});
        if (copy) return coordinator.reviewerCopyMcp(forwarded, {projectId,actorId:actor.id});
        const response = await coordinator.productionMcp(forwarded, {actorId:actor.id, canWrite:canWrite && !readOnly});
        if (response.status !== 403 || canWrite || reviewer || readOnly) return response;
        const denied = new Response(response.body, response);
        denied.headers.set('WWW-Authenticate', 'Bearer resource_metadata="'+env.IDENTITY_ORIGIN+
          '/.well-known/oauth-protected-resource/mcp", error="insufficient_scope", scope="turnkey:read turnkey:write"');
        return denied;
      }

      const withViews = !copy && env.BROWSER;
      return {
        extendDocumentation:withViews ? addViewDocumentation : undefined,
        async listTools() {
          const response = await rpc('tools/list', {}, 1);
          const tools = response.ok && (await response.json()).result?.tools;
          if (!Array.isArray(tools)) throw Error('The project catalog is unavailable.');
          return withViews ? viewTools(tools) : tools;
        },
        async execute(name, args, _request, id) {
          if (withViews && name === 'render_view') {
            return renderViewImage(id, args, (revisionId, options) => render(env, projectId, coordinator, revisionId, options));
          }
          if (withViews && name === 'get_model_documentation' && ['render_view','tool/render_view'].includes(args.topic))
            args = {...args,topic:'images'};
          return rpc('tools/call', {name, arguments:args}, id);
        },
      };
    },
  };
  const service = createAccountMcpService(options);
  // Public designs and events can reach projects outside the membership list.
  // A reviewer has only the isolated project, even on hosts with those features.
  service.forGrant = grant => {
    const scoped = grant.reviewer === true
      ? createAccountMcpService({authenticate:options.authenticate, projectService:options.projectService,roomEditProjects})
      : service;
    if (roomEditProjects===undefined || grant.homes.some(({id})=>roomEditsEnabled(roomEditProjects,id))) return scoped;
    return {...scoped,roomEditApp:false};
  };
  if (env.DESIGN_REQUEST_PROJECTS?.length) {
    service.events=designEventEndpoint({
      origins:env.MCP_EVENT_WEBHOOK_ORIGINS,
      bind:(authorization,projectId)=>env.DESIGN_REQUEST_PROJECTS.includes(projectId)
        ? directory.bindEventGrant(authorization,projectId,true) : null,
      invoke:input=>projectStorage(env,input.params.arguments.projectId).coordinator.productionDesignEvent(input),
    });
  }
  service.isReviewer = () => reviewer;
  return service;
}
