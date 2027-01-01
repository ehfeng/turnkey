import {DesignError} from '../shared/design.mjs';
import {isForkProposalTopic,legacyEditNames} from './project-docs.mjs';

// The viewer and HTTP API share the project service with MCP. Keep their
// synchronization, diagnostics and whole-state writes off the agent transport.
const internal = new Map([
  ['replace_renovation', 'Use save_renovation with only the changed tasks and the current schedule version.'],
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

const workflows = [
  {
    id:'find_home', title:'Find or create a home',
    guide:'Match the requested home by name or URL. Ask if the choice is ambiguous. Use create_home only for a new project. For an empty home read the setup topic, author the 3D model and save the first revision. Use projectId for project calls.',
    tools:['list_homes','create_home'],
  },
  {
    id:'setup', title:'Set up an empty home',
    guide:'Author the floor polygons and 3D geometry. Read the setup topic for the state format. Supply a verified PNG and mapped regions only when attaching an image. Check state with evaluate_project_edits when available, then save, share viewerUrl and render the room.',
    tools:['upload_project_image','upload_floor_plan','evaluate_project_edits','initialize_project'],
    requires:['initialize_project'],
  },
  {
    id:'inspect_design', title:'Inspect a saved design',
    guide:'Resolve the exact branch head. Use object IDs from that revision to read a room or measure geometry. Check relatedDecisions before suggesting changes. For an image, choose a room schematic or a saved 3D view where available.',
    tools:['list_branches','get_project_revision','find_model_objects','get_room_edit_context','get_room_context','measure_geometry','query_geometry','render_room',
      'render_view','get_model_documentation'],
    requires:['list_branches','get_project_revision'],
  },
  {
    id:'edit_model', title:'Edit a native model', editPath:'typed',
    guide:'Use this path when documentation for the exact revision reports editPath typed. Pass the selected branch and observed base revision. Compare furniture alternatives with evaluate_layouts when available. Check an edit batch with evaluate_project_edits. Save geometry and clearance constraints together.',
    tools:['evaluate_room_edit','apply_room_edit','evaluate_layouts','evaluate_project_edits','apply_project_edits'],
  },
  {
    id:'edit_source', title:'Edit a source-backed model', editPath:'working_copy',
    guide:'Use this path when documentation for the exact revision reports editPath working_copy. Open a private draft and edit the model or its files. Preview for a room, camera or still request. Strict review returns the report ID required to commit. If the head moves, reconcile and review the new draft.',
    tools:['open_working_copy','get_working_copy','list_working_files','search_working_files','read_working_file','read_working_files',
      'read_working_input','edit_working_model','edit_working_files','preview_working_copy','review_working_copy',
      'commit_working_copy','reconcile_working_copy'],
    requires:['open_working_copy','review_working_copy','commit_working_copy'],
  },
  {
    id:'plan_renovation', title:'Plan renovation work and deliveries',
    guide:'Read the renovation topic and get_renovation. Match a site report to a task. Preview hypothetical updates or record confirmed completions or supplier ETAs at the observed version. Explain the finish change, including blockers and labor evidence. Show current uncertainty and deadlines with show_finish_ranges. Save planning edits separately.',
    tools:['get_renovation','save_renovation','preview_site_update','record_site_update','show_finish_ranges'],
    requires:['get_renovation'],
  },
  {
    id:'permit_history', title:'Track permit milestones',
    guide:'Read topic permit_history. Find the application and version with get_permit_history. Record dated, sourced observations only. Update renovation tasks separately.',
    tools:['get_permit_history','record_permit_event'],
    requires:['get_permit_history'],
  },
  {
    id:'work_history', title:'Estimate the first permit response',
    guide:'Read topic work_history. Match the jurisdiction, permit type and review pathway. Explain remaining days and the sample behind the estimate. Only change sharing at the owner’s explicit request.',
    tools:['estimate_duration','get_work_history_sharing','set_work_history_sharing'],
    requires:['estimate_duration'],
  },
  {
    id:'references', title:'Collect room references',
    guide:'Find the board and existing pins at the exact revision. Use a verified upload ID to attach an exact image, and keep its original source URL. Board changes use the observed branch head.',
    tools:['list_boards','search_pins','get_pin','upload_project_image','save_pins','attach_pin_image','set_pin_status',
      'assign_pin_room','edit_pin_notes','reorder_pin','assign_board_pins','set_floor_plan'],
    requires:['list_boards'],
  },
  {
    id:'compare_alternatives', title:'Explore and compare alternatives',
    guide:'Use compare_revisions with exact saved IDs (from and to) for A/B previews and a semantic diff. Supply roomId to focus on one room. Select a preview to open 3D. Share viewerUrl when available. Check branch permissions before creating or deleting an alternative.',
    tools:['list_branches','get_branch_tree','list_project_history','get_revision_neighbors','create_branch','compare_revisions','delete_branch'],
    requires:['list_branches','compare_revisions'],
  },
  {
    id:'recover_design', title:'Checkpoint or restore a design',
    guide:'Name an acknowledged revision and use its exact revision ID when restoring to the expected branch head. If a write response is lost, look up its original operation ID.',
    tools:['create_design_checkpoint','list_design_checkpoints','get_design_checkpoint','revert_revision','get_operation_receipt'],
  },
  {
    id:'request_model_update', title:'Request a room model proposal',
    guide:'Queue the proposal for a room at the exact branch head. Read its job status for the proposed revision and preview.',
    tools:['request_room_model_update','get_project_job'],
    requires:['request_room_model_update','get_project_job'],
  },
  {
    id:'merge_alternatives', title:'Review a private branch proposal',
    guide:'Check branch permissions. Prepare a proposal at both exact heads. Review relatedDecisions and explain any reversal. Discuss the changes and inspect validation. Resolving conflicts creates a new proposal version. Accept or decline the reviewed version with a summary and the reason whenever known.',
    tools:['list_branches','prepare_merge','get_merge_plan','resolve_merge_conflicts','list_proposals','get_proposal','comment_proposal','accept_proposal','decline_proposal'],
    requires:['list_branches','prepare_merge','get_merge_plan','accept_proposal'],
  },
  {
    id:'decision_history', title:'Review past decisions',
    guide:'Filter private decision history by roomId, objectId, target branch or outcome. Read the full decision to distinguish individual choices before replacing any.',
    tools:['list_decisions','get_decision'],
    requires:['list_decisions','get_decision'],
  },
  {
    id:'contribute_to_shared_design', title:'Propose changes to a shared design',
    guide:'Use the projectId from the shared link. Open the public snapshot and fork its publication into a private draft. Preview the selected change IDs and submit them at the same fork version.',
    tools:['get_public_design','fork_design','list_design_forks','get_design_fork','edit_design_fork','preview_fork_proposal','submit_fork_proposal'],
    requires:['get_public_design','fork_design','get_design_fork','edit_design_fork','preview_fork_proposal','submit_fork_proposal'],
  },
  {
    id:'review_fork_proposals', title:'Review public fork proposals',
    guide:'Read the proposal and its changes before discussing it. The designated owner can request changes or decline with a private summary. Record private choices and include rationale when known.',
    tools:['list_fork_proposals','get_fork_proposal','review_fork_proposal'],
    requires:['list_fork_proposals','get_fork_proposal'],
  },
  {
    id:'accept_fork_proposal', title:'Accept a public fork proposal', ownerOnly:true,
    guide:'The designated owner prepares a comparison against main and reviews relatedDecisions and the exact request version. Accept with the review ID and a private decision summary while the proposal and main head still match. Record independent choices and include rationale whenever known.',
    tools:['get_fork_proposal','prepare_fork_merge','accept_fork_proposal'],
    requires:['get_fork_proposal','prepare_fork_merge','accept_fork_proposal'],
  },
  {
    id:'publish_design', title:'Publish or withdraw a shared design', ownerOnly:true,
    guide:'The designated owner checks the current main head and publication. Publish the exact saved revision for public viewing and forking, or withdraw the current snapshot using its publication ID.',
    tools:['get_public_design','publish_design','unpublish_design'],
    requires:['get_public_design','publish_design','unpublish_design'],
  },
  {
    id:'manage_homes', title:'Manage homes as an owner',
    guide:'List homes with includeArchived to check role and status. For permanent deletion, wait for the owner to approve in Turnkey before using the confirmation token.',
    tools:['list_homes','update_home','archive_home','restore_home','prepare_delete_home','delete_home'],
    requires:['list_homes','update_home','prepare_delete_home','delete_home'],
  },
  {
    id:'manage_home_members', title:'Manage private home access',
    guide:'Use list_homes with includeArchived to check your role. To invite someone, use their verified Google sign-in address and share the returned invitation URL. For existing access, use list_home_members to identify the member or pending invitation before changing it.',
    tools:['list_homes','list_home_members','invite_home_member','update_home_member','remove_home_member','cancel_home_invitation'],
    requires:['list_home_members','invite_home_member'],
  },
  {
    id:'share_home_view', title:'Share an exact view and review access requests',
    guide:'Pin a private revision and camera. Owners can review pending requests, invite by email when supported and revoke public links. Use the viewer to request access or enable public sharing.',
    tools:['create_view_link','list_home_sharing','send_view_invitation','resend_view_invitation','cancel_home_invitation','decide_access_request','revoke_public_view'],
    requires:['create_view_link','list_home_sharing'],
  },
];

export function withMcpWorkflows(doc) {
  if (!Array.isArray(doc.tools) || (doc.topic && !isForkProposalTopic(doc.topic))) return doc;
  const names = new Set([...doc.tools,...(doc.accountTools ?? [])].map(tool => tool.name));
  const available = workflows.flatMap(({requires = [], editPath, ownerOnly, tools: entries, ...workflow}) => {
    if (ownerOnly && doc.capabilities?.designOwner === false) return [];
    if (requires.some(name => !names.has(name)) || (editPath && doc.editPath && doc.editPath !== editPath)) return [];
    const tools = entries.filter(name => names.has(name));
    return tools.length ? [{...workflow,tools}] : [];
  });
  return {...doc,workflows:available};
}

export function mcpDocumentation(doc) {
  return withMcpWorkflows({...doc,
    ...(Array.isArray(doc.tools) && {tools:mcpTools(doc.tools, doc.capabilities?.editTypes)}),
    ...(Array.isArray(doc.topics) && {topics:doc.topics.filter(topic => !internalTopics.has(topic))}),
  });
}

export function checkMcpCall(name, args) {
  if (internal.has(name)) throw new DesignError(404, 'unsupported_tool', internal.get(name));
  const topic = args?.topic;
  if (name === 'get_model_documentation' && typeof topic === 'string' &&
      (internalTopics.has(topic) || topic.startsWith('tool/') && internal.has(topic.slice(5)))) {
    throw new DesignError(404, 'unknown_topic', 'Read get_model_documentation without a topic for available tools.');
  }
}
