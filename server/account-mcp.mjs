import {DesignError} from '../shared/design.mjs';
import {homePath} from '../shared/project-links.mjs';
import {validateToolArguments} from './project-api.mjs';
import {withProjectOAuthTools} from './project-oauth.mjs';
import {designRequestTools, designRequestTool, designToolResult} from './design-request-tools.mjs';
import {getProjectDocumentation,projectTools} from './project-docs.mjs';

const listHomes = {
  name:'list_homes', title:'List homes',
  description:'List the homes this account can access. Use the selected home’s projectId for project tools.',
  inputSchema:{type:'object', properties:{}, additionalProperties:false},
  annotations:{readOnlyHint:true, destructiveHint:false, idempotentHint:true, openWorldHint:false},
};
const projectId = {type:'string', minLength:1, description:'Exact projectId returned by list_homes for the intended home.'};

function accountTool(tool) {
  // Clients can retain tool definitions across changes to account membership.
  // Keep IDs out of discovery and require an explicit selection on every call.
  const {inputSchema} = tool;
  const title = tool.title ?? (tool.name[0].toUpperCase()+tool.name.slice(1)).replaceAll('_', ' ');
  return {...tool, title, inputSchema:{...inputSchema,
    properties:{...inputSchema.properties, projectId},
    required:[...new Set(['projectId', ...(inputSchema.required ?? [])])],
  }};
}

// The transport passes a fresh grant down the call stack. No selected home,
// token or membership information is stored on the service between requests.
export function createAccountMcpService({authenticate:authorize, projectService, publicDesign, toolGroup=id=>id}) {
  async function authenticate(request, action='read') {
    const origin = request.headers.get('Origin');
    if (origin !== null && origin !== new URL(request.url).origin)
      throw new DesignError(403,'forbidden_origin','This origin is not authorized.');
    const grant = await authorize(request, action);
    if (!grant?.actor || !Array.isArray(grant.homes))
      throw new DesignError(401,'unauthorized','Sign in to Turnkey.');
    return grant;
  }

  async function listTools(request, grant) {
    // Hosts with identical coordinators can discover one representative per
    // group. Access checks for an actual tool call always use the selected ID.
    const representatives = new Map();
    for (const {id} of grant.homes) {
      const group = toolGroup(id);
      if (!representatives.has(group)) representatives.set(group, id);
    }
    const catalogs = await Promise.all([...representatives.values()].map(async id => {
      const service = await projectService(id, grant, request);
      return service.listTools();
    }));
    const tools = new Map([[listHomes.name, listHomes]]);
    if (publicDesign) {
      const docs=projectTools.find(tool=>tool.name==='get_model_documentation');
      tools.set(docs.name,accountTool(docs));
      for (const {mutates,...tool} of designRequestTools) tools.set(tool.name,tool);
    }
    for (const tool of catalogs.flat()) {
      if (tool.name === listHomes.name) continue;
      const existing = tools.get(tool.name);
      // If two backends disagree, advertise the write-capable variant.
      if (!existing || (existing.annotations?.readOnlyHint && !tool.annotations?.readOnlyHint))
        tools.set(tool.name, accountTool(tool));
    }
    return withProjectOAuthTools({listTools:() => [...tools.values()]}).listTools();
  }

  async function execute(name, args, request, grant, id) {
    if (name === listHomes.name) {
      validateToolArguments(args, listHomes.inputSchema);
      return {homes:grant.homes.map(home => ({
        projectId:home.id, name:home.name, slug:home.slug, url:new URL(homePath(home), request.url).href,
      }))};
    }
    if (!Object.hasOwn(args,'projectId') || typeof args.projectId !== 'string' || !args.projectId.trim())
      throw new DesignError(400,'invalid_arguments','Supply the projectId from list_homes.', {path:'/projectId'});
    const member=grant.homes.some(home => home.id === args.projectId);
    if (publicDesign && name==='get_model_documentation' && (args.topic==='design_requests' || !member)) {
      validateToolArguments(args,projectTools.find(tool=>tool.name===name).inputSchema);
      if (args.topic && args.topic!=='design_requests')
        throw new DesignError(404,'project_not_found','Use the design_requests topic for public designs.');
      return getProjectDocumentation({projectId:args.projectId,topic:'design_requests',tools:designRequestTools});
    }
    const tool=publicDesign && designRequestTool(name);
    if (tool) {
      validateToolArguments(args,tool.inputSchema);
      if (tool.mutates && !grant.canWrite)
        throw new DesignError(403,'insufficient_scope','Grant Turnkey write access to submit design changes.');
      const result=await publicDesign(name,args,{subject:grant.actor.id,member});
      if (result.status!==200) {
        const {code,message,details}=result.error;
        throw new DesignError(result.status,code,message,details);
      }
      return designToolResult(result.value,args,request.url);
    }
    if (!member)
      throw new DesignError(404,'project_not_found','Home unavailable. Check list_homes.');
    // The coordinator enforces write access from grant.canWrite using its
    // current tool implementation, independent of client-visible annotations.
    const service = await projectService(args.projectId, grant, request);
    return service.execute(name, args, request, id);
  }

  return {authenticate, listTools, execute,
    instructions:(publicDesign?'For a shared design URL, take its projectId and read get_model_documentation with topic design_requests, even without membership. For your own homes, ':'')+
      'Start with list_homes. Match the requested home by name or URL and ask if the choice is ambiguous. Pass its projectId to get_model_documentation and every project tool. Available tools may differ by home. Read exact revisions and specify the branch. Typed edits require the base revision. Check the expected heads before committing or merging.',
  };
}
