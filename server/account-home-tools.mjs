import {DesignError} from '../shared/design.mjs';
import {homePath} from '../shared/project-links.mjs';
import {validateToolArguments} from './project-api.mjs';

export const projectId = {type:'string', minLength:1, description:'Exact projectId of the intended home returned by the account connector.'};
const name = {type:'string',minLength:1,maxLength:128,description:'Display name of the home.'};
const slug = {type:'string',minLength:1,maxLength:63,description:'Unique URL segment using lowercase letters, digits and single hyphens between words.'};
const schema = (properties, required = Object.keys(properties)) => ({type:'object', properties, required, additionalProperties:false});
const write = {readOnlyHint:false, destructiveHint:false, idempotentHint:true, openWorldHint:false};
const listHomes = {
  name:'list_homes', title:'List homes',
  description:'List the homes this account can access. Use the selected home’s projectId for project tools.',
  inputSchema:{type:'object', properties:{}, additionalProperties:false},
  annotations:{...write, readOnlyHint:true},
};
const listAll = {...listHomes,
  description:listHomes.description+' Set includeArchived to see roles, status and homes you can restore or finish deleting.',
  inputSchema:schema({includeArchived:{type:'boolean'}},[]),
};
const createHomeTool = {
  name:'create_home', title:'Create home',
  description:'Create a separate, private, empty project for the signed-in account when the user requests a new home. Returns projectId, name, slug and URL. Refresh tools and read the setup topic with that projectId before initializing its model.',
  inputSchema:schema({name,slug,requestId:{type:'string',minLength:1,maxLength:128,pattern:'^[A-Za-z0-9_-]+$',
    description:'Fresh identifier such as a UUID. Reuse it only for identical retries.'}}),
  annotations:write,
};
const ownerTools = [
  {name:'update_home', title:'Update home',
    description:'Owner only. Change the display name, URL slug or both on a home. Changing the slug retires its previous URL. The projectId and design stay the same.',
    inputSchema:{...schema({projectId,name,slug},['projectId']),anyOf:[{required:['name']},{required:['slug']}]},
    annotations:{...write,destructiveHint:true}},
  {name:'archive_home', title:'Archive home',
    description:'Owner only. Hide a home and suspend project access for everyone until an owner restores it. Keeps the design and its history.',
    inputSchema:schema({projectId}), annotations:{...write,destructiveHint:true}},
  {name:'restore_home', title:'Restore home',
    description:'Owner only. Restore an archived home, including its previous member and public access. Find its ID with list_homes using includeArchived.',
    inputSchema:schema({projectId}), annotations:{...write,destructiveHint:true}},
  {name:'prepare_delete_home', title:'Prepare permanent home deletion',
    description:'Owner only. Check a Turnkey-managed home and issue a 10-minute confirmation for permanent deletion. Show the user the home, URL, consequences and exact confirmationText. Wait for their explicit reply. Keep confirmationToken private. This step deletes nothing.',
    inputSchema:schema({projectId}), annotations:{...write,idempotentHint:false}},
  {name:'delete_home', title:'Permanently delete home',
    description:'Owner only. Irreversibly erase a Turnkey-managed home, its revisions and files for everyone. Call only after the user explicitly replies with the phrase from prepare_delete_home. Never supply the phrase on their behalf.',
    inputSchema:schema({projectId,
      confirmationToken:{type:'string',minLength:1,maxLength:256,description:'Unexpired token for this owner and project from prepare_delete_home.'},
      confirmationText:{type:'string',minLength:1,maxLength:128,description:'Exact phrase provided by the user after seeing the deletion warning.'},
    }), annotations:{...write,destructiveHint:true}},
];
const reserved = new Set([listHomes,createHomeTool,...ownerTools].map(tool=>tool.name));
export const isHomeTool = tool => reserved.has(tool);

function homeSummary(home, request) {
  return {projectId:home.id, name:home.name, slug:home.slug, url:new URL(homePath(home), request.url).href};
}

// Directory deployments can lag behind the account app. The same capability
// checks apply during discovery and execution, including calls from cached clients.
export function accountHomeTools({createHome,manageHome,authenticate}) {
  function available(grant) {
    const management = manageHome && grant.supportsHomeManagement === true;
    const tools = [management ? listAll : listHomes];
    if (createHome && grant.supportsHomeCreation === true) tools.push(createHomeTool);
    if (management) tools.push(...ownerTools);
    return tools;
  }

  async function execute(toolName, args, request, grant) {
    const tool = available(grant).find(t=>t.name === toolName);
    if (!tool) throw new DesignError(404,'unsupported_tool','This home operation is unavailable on this host.');
    validateToolArguments(args, tool.inputSchema);
    if (toolName === 'list_homes' && !args.includeArchived)
      return {homes:grant.homes.map(home => homeSummary(home, request))};
    if (toolName === 'update_home' && args.name === undefined && args.slug === undefined)
      throw new DesignError(400,'invalid_arguments','Supply a new name, slug or both.');
    if (toolName !== 'list_homes' && grant.canWrite !== true) {
      // Let the account issuer supply its OAuth scope challenge.
      await authenticate(request, 'write');
      throw new DesignError(403,'insufficient_scope','Grant Turnkey write access to manage homes.');
    }
    const result = toolName === 'create_home'
      ? await createHome(grant.actor.id, args)
      : await manageHome(grant.actor.id, toolName, args);
    if (result.error) throw new DesignError(result.status, result.code ?? 'home_operation_failed', result.error,
      {suggestion:result.suggestion,documentationTopic:'tool/'+toolName});
    if (toolName === 'list_homes') return {homes:result.homes.map(home => ({
      ...homeSummary(home,request), status:home.status, role:home.role, managed:home.managed,
    }))};
    if (toolName === 'prepare_delete_home') {
      const {projectId,slug} = result;
      return {...result, url:new URL(homePath({id:projectId,slug}),request.url).href,
        warning:'Permanent deletion removes this home, its revision history and files for everyone. It cannot be undone. Ask the owner to reply with the exact confirmation text before calling delete_home.'};
    }
    if (toolName === 'delete_home') return result;
    return homeSummary(result.project, request);
  }
  return {available,execute};
}
