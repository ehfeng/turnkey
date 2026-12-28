import {rejectHostedRequest} from 'turnkey/hosted-request';
import {DurableObject} from 'cloudflare:workers';
import {createProjectAppCoordinator} from 'turnkey/project-app-coordinator';
import {authorizeHomeAgent} from 'turnkey/home-directory';
import {routeProjectRequest} from 'turnkey/project-coordinator';
import {sourceHostFromBindings} from 'turnkey/source-cloudflare';

// Bind PROJECT_IDENTITY to the site's membership provider. It receives the
// original credential and the server-selected resource, action and tool over
// this private service binding. A missing or revoked membership denies access.
async function authorize(request,{env,projectId,action,tool}) {
  const mcp=new URL(request.url).pathname==='/api/projects/'+encodeURIComponent(projectId)+'/mcp';
  if (env.HOME_DIRECTORY && mcp)
    return authorizeHomeAgent(request,{env,projectId,action});
  if(projectId!==env.SOURCE_PROJECT_ID) return null;
  const headers=new Headers({'Content-Type':'application/json'});
  for(const key of ['Authorization','Cookie']) if(request.headers.has(key)) headers.set(key,request.headers.get(key));
  const result=await env.PROJECT_IDENTITY.fetch('https://private-identity/project-membership',{method:'POST',headers,
    body:JSON.stringify({projectId,action,tool})});
  if(!result.ok) {
    const challenge=result.headers.get('WWW-Authenticate');
    if(mcp && [401,403].includes(result.status) && /^Bearer(?:\s|$)/i.test(challenge)) {
      throw Object.assign(new Error('Project access required.'),{status:result.status,
        code:result.status===401?'unauthorized':'forbidden',headers:{'WWW-Authenticate':challenge}});
    }
    return null;
  }
  const grant=await result.json();
  return grant?.actor ? grant : null;
}

export const ProjectCoordinator=createProjectAppCoordinator(DurableObject,{authorize,createSourceAuthoring:sourceHostFromBindings});
export default {async fetch(request,env,ctx) {
  const blocked=rejectHostedRequest(request,{application:true});
  if (blocked) return blocked;
  const url=new URL(request.url),path=url.pathname;
  const root='/api/projects/'+encodeURIComponent(env.SOURCE_PROJECT_ID);
  // On a shared host the app owns unscoped routes and connector selection.
  if(path==='/mcp' && env.SOURCE_PROJECT_ID && !env.HOME_DIRECTORY) {
    url.pathname=root+'/mcp';
    return routeProjectRequest(new Request(url,request),env.PROJECTS,ctx);
  }
  if(path===root || path.startsWith(root+'/')) {
    // The separate identity service can still grant access to an archived home.
    if(env.HOME_DIRECTORY) {
      const directory=env.HOME_DIRECTORY.get(env.HOME_DIRECTORY.idFromName(env.HOME_OBJECT));
      if(!await directory.projectById(env.SOURCE_PROJECT_ID))
        return new Response(null,{status:404,headers:{'Cache-Control':'no-store'}});
    }
    return routeProjectRequest(request,env.PROJECTS,ctx);
  }
  return env.SITE.fetch(request);
}};
