import {isHomeTool} from './account-home-tools.mjs';
import {designRequestTools} from './design-request-tools.mjs';
import {mcpVersion} from './mcp-catalog.mjs';
import {measureGeometryTool} from './measure-geometry.mjs';
import {findModelObjectsTool} from './model-object-tools.mjs';
import {maximumJsonRequestBytes} from './project-api.mjs';
import {projectBoardTools} from './project-board-tools.mjs';
import {legacyEditNames, projectTools, roomContextTool, workflowTools, workingEditSchema} from './project-docs.mjs';
import {mcpReplyOutcome, mcpRpcOutcome, supportedMcpVersions} from './project-mcp.mjs';
import {sourceWorkingTools} from './source-tools.mjs';

// Use bundled descriptors to classify names without listing tools on each call.
// Names chosen by callers or custom installations fall into one bucket.
const bundledTools = new Set([
  ...legacyEditNames,
  'render_room',
  'render_view',
  ...[
    ...projectTools,
    ...designRequestTools,
    ...projectBoardTools(null),
    ...sourceWorkingTools({search:true,readBatch:true}, workingEditSchema),
    ...workflowTools({runnerEnabled:true,subscriptionsEnabled:true}),
    roomContextTool,
    findModelObjectsTool(),
    measureGeometryTool(),
  ].map(tool => tool.name),
  'upload_project_image',
  'upload_floor_plan',
]);

const maximumResponseBytes = 256 * 1024;
async function observedJson(message, maximumBytes) {
  if (!message.body || message.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json' ||
      Number(message.headers.get('content-length')) > maximumBytes) return;
  let reader;
  try {
    reader = message.clone().body.getReader();
    const chunks = [];
    let bytes = 0;
    for (;;) {
      const {value,done} = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maximumBytes) return;
      chunks.push(value);
    }
    return JSON.parse(await new Blob(chunks).text());
  } catch {
    return;
  } finally {
    // The other stream branch may still be on its way to the recipient.
    void reader?.cancel().catch(() => {});
  }
}

async function responseOutcome(response) {
  if (!response?.ok) return 'http_error';
  const known = mcpReplyOutcome(response);
  if (known) return known;
  // Forwarded JSON can contain encoded images or large project state. Bound
  // observation, and leave the caller's response and streams intact.
  return mcpRpcOutcome(await observedJson(response,maximumResponseBytes)) ?? 'unclassified';
}

function namedCall(message) {
  if (message?.jsonrpc !== '2.0' || message.method !== 'tools/call' ||
      !Object.hasOwn(message,'id') || message.id === null ||
      typeof message.params?.name !== 'string' || !message.params.name.trim()) return;
  return message.params.name;
}

// Wrap public HTTP boundaries only. Private coordinator or renderer calls do
// not enter here, even when they carry the same external JSON-RPC ID.
export async function observeMcpToolCall(request, handle, {scope,ctx,isReviewer} = {}) {
  if (request.method !== 'POST' || request.headers.has('Upgrade')) return handle();
  const started = performance.now();
  let name, pending = true;
  const input = observedJson(request, maximumJsonRequestBytes).then(message => {
    name = namedCall(message);
    pending = false;
  });
  const version = request.headers.get('MCP-Protocol-Version') ?? '2025-03-26';
  const protocolVersion = supportedMcpVersions.includes(version) ? version : 'unsupported';
  let response;
  try {
    response = await handle();
    return response;
  } finally {
    const durationMs = Math.round(performance.now() - started);
    // Capture any forwarded body while it can still be cloned. The request
    // observation may finish after the original response is already in use.
    const outcome = pending || name ? responseOutcome(response) : undefined;
    const log = input.then(async () => {
      if (!name) return;
      const tool = bundledTools.has(name) || isHomeTool(name) ? name : 'unknown';
      console.info({event:'mcp_tool_call',tool,scope,version:mcpVersion,protocolVersion,
        outcome:await outcome,durationMs,reviewer:isReviewer?.() === true});
    }).catch(() => {});
    if (ctx?.waitUntil) ctx.waitUntil(log);
    else await log;
  }
}
