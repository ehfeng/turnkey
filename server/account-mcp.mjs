import {mcpVersion} from './mcp-catalog.mjs';
import {editVariants, mcpTools} from './mcp-surface.mjs';
import {mapMcpDocumentation} from './project-mcp.mjs';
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
const createHomeTool = {
  name:'create_home', title:'Create home',
  description:'Create a separate, private, empty project for the signed-in account when the user requests a new home. Returns projectId, name, slug and URL. Refresh tools and read the setup topic with that projectId before initializing its model.',
  inputSchema:{type:'object', required:['name','slug','requestId'], additionalProperties:false, properties:{
    name:{type:'string',minLength:1,maxLength:128,description:'Display name of the new home.'},
    slug:{type:'string',minLength:1,maxLength:63,description:'Unique URL segment using lowercase letters, digits and single hyphens between words.'},
    requestId:{type:'string',minLength:1,maxLength:128,pattern:'^[A-Za-z0-9_-]+$',
      description:'Fresh identifier such as a UUID. Reuse it only for identical retries.'},
  }},
  annotations:{readOnlyHint:false, destructiveHint:false, idempotentHint:true, openWorldHint:false},
};
const projectId = {type:'string', minLength:1, description:'Exact projectId of the intended home returned by the account connector.'};

function homeSummary(home, request) {
  return {projectId:home.id, name:home.name, slug:home.slug, url:new URL(homePath(home), request.url).href};
}

function accountTool(tool) {
  const design = designRequestTool(tool.name);
  if (design) return {...tool,inputSchema:design.inputSchema};
  // Clients can retain tool definitions across changes to account membership.
  // Keep IDs out of discovery and require an explicit selection on every call.
  const {inputSchema} = tool;
  const title = tool.title ?? (tool.name[0].toUpperCase()+tool.name.slice(1)).replaceAll('_', ' ');
  return {...tool, title, inputSchema:{...inputSchema,
    properties:{...inputSchema.properties, projectId:tool.name==='get_model_documentation'
      ? {...projectId,description:'Project ID from list_homes or an enabled shared design link.'} : projectId},
    required:[...new Set(['projectId', ...(inputSchema.required ?? [])])],
  }};
}

// A client may validate every call against this union before the selected
// coordinator checks its own narrower schema. Preserve an open-ended batch
// when a backend doesn't enumerate its operations.
function combinedBatchInput(first, next) {
  const a = editVariants(first), b = editVariants(next);
  if (!a || !b) return (!a ? first : next).inputSchema;
  const types = new Map([...a,...b].map(op => [op.properties.type.const,op]));
  const schema = first.inputSchema;
  const {edits} = schema.properties;
  return {...schema, properties:{...schema.properties,
    edits:{...edits,items:{...edits.items,oneOf:[...types.values()]}}}};
}

// The transport passes a fresh grant down the call stack. No selected home,
// token or membership information is stored on the service between requests.
export function createAccountMcpService({authenticate:authorize, projectService, createHome, publicDesign, publicDesignEnabled=()=>true, toolGroup=id=>id}) {
  async function authenticate(request, action='read') {
    const origin = request.headers.get('Origin');
    if (origin !== null && origin !== new URL(request.url).origin)
      throw new DesignError(403,'forbidden_origin','This origin is not authorized.');
    const grant = await authorize(request, action);
    if (!grant?.actor || !Array.isArray(grant.homes))
      throw new DesignError(401,'unauthorized','Sign in to Turnkey.');
    return grant;
  }

  // The directory can be deployed separately. Older versions only support
  // website creation, which also changes the browser's selected home.
  const accountTools = grant => createHome && grant.supportsHomeCreation === true
    ? [listHomes, createHomeTool] : [listHomes];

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
    const tools = new Map(accountTools(grant).map(tool => [tool.name, tool]));
    if (publicDesign) {
      const docs=projectTools.find(tool=>tool.name==='get_model_documentation');
      tools.set(docs.name,accountTool(docs));
      for (const {mutates,...tool} of designRequestTools) tools.set(tool.name,tool);
    }
    for (const tool of catalogs.flatMap(catalog => mcpTools(catalog))) {
      // Public tools are advertised by this app, never by a representative
      // home whose feature binding can differ from a sibling's.
      if (tool.name === listHomes.name || tool.name === createHomeTool.name || designRequestTool(tool.name)) continue;
      const existing = tools.get(tool.name);
      // If two backends disagree, advertise the write-capable variant.
      const preferNew = !existing || (existing.annotations?.readOnlyHint && !tool.annotations?.readOnlyHint);
      if (existing && tool.name === 'apply_project_edits') {
        const next = accountTool(tool);
        tools.set(tool.name, {...(preferNew ? next : existing), inputSchema:combinedBatchInput(existing,next)});
      } else if (preferNew) tools.set(tool.name, accountTool(tool));
    }
    return withProjectOAuthTools({listTools:() => [...tools.values()]}).listTools();
  }

  async function execute(name, args, request, grant, id) {
    if (name === listHomes.name) {
      validateToolArguments(args, listHomes.inputSchema);
      return {homes:grant.homes.map(home => homeSummary(home, request))};
    }
    if (name === createHomeTool.name) {
      if (!accountTools(grant).includes(createHomeTool))
        throw new DesignError(404,'unsupported_tool','Home creation is unavailable on this host.');
      validateToolArguments(args, createHomeTool.inputSchema);
      if (!grant.canWrite) {
        // Let the account issuer supply its OAuth scope challenge.
        await authenticate(request, 'write');
        throw new DesignError(403,'insufficient_scope','Grant Turnkey write access to create a home.');
      }
      const result = await createHome(grant.actor.id, args);
      if (result.error) throw new DesignError(result.status, result.code ?? 'home_creation_failed', result.error,
        {suggestion:result.suggestion,documentationTopic:'tool/create_home'});
      return homeSummary(result.project, request);
    }
    if (!Object.hasOwn(args,'projectId') || typeof args.projectId !== 'string' || !args.projectId.trim())
      throw new DesignError(400,'invalid_arguments','Supply the projectId from list_homes.', {path:'/projectId'});
    const member=grant.homes.some(home => home.id === args.projectId);
    const designEnabled = publicDesign && publicDesignEnabled(args.projectId);
    const docs = name === 'get_model_documentation';
    const schemaTopic = docs && typeof args.topic==='string' && args.topic.startsWith('tool/') && args.topic.slice(5);
    const designTopic = docs && (args.topic==='design_requests' || designRequestTool(schemaTopic));
    if (!member && docs && designEnabled && (!args.topic || designTopic) && args.revisionId===undefined) {
      validateToolArguments(args,projectTools.find(tool=>tool.name===name).inputSchema);
      const current = await publicDesign('get_public_design',{projectId:args.projectId},{subject:grant.actor.id,member});
      if (current.status===200 && current.value?.publicationId) {
        return {appVersion:mcpVersion,...getProjectDocumentation({
          projectId:args.projectId,topic:args.topic || 'design_requests',tools:designRequestTools,
        })};
      }
    }
    const tool=designRequestTool(name);
    if (!designEnabled && (designTopic || tool))
      throw new DesignError(404,'unavailable','Design requests are unavailable.');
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
    if (schemaTopic === createHomeTool.name || schemaTopic === listHomes.name) {
      validateToolArguments(args,projectTools.find(tool=>tool.name===name).inputSchema);
      if (args.revisionId !== undefined)
        throw new DesignError(400,'invalid_arguments','Omit revisionId for account tool documentation.');
      const schema = getProjectDocumentation({projectId:args.projectId,topic:args.topic,tools:accountTools(grant)});
      if (!schema) throw new DesignError(404,'unknown_topic','Check tools/list for available account tools.');
      return {appVersion:mcpVersion,...schema};
    }
    // The coordinator enforces write access from grant.canWrite using its
    // current tool implementation, independent of client-visible annotations.
    const service = await projectService(args.projectId, grant, request);
    const result = await service.execute(name, args, request, id);
    if (!docs) return result;
    return mapMcpDocumentation(result, doc => {
      // Use the selected coordinator's capabilities. Apply account routing and
      // schemas only after it has authenticated the exact home and revision.
      doc.appVersion = mcpVersion;
      if (doc.topic === 'setup' || !args.topic)
        doc.accountTools = accountTools(grant).map(({name,description}) => ({name,description}));
      if (doc.inputSchema) doc.inputSchema = accountTool(doc).inputSchema;
      if (Array.isArray(doc.tools)) doc.tools = doc.tools
        .filter(t=>designEnabled || !designRequestTool(t.name))
        .map(t=>t.inputSchema ? {...t,inputSchema:accountTool(t).inputSchema} : t);
      if (!designEnabled) {
        if (Array.isArray(doc.topics)) doc.topics = doc.topics.filter(t=>t!=='design_requests');
        if (doc.capabilities) {
          delete doc.capabilities.designRequests;
          delete doc.capabilities.designRequestEvents;
        }
      }
      return doc;
    });
  }

  return {authenticate, listTools, execute, catalogScope:'account',
    instructions:(publicDesign?'For a shared design URL, take its projectId and read get_model_documentation with topic design_requests, even without membership. For your own homes, ':'')+
      'Start with list_homes. Match the requested home by name or URL and ask if the choice is ambiguous. '+
      (createHome ? 'For an explicitly requested new project use create_home when listed, then refresh tools and read setup with the returned projectId. ' : '')+
      'Pass the selected projectId to get_model_documentation and every project tool. Available tools may differ by home. Use list_branches with includeAccess to check permissions. For an empty project read the setup topic. Otherwise pass revisionId to get_model_documentation to check editPath. Check the expected heads before committing or merging.',
  };
}
