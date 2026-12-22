// One private Worker can host both the account directory and the native home
// coordinators. The app alone exposes their public HTTP routes.
import {DurableObject} from 'cloudflare:workers';
import {authorizeHomeAgent, createHomeDirectory} from 'turnkey/home-directory';
import {createProjectAppCoordinator} from 'turnkey/project-app-coordinator';

export const HomeDirectory = createHomeDirectory(DurableObject);
export const ProjectCoordinator = createProjectAppCoordinator(DurableObject, {
  authorize(request, context) {
    const resource = '/api/projects/'+encodeURIComponent(context.projectId)+'/mcp';
    if (new URL(request.url).pathname !== resource) return null;
    return authorizeHomeAgent(request, context);
  },
});
export default {fetch:() => new Response(null, {status:404})};
