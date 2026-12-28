import {acceptsRequestOrigin} from './request-origin.mjs';
import {DesignError} from '../shared/design.mjs';
import {jsonResponse, projectError, projectErrorHeaders, readJsonRequest} from './project-api.mjs';
import {mcpDocumentation} from './mcp-surface.mjs';
import {publicOpenApi} from './public-openapi.mjs';

// An explicit versioned contract. Adding a viewer, account-management or
// project-specific tool must never silently expose it over public HTTP.
const operations = new Set([
  'list_homes','get_model_documentation','list_branches','get_project_revision',
  'get_room_context','find_model_objects','query_geometry','measure_geometry','render_room',
  'evaluate_project_edits','evaluate_layouts','apply_project_edits','get_operation_receipt',
  'compare_revisions','list_project_history','create_branch','initialize_project',
]);
const available = tools => tools.filter(tool => operations.has(tool.name));
const unavailable = () => new DesignError(404,'project_not_found','Home unavailable. Check list_homes.');
const object = value => value && typeof value === 'object' && !Array.isArray(value);

const topics = new Set(['setup','model','rooms','walls','wall_openings','spatial','measurements',
  'edits','coordinates','revisions','branches','evidence','validation','examples','extensions','ownership']);
function overview(doc) {
  // Project schema URLs refer to the private viewer. Public callers can
  // discover the installed operation schemas directly on this transport.
  const {schemaUrl,...fields} = doc;
  const selected = mcpDocumentation({
    ...fields,
    ...(Array.isArray(doc.examples) && {examples:doc.examples.filter(row=>operations.has(row.tool))}),
    ...(Array.isArray(doc.topics) && {topics:doc.topics.filter(key=>topics.has(key))}),
    ...(Array.isArray(doc.tools) && {tools:available(doc.tools)}),
    ...(Array.isArray(doc.accountTools) && {accountTools:available(doc.accountTools)}),
  });
  if (selected.workflows) {
    selected.workflows = selected.workflows.filter(row => row.id !== 'recover_design');
    selected.discovery = 'Use GET /api/v1/openapi.json?projectId=ID for this home’s HTTP operations. For a single schema use topic tool/NAME.';
  }
  return selected;
}

// On a shared host the private coordinator can return an already encoded
// tool result. Preserve its domain error and auth challenge, never infer
// success from the transport status alone. Older coordinators omit status.
async function unwrap(response) {
  const rpc = await response.json().catch(()=>null);
  const {result,error} = rpc ?? {};
  const upstream = result?.structuredContent;
  if (response.ok && result?.isError === false && object(upstream)) return upstream;
  const problem = upstream?.error ?? error?.data;
  if (!object(problem) || typeof problem.code !== 'string' || typeof problem.message !== 'string')
    throw new DesignError(502,'coordinator_error','Invalid response from the project service.');
  const status = response.ok ? result?._meta?.['turnkey.place/status'] : response.status;
  const fallback = problem.code.endsWith('_conflict') ? 409 :
    ['not_found','unsupported_tool','unknown_topic'].includes(problem.code) ? 404 : 400;
  const challenge = response.headers.get('WWW-Authenticate');
  return jsonResponse({error:problem}, Number.isInteger(status) && status >= 400 && status <= 599 ? status : fallback,
    challenge ? {'WWW-Authenticate':challenge} : {});
}

// Mount at /api/v1/ on the same trusted origin as the account resource.
// Authorization and mutations use the same service as the connected clients.
export async function handlePublicApi(request, service) {
  try {
    const {pathname,origin,searchParams} = new URL(request.url);
    if (request.headers.has('Upgrade') || !acceptsRequestOrigin(request))
      throw new DesignError(403,'forbidden_origin','This origin is not authorized.');
    const grant = await service.authenticate(request,'read','public_api');
    if (service.forGrant) service = service.forGrant(grant);
    const name = pathname.match(/^\/api\/v1\/([a-z_]+|openapi\.json)$/)?.[1];
    const discovery = name === 'openapi.json';
    if (!discovery && !operations.has(name))
      throw new DesignError(404,'unsupported_tool','See GET /api/v1/openapi.json for available operations.');
    const method = discovery ? 'GET' : 'POST';
    if (request.method !== method)
      return jsonResponse({error:{code:'method_not_allowed',message:'Use '+method+'.'}},405,{Allow:method});
    if ([...searchParams.keys()].some(key => !discovery || key !== 'projectId') || searchParams.size > 1)
      throw new DesignError(400,'invalid_arguments','Only discovery accepts a single projectId query parameter.');
    if (discovery) {
      let selection = grant;
      if (searchParams.has('projectId')) {
        const id = searchParams.get('projectId');
        if (service.catalogScope === 'account') {
          const homes = grant.homes.filter(home => home.id === id);
          if (!homes.length) throw unavailable();
          selection = {...grant,homes};
        } else if (service.projectId !== id) throw unavailable();
      }
      const tools = await service.listTools(request,selection);
      return jsonResponse(publicOpenApi(available(tools),origin));
    }
    const args = await readJsonRequest(request);
    if (!object(args)) throw new DesignError(400,'invalid_arguments','Expected one JSON object.');
    if (name === 'get_model_documentation' && typeof args.topic === 'string' &&
        !topics.has(args.topic) && !(args.topic.startsWith('tool/') && operations.has(args.topic.slice(5))))
      throw new DesignError(404,'unknown_topic','See GET /api/v1/openapi.json for available operations.');
    let result = await service.execute(name,args,request,grant,1);
    if (result instanceof Response) result = await unwrap(result);
    if (result instanceof Response) return result;
    if (name === 'get_model_documentation') result = overview(result);
    if (object(result) && Object.hasOwn(result,'$schema')) {
      // Embedded project routes include an internal viewer schema URL.
      const {$schema,...value} = result;
      return jsonResponse(value);
    }
    return jsonResponse(result);
  } catch (error) {
    const {status,error:problem} = projectError(error);
    return jsonResponse({error:problem},status,projectErrorHeaders(error));
  }
}
