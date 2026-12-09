import {DurableObject} from 'cloudflare:workers';
import {createProjectAppCoordinator} from 'turnkey/project-app-coordinator';
import {authorizeHomeAgent} from 'turnkey/home-directory';
import {routeProjectRequest} from 'turnkey/project-coordinator';
import {sourceHostFromBindings} from 'turnkey/source-cloudflare';

// Bind PROJECT_IDENTITY to the site's membership provider. It receives the
// original credential and the server-selected resource, action and tool over
// this private service binding. A missing or revoked membership denies access.
async function authorize(request,{env,projectId,action,tool}) {
  if (env.HOME_DIRECTORY && new URL(request.url).pathname==='/api/projects/'+encodeURIComponent(projectId)+'/mcp')
    return authorizeHomeAgent(request,{env,projectId,action});
  if(projectId!==env.SOURCE_PROJECT_ID) return null;
  const headers=new Headers({'Content-Type':'application/json'});
  for(const key of ['Authorization','Cookie']) if(request.headers.has(key)) headers.set(key,request.headers.get(key));
  const result=await env.PROJECT_IDENTITY.fetch('https://private-identity/project-membership',{method:'POST',headers,
    body:JSON.stringify({projectId,action,tool})});
  if(!result.ok) return null;
  const grant=await result.json();
  return grant?.actor ? grant : null;
}

export const ProjectCoordinator=createProjectAppCoordinator(DurableObject,{authorize,createSourceAuthoring:sourceHostFromBindings});
export default {fetch(request,env) {
  const path=new URL(request.url).pathname;
  const root='/api/projects/'+encodeURIComponent(env.SOURCE_PROJECT_ID);
  if(path===root || path.startsWith(root+'/')) return routeProjectRequest(request,env.PROJECTS);
  return env.SITE.fetch(request);
}};
