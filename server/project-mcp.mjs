import {finishRangeText} from '../shared/finish-range-data.mjs';
import {isCompleteRoomContext} from '../lib/room-agent-context.mjs';
import {sameJson} from '../shared/project.mjs';
import {meetsRoomMinimum} from './room-edits.mjs';
import {catalogMetadata, mcpVersion} from './mcp-catalog.mjs';
import {impactContents, impactResource, impactText, isSiteUpdate, withImpactTemplate} from './renovation-mcp.mjs';
import {comparisonContents,comparisonPreview,comparisonResource,comparisonUri,withComparisonTemplate} from './comparison-mcp.mjs';
import {roomEditContents,roomEditResource,withRoomEditTemplate} from './room-edit-card-mcp.mjs';
import {checkMcpCall, mcpDocumentation, mcpTools} from './mcp-surface.mjs';
import { jsonResponse, projectError, projectErrorHeaders, readJsonRequest } from './project-api.mjs';

const modernVersion = '2026-07-28';
const initializeVersions = ['2025-06-18', '2025-03-26'];
export const supportedMcpVersions = [modernVersion, ...initializeVersions];
const serverInfo = { name: 'turnkey-projects', version: mcpVersion };
// Discovery and catalogs depend on the caller's current grants.
const privateCatalog = { ttlMs: 0, cacheScope: 'private' };
const defaultInstructions = 'If the target branch or access is unknown, use list_branches with includeAccess. Read get_model_documentation with its revisionId to check editPath. For native geometry and clearance rules see topic spatial. When listed, use evaluate_project_edits before apply_project_edits. For source revisions use open_working_copy and review the pinned preview before publishing. For an empty project read the setup topic. Review relatedDecisions in the selected room or get_room_context before proposing changes. Check them again in prepare_merge. Read topics proposals and decisions to record individual choices. Record the decision when accepting or declining and include a rationale when known.';
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasNamedArguments = params => typeof params.name === 'string' && (params.arguments === undefined || isObject(params.arguments));
const rpcError = (id, code, message, data) => ({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } });
const accepts = (header, type) => header?.split(',').some(part => {
  const [media, ...params] = part.trim().toLowerCase().split(';').map(value => value.trim());
  return (media === type || media === '*/*') && !params.some(p => /^q=0(?:\.0*)?$/.test(p));
});

function nameMatches(header, name) {
  if (!header || typeof name !== 'string') return false;
  if (!header.startsWith('=?base64?') || !header.endsWith('?=')) return header === name;
  try {
    const bytes = Uint8Array.from(atob(header.slice(9, -2)), c => c.charCodeAt(0));
    return new TextDecoder('utf-8', {fatal:true}).decode(bytes) === name;
  } catch { return false; }
}

const namedMethods = new Set(['tools/call', 'events/poll', 'events/stream', 'events/subscribe', 'events/unsubscribe']);
export function mcpRequestProtocol(headers, message) {
  const version = headers.get('MCP-Protocol-Version') ?? '2025-03-26';
  const legacy = version !== modernVersion;
  const {id = null, method, params = {}} = message;
  if (Object.hasOwn(message, 'id') && typeof id !== 'string' && !(legacy ? Number.isFinite(id) : Number.isInteger(id))) {
    return {invalid:jsonResponse(rpcError(null, -32600, 'Request ID must be a string or integer.'), 400)};
  }
  if (!isObject(params)) {
    return {invalid:jsonResponse(rpcError(id, -32602, 'Parameters must be an object.'), legacy ? 200 : 400)};
  }
  const invalid = method === 'initialize' && legacy ? undefined : validateProtocol(headers, id, method, params, version);
  return {legacy, invalid, id, method, params};
}

// https://modelcontextprotocol.org/specification/2026-07-28/basic/transports/streamable-http#server-validation
function validateProtocol(headers, id, method, params, version) {
  const invalid = (code, message, data) => jsonResponse(rpcError(id, code, message, data), 400);
  const mismatch = header => invalid(-32020, 'Missing or mismatched ' + header + ' header.');
  const meta = params._meta;
  const declared = meta?.['io.modelcontextprotocol/protocolVersion'];
  if (declared !== undefined && declared !== version) return mismatch('MCP-Protocol-Version');
  if (!supportedMcpVersions.includes(version)) {
    return invalid(-32022, 'Unsupported MCP protocol version.', { supported: supportedMcpVersions, requested: version });
  }
  if (version !== modernVersion) return;
  if (headers.get('Mcp-Method') !== method) return mismatch('Mcp-Method');
  if (method === 'resources/read' && !nameMatches(headers.get('Mcp-Name'), params.uri)) return mismatch('Mcp-Name');
  if (namedMethods.has(method) && !nameMatches(headers.get('Mcp-Name'), params.name)) return mismatch('Mcp-Name');
  if (id !== null && (!declared || !isObject(meta?.['io.modelcontextprotocol/clientCapabilities']))) {
    return invalid(-32602, 'Include protocolVersion and clientCapabilities in the request _meta.');
  }
}

const hasResources=service=>service.renovationApp || service.comparisonApp || service.roomEditApp;

// Only change the MCP envelope. Keep the full record for any refusal, stale
// replay, incomplete report, or decision the user may still need to review.
function roomReceipt(params,result) {
  const save=params.name==='apply_room_edit', args=params.arguments;
  if ((!save && params.name!=='evaluate_room_edit') || args?.receiptOnly!==true) return;
  const context=result?.context;
  if (!isCompleteRoomContext(context,save) || result.contextUnavailable || result.status!=='pass' || result.saved!==save ||
      result.displayMode!==(save?'saved':'preview') || result.baseRevisionId!==args.baseRevisionId ||
      result.schemaVersion!==1 || result.units!=='mm' || result.scope!=='native_static_geometry' || result.truncated!==false ||
      ['issues','warnings','constraints'].some(k=>result[k]?.length!==0 || result.counts?.[k]!==0) ||
      !Array.isArray(args.actions) || !Array.isArray(result.edits) || !result.edits.length ||
      !Array.isArray(result.clearances) || result.clearances.length!==(args.clearances?.length??0) ||
      result.clearances.some((gap,i)=>{
        const rule=args.clearances[i];
        return gap?.status!=='measured' || !Number.isFinite(gap.distanceMm) || gap.distanceMm<0 ||
          gap.minimumMm!==rule.minimumMm || gap.met!==(rule.minimumMm===undefined?undefined:true) ||
          (rule.minimumMm!==undefined && !meetsRoomMinimum(gap.distanceMm,rule.minimumMm)) ||
          !sameJson(gap.instanceIds,rule.instanceIds);
      })) return;
  const revisionId=save?result.revisionId:result.baseRevisionId;
  if (context.revisionId!==revisionId || (save && (revisionId===args.baseRevisionId || revisionId!==result.headRevisionId)) ||
      context.constraints.length || context.relatedDecisions.length || context.recordedDecisions?.length ||
      ['projectId','branch','roomId'].some(k=>context[k]!==args[k] || result[k]!==args[k])) return;
  // Multiple actions on one piece resolve to a single final pose.
  const ids=[...new Set(args.actions.map(action=>action.id))];
  if (!sameJson(result.affectedObjectIds,ids) || result.edits.length!==ids.length) return;
  let differsFromPersisted=false;
  for (const [i,edit] of result.edits.entries()) {
    const piece=context.furniture.find(item=>item.id===ids[i]);
    if (!piece || edit?.type!=='move_furniture' || edit.id!==piece.id ||
        !isObject(edit.pose) || !Object.keys(edit.pose).length) return;
    for (const [key,value] of Object.entries(edit.pose)) {
      if (!['xMm','yMm','yawDeg'].includes(key) || !Number.isFinite(value)) return;
      if (piece[key]!==value) differsFromPersisted=true;
    }
  }
  // A saved pose must match the persisted room. A preview must differ.
  if (save ? differsFromPersisted : !differsFromPersisted) return;
  const {context:packet,...receipt}=result;
  return {structuredContent:receipt,content:[{type:'text',text:JSON.stringify(receipt)}],
    _meta:{'turnkey.place/roomContext':packet},isError:false};
}

function discovery(service, legacy) {
  const capabilities = { tools: {} };
  if (hasResources(service)) capabilities.resources = {};
  // ChatGPT uses the draft capability, including on 2026-07-28 connections.
  // https://developers.openai.com/plugins/build/mcp-events#advertise-event-support
  if (service.events?.webhook) capabilities.events = {};
  if (!legacy && service.events) capabilities.extensions = { 'io.modelcontextprotocol/events': {} };
  let instructions = service.instructions ?? defaultInstructions;
  if (service.roomEditApp) instructions += ' For one room use preloaded context or get_room_edit_context when available for that project. For typed furniture use evaluate_room_edit for what-ifs or apply_room_edit for explicit checked saves. See room_edits.';
  if (service.renovationApp) instructions += ' For site reports, use get_renovation when available to match the task and version. Clarify ambiguous facts. Preview hypotheticals with preview_site_update and save confirmed completions or updated supplier ETAs with record_site_update. Count only reported active labor days. Explain the finish change and any booking to confirm. Use show_finish_ranges for a visual review of the current plan without making edits.';
  if (service.permitHistory) instructions += ' Record dated, confirmed permit milestones with record_permit_event separately from schedule updates.';
  if (service.permitEstimates) instructions += ' Use estimate_duration for time to first agency response only.';
  return { capabilities, instructions };
}

function modernResult(result) {
  return { resultType:'complete', ...result, _meta:{...result?._meta, 'io.modelcontextprotocol/serverInfo':serverInfo} };
}

const replyOutcomes = new WeakMap();
export const mcpReplyOutcome = response => replyOutcomes.get(response);

export function mcpRpcOutcome(rpc) {
  if (rpc?.jsonrpc !== '2.0') return;
  if (rpc.error && typeof rpc.error === 'object') return 'rpc_error';
  if (rpc.result?.isError === true) return 'tool_error';
  if (rpc.result?.isError === false || Array.isArray(rpc.result?.content)) return 'success';
}

function rpcReply(rpc) {
  const response = jsonResponse(rpc);
  const outcome = mcpRpcOutcome(rpc);
  if (outcome) replyOutcomes.set(response,outcome);
  return response;
}

// Account tools can relay legacy JSON-RPC from a project. Keep its envelope,
// OAuth challenges and streaming responses intact across the protocol boundary.
export async function mcpReply(id, result, legacy) {
  if (!(result instanceof Response)) return rpcReply({ jsonrpc:'2.0', id, result:legacy ? result : modernResult(result) });
  if (legacy || !result.ok || !result.headers.get('Content-Type')?.startsWith('application/json')) return result;
  const rpc = await result.json();
  if (rpc.result) rpc.result = modernResult(rpc.result);
  return rpcReply(rpc);
}

// Refresh text and structured results together when a host changes discovery.
// Leave coordinator errors and HTTP challenges untouched.
export async function mapMcpDocumentation(response, transform) {
  if (!(response instanceof Response)) return transform(response);
  if (!response.ok) return response;
  const rpc = await response.json();
  const result = rpc.result;
  if (result?.structuredContent && !result.isError) {
    result.structuredContent = transform(result.structuredContent);
    result.content = [{type:'text',text:JSON.stringify(result.structuredContent)}];
  }
  return rpcReply(rpc);
}

// Each stream belongs to one authenticated POST. There is no session or GET stream.
export async function handleProjectMcpRequest(request, service) {
  let id = null;
  try {
    const grant = await service.authenticate(request, 'read', 'mcp');
    // Choose the same capabilities for initialization, discovery and execution.
    if (service.forGrant) service = service.forGrant(grant);
    if (request.method !== 'POST') return jsonResponse(rpcError(null, -32000, 'This MCP endpoint accepts POST only.'), 405, { Allow: 'POST' });
    const accept = request.headers.get('Accept');
    if (!accepts(accept, 'application/json') || !accepts(accept, 'text/event-stream')) return jsonResponse(rpcError(null, -32000, 'Accept must include application/json and text/event-stream.'), 406);
    const message = await readJsonRequest(request);
    if (!isObject(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return jsonResponse(rpcError(null, -32600, 'Expected one JSON-RPC 2.0 request or notification.'), 400);
    const protocol = mcpRequestProtocol(request.headers, message);
    if (protocol.invalid) return protocol.invalid;
    const {method, params, legacy} = protocol;
    id = protocol.id;
    if (id === null) {
      // Notifications never perform project writes or invoke tools.
      return new Response(null, { status: 202, headers: { 'Cache-Control': 'no-store' } });
    }
    const respond = result => mcpReply(id, result, legacy);
    const unknown = () => jsonResponse(rpcError(id, -32601, 'Method not found.'), legacy ? 200 : 404);
    switch (method) {
      case 'initialize': {
        if (!legacy) return unknown();
        if (typeof params.protocolVersion !== 'string' || !isObject(params.capabilities) || typeof params.clientInfo?.name !== 'string' || typeof params.clientInfo?.version !== 'string') return jsonResponse(rpcError(id, -32602, 'initialize requires protocolVersion, capabilities and clientInfo.'));
        return respond({
          protocolVersion: initializeVersions.includes(params.protocolVersion) ? params.protocolVersion : initializeVersions[0],
          serverInfo, ...discovery(service, legacy),
        });
      }
      case 'server/discover':
        return legacy ? unknown() : respond({supportedVersions:supportedMcpVersions, ...discovery(service, legacy), ...privateCatalog});
      case 'ping': return respond({});
      case 'resources/list':
      case 'resources/templates/list': {
        if (!hasResources(service)) return unknown();
        if (params.cursor !== undefined) return jsonResponse(rpcError(id, -32602, 'This resource list is not paginated. Omit cursor.'));
        const resources=[service.renovationApp && impactResource,
          service.comparisonApp && comparisonResource(new URL(request.url).origin),
          service.roomEditApp && roomEditResource].filter(Boolean);
        const list = method === 'resources/list' ? {resources} : {resourceTemplates:[]};
        return respond({...list, ...(!legacy && privateCatalog)});
      }
      case 'resources/read': {
        if (!hasResources(service)) return unknown();
        // https://modelcontextprotocol.io/specification/2026-07-28/server/resources#error-handling
        if (typeof params.uri !== 'string') return jsonResponse(rpcError(id, -32602, 'Supply a resource URI.'));
        if (service.roomEditApp && params.uri===roomEditResource.uri)
          return respond({contents:[await roomEditContents()], ...(!legacy && privateCatalog)});
        if (service.comparisonApp && params.uri===comparisonUri)
          return respond({contents:[await comparisonContents(new URL(request.url).origin)], ...(!legacy && privateCatalog)});
        if (!service.renovationApp || params.uri !== impactResource.uri) return jsonResponse(rpcError(id, legacy ? -32002 : -32602, 'Resource not found.'));
        return respond({contents:[await impactContents()], ...(!legacy && privateCatalog)});
      }
      case 'events/list':
      case 'events/poll':
      case 'events/stream':
      case 'events/subscribe':
      case 'events/unsubscribe': {
        if (!service.events || (legacy && (!service.events.webhook || method === 'events/stream' || method === 'events/poll'))) return unknown();
        if (method === 'events/list') {
          if (params.cursor !== undefined) return jsonResponse(rpcError(id, -32602, 'This event list is not paginated. Omit cursor.'));
          return respond(await service.events.list({request, grant, legacy}));
        }
        if (!hasNamedArguments(params)) return jsonResponse(rpcError(id, -32602, 'Expected an event name and object arguments.'));
        const result = await service.events.call({request, grant, legacy, method, params, id});
        return await respond(result);
      }
      case 'tools/list': {
        if (params.cursor !== undefined) return jsonResponse(rpcError(id, -32602, 'This tool list is not paginated; omit cursor.'));
        const listed = await service.listTools(request, grant);
        // Account discovery has already filtered each project's catalog.
        const visible = service.catalogScope === 'account' ? listed : mcpTools(listed);
        const tools = visible.map(tool=>{
          if (service.roomEditApp) tool=withRoomEditTemplate(tool);
          if (service.comparisonApp) tool=withComparisonTemplate(tool);
          return service.renovationApp ? withImpactTemplate(tool) : tool;
        });
        const _meta = service.catalogScope === 'account'
          ? await catalogMetadata(tools,'account','app') : await catalogMetadata(tools);
        return respond({tools, _meta, ...(!legacy && privateCatalog)});
      }
      case 'tools/call': {
        if (!hasNamedArguments(params)) return jsonResponse(rpcError(id, -32602, 'tools/call requires a tool name and object arguments.'));
        try {
          checkMcpCall(params.name, params.arguments);
          let result = await service.execute(params.name, params.arguments ?? {}, request, grant, id);
          // Account services already filter the document while applying their
          // project-specific schemas. Avoid decoding the same forwarded RPC again.
          if (params.name === 'get_model_documentation' && service.catalogScope !== 'account')
            result = await mapMcpDocumentation(result, mcpDocumentation);
          // A remote project coordinator has already encoded its MCP result,
          // including images, errors and any scope challenge.
          if (result instanceof Response) return await respond(result);
          const receipt=roomReceipt(params,result);
          if (receipt) return respond(receipt);
          // Revisions retain a stable site-relative viewer path. Chat clients
          // receive a clickable link on the origin of this MCP connection.
          if (['initialize_project','preview_working_copy','review_working_copy','commit_working_copy'].includes(params.name) && result) {
            result={...result};
            for (const key of ['viewerUrl','previewUrl']) {
              if (typeof result[key]==='string' && result[key].startsWith('/') && !result[key].startsWith('//')) {
                result[key]=new URL(result[key],request.url).href;
              }
            }
          }
          // The schedule already includes every task field alongside its forecast.
          // Reserve the duplicate raw input array for the browser editor.
          if (['get_renovation','save_renovation'].includes(params.name) && result?.schedule?.tasks) {
            const {tasks, ...plan} = result;
            result = plan;
          }
          let content;
          if (params.name==='compare_revisions' && result?.comparison) {
            const {[comparisonPreview]:preview,...diff}=result;
            const text=JSON.stringify(diff);
            // Keep the model-facing diff intact. Budget optional card data
            // against the full wire size, including the escaped text copy.
            // https://claude.com/docs/connectors/building/mcp-apps/troubleshooting
            const _meta=await preview?.(145000-text.length-JSON.stringify(text).length);
            return respond({structuredContent:diff,content:[{type:'text',text}],...(_meta && {_meta}),isError:false});
          } else if (params.name==='show_finish_ranges') {
            content = [{type:'text',text:finishRangeText(result)}];
          } else if (isSiteUpdate(params.name) && result?.impact) {
            content = [{type:'text',text:impactText(result)}];
          } else if (params.name==='preview_working_copy' && typeof result?.still?.data==='string') {
            const {data,...image}=result.still;
            result={...result,still:image};
            content=[{type:'text',text:JSON.stringify(result)},{type:'image',mimeType:image.mimeType,data}];
          } else if (params.name === 'evaluate_layouts' && result.candidates?.some(row => row.preview)) {
            // Match render_room. Keep machine-readable PNGs in the result, and
            // deliver each preview once in order to multimodal chat clients.
            const images = [];
            const candidates = result.candidates.map(row => {
              if (!row.preview) return row;
              const {data, ...preview} = row.preview;
              images.push({type:'image',mimeType:preview.mimeType,data});
              return {...row,preview};
            });
            content = [{type:'text',text:JSON.stringify({...result,candidates})}, ...images];
          } else if (params.name === 'render_room' && typeof result?.data === 'string' && result.mimeType?.startsWith('image/')) {
            const {data,...metadata} = result;
            content = [{type:'text',text:JSON.stringify(metadata)},{type:'image',mimeType:result.mimeType,data}];
          } else {
            content = [{type:'text',text:JSON.stringify(result)}];
          }
          return respond({ content, structuredContent: isObject(result) ? result : { result }, isError: false });
        } catch (error) {
          const result = projectError(error);
          if (result.error.documentationTopic === 'branch_sync') {
            result.error.documentationTopic = ['list_working_files','search_working_files'].includes(params.name)
              ? 'source_authoring' : 'revisions';
          }
          // Authentication failure remains an HTTP challenge, not a successful
          // RPC result, so clients do not cache a false authenticated session.
          if (result.status === 401 || result.status === 403) return jsonResponse(rpcError(id, -32001, result.error.message, result.error), result.status, projectErrorHeaders(error));
          return respond({ content: [{ type: 'text', text: JSON.stringify({ error: result.error }) }], structuredContent: { error: result.error }, isError: true, _meta:{'turnkey.place/status':result.status} });
        }
      }
      default: return unknown();
    }
  } catch (error) {
    if (Number.isInteger(error?.rpcCode)) return jsonResponse(rpcError(id, error.rpcCode, error.message, error.data));
    const result = projectError(error);
    return jsonResponse(rpcError(id, result.error.code === 'invalid_json' ? -32700 : -32000, result.error.message, result.error), result.status, projectErrorHeaders(error));
  }
}
