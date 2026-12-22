import {DesignError} from '../shared/design.mjs';
import {legacyEditNames} from './project-docs.mjs';

// The viewer and HTTP API share the project service with MCP. Keep their
// synchronization, diagnostics and whole-state writes off the agent transport.
const internal = new Map([
  ['commit_changes', 'Read get_model_documentation with revisionId and use the supported edit path.'],
  ['set_working_inputs', 'Use edit_working_model for typed edits to the private draft.'],
  ['get_project_session', 'Use list_branches with includeAccess to check branch permissions.'],
  ['get_branch_snapshot', 'Use list_branches and get_project_revision.'],
  ['get_branch_changes', 'Use list_branches and compare_revisions.'],
  ['list_project_events', 'Use list_project_history or get_operation_receipt.'],
  ['get_event_deliveries', 'Event delivery diagnostics are unavailable over MCP.'],
]);
const internalTopics = new Set(['branch_sync', 'webhooks', 'board_snapshots']);

export function editVariants(batch) {
  const variants = batch?.inputSchema?.properties?.edits?.items?.oneOf;
  if (Array.isArray(variants) && variants.length &&
      variants.every(op => typeof op.properties?.type?.const === 'string')) return variants;
}

// Apply to each project before combining account catalogs. An older home
// might only support an individual tool even when another offers its batch.
// Cached clients can still call the individual forms through normal validation.
export function mcpTools(tools, editTypes) {
  const batch = tools.find(tool => tool.name === 'apply_project_edits');
  // Index entries omit inputSchema. Only hide an alias with a known replacement.
  const covered = new Set(batch && (editVariants(batch)?.map(op => op.properties.type.const) ?? editTypes));
  const images = tools.some(tool => tool.name === 'upload_project_image');
  return tools.filter(({name}) => !internal.has(name) &&
    !(covered.has(name) && legacyEditNames.has(name)) && !(images && name === 'upload_floor_plan'));
}

export function mcpDocumentation(doc) {
  return {...doc,
    ...(Array.isArray(doc.tools) && {tools:mcpTools(doc.tools, doc.capabilities?.editTypes)}),
    ...(Array.isArray(doc.topics) && {topics:doc.topics.filter(topic => !internalTopics.has(topic))}),
  };
}

export function checkMcpCall(name, args) {
  if (internal.has(name)) throw new DesignError(404, 'unsupported_tool', internal.get(name));
  const topic = args?.topic;
  if (name === 'get_model_documentation' && typeof topic === 'string' &&
      (internalTopics.has(topic) || topic.startsWith('tool/') && internal.has(topic.slice(5)))) {
    throw new DesignError(404, 'unknown_topic', 'Read get_model_documentation without a topic for available tools.');
  }
}
