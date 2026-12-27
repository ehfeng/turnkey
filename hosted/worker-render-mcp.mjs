import {catalogMetadata,mcpVersion} from '../server/mcp-catalog.mjs';
import {withMcpWorkflows} from '../server/mcp-surface.mjs';
import {mapMcpDocumentation, mcpReply, mcpRequestProtocol} from '../server/project-mcp.mjs';
import {renderView, to64} from './worker-render.mjs';
import {withProjectOAuthTools} from '../server/project-oauth.mjs';
import {validateToolArguments, jsonResponse, readJsonRequest, projectError} from '../server/project-api.mjs';
import {DesignError} from '../shared/design.mjs';
import {parseView, viewFields} from '../shared/render-view.mjs';

const name = 'render_view';
const description = 'Get a server-rendered 3D JPEG of a saved house, level or room. Use this to inspect an exact revision without WebGL in the client.';
const tool = {
  name, title:'Render view', description,
  inputSchema:{type:'object', required:['projectId','revisionId'], additionalProperties:false,
    properties:{
      projectId:{type:'string',minLength:1},
      revisionId:{type:'string',minLength:1,maxLength:1024,description:'Immutable saved revision ID from list_branches or a checkpoint.'},
      ...viewFields,
    }},
  annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
};

export function viewTools(tools) {
  return [...tools.filter(t => t.name !== name), tool];
}

function projectTool(projectId) {
  const properties = {...tool.inputSchema.properties,projectId:{type:'string',const:projectId}};
  return {...tool,inputSchema:{...tool.inputSchema,properties}};
}

const guide = 'Use render_view with projectId and a saved revisionId. Resolve the branch head with list_branches. '+
  'Scope defaults to house. Use room/<roomId> or level/<levelId> with an ID from get_project_revision. '+
  'Set angle to 0 through 315 degrees in steps of 45, zoom to 1, 1.5 or 2, and width to 640 or 1280. '+
  'Defaults are 0 degrees, 1× and 640 × 480. The JPEG arrives as an MCP image alongside the revision and camera settings. '+
  'For a floor plan use render_room where available. For a source draft use preview_working_copy with view.includeStill set to true where available.';

// Keep coordinator-specific topics and capabilities, including on older hosts.
export function viewDocumentation(response, topic, projectId) {
  return mapMcpDocumentation(response, doc => {
    addViewDocumentation(doc,topic,projectId);
    return !topic && Array.isArray(doc.tools) && Array.isArray(doc.topics) ? withMcpWorkflows(doc) : doc;
  });
}

export function addViewDocumentation(doc, topic, projectId) {
  doc.appVersion = mcpVersion;
  if (topic === 'tool/'+name) {
    const {inputSchema} = projectId ? projectTool(projectId) : tool;
    Object.assign(doc,{topic,name,description,inputSchema,text:guide});
  } else if (topic === name) {
    doc.topic = name;
    doc.text = guide;
  } else if (topic === 'rooms') {
    doc.text += ' '+guide;
  } else if (!topic && Array.isArray(doc.tools) && Array.isArray(doc.topics)) {
    doc.tools = [...doc.tools.filter(t => t.name !== name), {name,description}];
    if (!doc.topics.includes(name)) doc.topics.push(name);
    doc.capabilities = {...doc.capabilities,renderView:true};
  }
  return doc;
}

async function capture(args, render) {
  validateToolArguments(args,tool.inputSchema);
  const {projectId,revisionId,...fields} = args;
  const view = parseView(fields);
  const response = await render(revisionId,view);
  if (!response.ok || response.headers.get('Content-Type')?.split(';')[0] !== 'image/jpeg') {
    await response.body?.cancel();
    throw new DesignError(response.status===404?404:503,'render_unavailable',
      'Unable to render this view. Check the saved revision and scope or try again later.', {documentationTopic:name});
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length < 4 || bytes[0]!==255 || bytes[1]!==216 || bytes.at(-2)!==255 || bytes.at(-1)!==217)
    throw new DesignError(503,'render_unavailable','The renderer returned an invalid JPEG.');
  return {projectId,revisionId,...view,height:view.width*3/4,mimeType:'image/jpeg',data:to64(bytes)};
}

function toolError(id, error, legacy) {
  const structuredContent = {error:projectError(error).error};
  return mcpReply(id, {structuredContent, isError:true,
    content:[{type:'text', text:JSON.stringify(structuredContent)}]}, legacy);
}

export async function renderViewImage(id, args, render, legacy = true) {
  try {
    const {data,...structuredContent} = await capture(args, render);
    return mcpReply(id, {structuredContent, isError:false,
      content:[{type:'text',text:JSON.stringify(structuredContent)}, {type:'image',mimeType:'image/jpeg',data}]}, legacy);
  } catch (error) {
    return toolError(id, error, legacy);
  }
}

// Project-only connectors use their own issuer. Ask that authority to read
// the exact revision with the caller's credential before invoking private RPCs.
export async function serveProjectRenderMcp(request, env, projectId, coordinator, forward, render = renderView) {
  if (!env.BROWSER || request.method !== 'POST' || request.headers.has('Upgrade')) return forward(request);
  let message;
  try { message = await readJsonRequest(request.clone()); }
  catch { return forward(request); }
  if (message?.jsonrpc !== '2.0' || !Object.hasOwn(message,'id')) return forward(request);
  const {id,method,params} = message;
  if (method === 'tools/list') {
    const response = await forward(request);
    if (!response.ok) return response;
    const rpc = await response.json();
    if (Array.isArray(rpc.result?.tools)) {
      const [descriptor] = withProjectOAuthTools({listTools:()=>[projectTool(projectId)]}).listTools();
      rpc.result.tools = [...rpc.result.tools.filter(t => t.name !== name), descriptor];
      rpc.result._meta = {...rpc.result._meta,...await catalogMetadata(rpc.result.tools,'project','app')};
    }
    return jsonResponse(rpc);
  }
  const args = params?.arguments;
  if (method !== 'tools/call' || !args || typeof args !== 'object' || Array.isArray(args)) return forward(request);
  if (params.name !== name && params.name !== 'get_model_documentation') return forward(request);
  // Never repair a mismatched routing header. Let the coordinator authenticate
  // and reject invalid calls using their original, unmodified envelope.
  const {legacy, invalid} = mcpRequestProtocol(request.headers, message);
  if (invalid) return forward(request);
  function call(toolName, fields) {
    const headers = new Headers(request.headers);
    headers.delete('Content-Length');
    if (!legacy) headers.set('Mcp-Name', toolName);
    return forward(new Request(request.url, {method:'POST',headers,
      body:JSON.stringify({jsonrpc:'2.0',id,method,params:{name:toolName,arguments:fields,_meta:params._meta}})}));
  }
  if (params.name === 'get_model_documentation' && (!args.topic || ['rooms',name,'tool/'+name].includes(args.topic))) {
    const response = args.topic && args.topic !== 'rooms' ? await call(params.name,{...args,topic:'images'}) : await forward(request);
    return viewDocumentation(response,args.topic,projectId);
  }
  if (params.name !== name) return forward(request);
  const response = await call('get_project_revision',{projectId:args.projectId,revisionId:args.revisionId});
  if (!response.ok) return response;
  const rpc = await response.json();
  const revision = rpc.result?.structuredContent;
  if (rpc.error || rpc.result?.isError) return jsonResponse(rpc);
  if (rpc.jsonrpc !== '2.0' || rpc.id !== id || rpc.result?.isError !== false ||
      args.projectId !== projectId || revision?.projectId !== projectId || revision.id !== args.revisionId) {
    return toolError(id, new DesignError(404,'revision_unavailable','The requested project revision is unavailable.'), legacy);
  }
  return renderViewImage(id, args, (revisionId, options) => render(env, projectId, coordinator, revisionId, options), legacy);
}
