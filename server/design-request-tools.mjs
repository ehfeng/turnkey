import {designEditTypes} from '../shared/design-changes.mjs';
import {designEditSchemas} from './project-docs.mjs';
import {projectError} from '../shared/project.mjs';

const id = {type:'string', minLength:1, maxLength:256};
const version = {type:'integer', minimum:0};
const operationId = {...id, description:'Unique retry ID. Reuse with identical arguments after an interrupted write.'};
const message = {type:'string', minLength:1, maxLength:2048, format:'source-text'};
const edits = {type:'array', minItems:1, maxItems:100,
  items:{type:'object', properties:{type:{type:'string',enum:designEditTypes}}, required:['type'],
    oneOf:designEditSchemas(designEditTypes)}};
const selection = {
  forkId:id, expectedVersion:version,
  changeIds:{type:'array',items:{...id,maxLength:1100},minItems:1,maxItems:100,uniqueItems:true,
    description:'Choose changes[].id from the fork, including any required related objects.'},
};
const requestVersion = {requestId:id,expectedRequestVersion:version};
const detail = {
  includeState:{type:'boolean',description:'Include complete public plan data in the response.'},
  roomId:{...id,maxLength:1024,description:'Include the geometry and furniture of one public room.'},
};

// Public snapshots are available outside the home. Proposals and comments
// can reach contributors or owners who do not share a private workspace.
// https://developers.openai.com/plugins/plugin-guidelines#63-correct-annotation
const openWorld = new Set(['get_public_design','publish_design','unpublish_design','fork_design',
  'submit_design_request','review_design_request']);

function tool(name, description, fields, mutates=false, optional={}) {
  const projectId={...id,description:'Project ID from the shared Turnkey design URL.'};
  return {
    name, title:name.split('_').map(word=>word[0].toUpperCase()+word.slice(1)).join(' '), description, mutates,
    inputSchema:{type:'object',properties:{projectId,...fields,...optional},
      required:['projectId',...Object.keys(fields)],additionalProperties:false},
    annotations:{readOnlyHint:!mutates,destructiveHint:mutates && !['fork_design','prepare_design_merge'].includes(name),
      idempotentHint:name!=='prepare_design_merge',openWorldHint:openWorld.has(name)},
  };
}

export const designRequestTools = [
  tool('get_public_design','Inspect the current public plan, rooms and forkable publication ID. The owner also sees the current main head.',{},false,detail),
  tool('publish_design','Owner only. Publish a snapshot of names, measured geometry, openings and furniture from this exact main revision for public viewing and forking.',{expectedHeadRevisionId:id,operationId},true),
  tool('unpublish_design','Owner only. Withdraw the current public snapshot from new visitors and forks.',{publicationId:id,operationId},true),
  tool('fork_design','Create a private editable copy of this public snapshot. No home membership is required.',{publicationId:id,operationId},true),
  tool('list_design_forks','List your own design forks for this home.',{}),
  tool('get_design_fork','Read your fork, version, rooms and net changes. Use roomId for editable objects or includeState for the entire plan.',{forkId:id},false,detail),
  tool('edit_design_fork','Apply a batch of design edits to your private fork. Positions are millimetres. Furniture uses room-local coordinates and angles in degrees.',{forkId:id,expectedVersion:version,edits,operationId},true),
  tool('preview_design_request','Review only the selected changes before submitting. Includes before and after values and checks dependencies.',selection,false,detail),
  tool('submit_design_request','Submit only the selected changes and intent. To revise a request supply its ID and current version.',{
    ...selection,title:{...id,maxLength:120},description:message,operationId},true,requestVersion),
  tool('list_design_requests','List proposals submitted by you or, for the owner, all proposals on this home.',{}),
  tool('get_design_request','Read an exact submitted design, discussion and per-object comparison. Open the returned URL for visual review.',{requestId:id},false,detail),
  tool('review_design_request','Discuss this submission. The owner can request changes or close it.',{
    ...requestVersion,action:{type:'string',enum:['comment','request_changes','close']},message:{...message,minLength:0},operationId},true),
  tool('prepare_design_merge','Owner only. Validate this submission against current main and review the resulting comparison before merging.',requestVersion,true),
  tool('merge_design_request','Owner only. Accept the exact reviewed proposal into main if both versions still match.',{
    ...requestVersion,expectedHeadRevisionId:id,reviewId:id,operationId},true),
];

export function designRequestTool(name) {
  return designRequestTools.find(tool=>tool.name===name);
}

// Only the coordinator sees the owner binding. The app and MCP client never
// supply an owner flag or a claimed identity in tool arguments.
export function designOwner(env, projectId) {
  const binding=env.DESIGN_REQUEST_OWNERS;
  if (binding===undefined) return undefined;
  const owners=typeof binding==='string'?JSON.parse(binding):binding;
  if (!owners || typeof owners!=='object' || Array.isArray(owners)) throw Error('Invalid design owner configuration.');
  if (!Object.hasOwn(owners,projectId)) return undefined;
  const subject=owners[projectId];
  if (typeof subject!=='string' || !subject || subject.trim()!==subject)
    throw Error('A protected project needs one designated subject.');
  return subject;
}

function roomState(state, roomId) {
  const {rooms,walls,openings}=state.model;
  const room=rooms.find(item=>item.id===roomId);
  if (!room) return null;
  const boundary=walls.filter(wall=>wall.roomIds?.includes(roomId));
  const wallIds=new Set(boundary.map(wall=>wall.id));
  return {room,walls:boundary,openings:openings.filter(item=>wallIds.has(item.wallId)),
    instances:state.design.instances.filter(item=>item.roomId===roomId),catalog:state.catalog};
}

// The browser consumes the full scenes. A chat client usually needs only the
// changed objects and a link, especially for an entire multi-storey home.
export function designToolResult(result, args, origin) {
  const {base,state,...value}=result;
  const url=new URL('/design-requests',origin);
  url.searchParams.set('projectId',args.projectId);
  if (value.requestId || args.requestId) url.searchParams.set('requestId',value.requestId || args.requestId);
  else if (value.forkId || args.forkId) url.searchParams.set('forkId',value.forkId || args.forkId);
  value.url=url.href;
  if (value.previewUrl?.startsWith('/') && !value.previewUrl.startsWith('//'))
    value.previewUrl=new URL(value.previewUrl,origin).href;
  if (state) {
    if (args.roomId) {
      value.state=roomState(state,args.roomId);
      if (base) value.base=roomState(base,args.roomId);
    } else if (args.includeState) {
      value.state=state;
      if (base) value.base=base;
    } else {
      value.rooms=state.model.rooms.map(({id,name,levelId})=>({id,name,levelId}));
    }
  }
  return value;
}

export function projectDesignTools(service, ownerId) {
  return designRequestTools.map(tool=>({...tool,async execute(input,context) {
    const {actor,...args}=input;
    const identity=context.actor;
    if (!identity?.id) throw projectError(401,'actor_required','Sign in to use design requests.');
    const result=await service.execute(tool.name,args,{actor:identity,owner:identity.id===ownerId});
    return designToolResult(result,{...args,projectId:context.projectId},context.request.url);
  }}));
}
