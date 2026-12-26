import {DesignError} from '../shared/design.mjs';
import {homeDeletionPath,homePath,projectInvitationPath} from '../shared/project-links.mjs';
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
  description:'Create a separate, private, empty project for the signed-in account when the user requests a new home. Returns projectId, name, slug and URL. Read get_model_documentation with that projectId and topic setup. Author the geometry and save it with initialize_project.',
  inputSchema:schema({name,slug,requestId:{type:'string',minLength:1,maxLength:128,pattern:'^[A-Za-z0-9_-]+$',
    description:'Fresh identifier such as a UUID. Reuse it only for identical retries.'}}),
  annotations:write,
};
const copyHomeTool = {
  ...createHomeTool,
  description:'Create a private project for the signed-in account. Omit template for an empty project or set template to mallorn-house to copy the public demo with its editable furniture. For an empty home use the returned projectId to read the setup topic, author the geometry and call initialize_project. Copies already have a model.',
  inputSchema:schema({...createHomeTool.inputSchema.properties,
    template:{type:'string',enum:['mallorn-house'],description:'Copy Mallorn House only when the user requests it.'},
    layout:{type:'string',enum:['fireside','table-for-eight'],description:'Starting furniture layout for mallorn-house. Defaults to fireside. Omit for empty homes.'},
  },createHomeTool.inputSchema.required),
};
const ownerTools = [
  {name:'update_home', title:'Update home',
    description:'Owner only. Change the display name, URL slug or both on a home. Changing the slug retires its previous URL. The projectId and design stay the same.',
    inputSchema:{...schema({projectId,name,slug},['projectId']),minProperties:2},
    annotations:{...write,destructiveHint:true}},
  {name:'archive_home', title:'Archive home',
    description:'Owner only. Hide a home and suspend access through Turnkey until an owner restores it. Independent services and open sessions may still be accessible. Keeps the design and its history.',
    inputSchema:schema({projectId}), annotations:{...write,destructiveHint:true}},
  {name:'restore_home', title:'Restore home',
    description:'Owner only. Restore an archived home, including its previous member and public access. Find its ID with list_homes using includeArchived.',
    inputSchema:schema({projectId}), annotations:{...write,destructiveHint:true}},
  {name:'prepare_delete_home', title:'Prepare permanent home deletion',
    description:'Owner only. Check a Turnkey-managed home and issue a 10-minute confirmation for permanent deletion. Show the owner the home, consequences and approvalUrl. They must approve the request in Turnkey. Keep confirmationToken private. This step deletes nothing.',
    inputSchema:schema({projectId}), annotations:{...write,idempotentHint:false}},
  {name:'delete_home', title:'Permanently delete home',
    description:'Owner only. Irreversibly erase a Turnkey-managed home, its revisions and files for everyone. Call only after the owner confirms deletion through the signed-in Turnkey page from prepare_delete_home.',
    inputSchema:schema({projectId,
      confirmationToken:{type:'string',minLength:1,maxLength:256,description:'Unexpired token for this owner and project from prepare_delete_home.'},
    }), annotations:{...write,destructiveHint:true}},
];
const memberEmail = {type:'string',format:'email',minLength:3,maxLength:254,
  description:'Email address the recipient will verify when signing in with Google.'};
const memberSubject = {type:'string',minLength:1,maxLength:255,
  description:'Exact subject of an active member from list_home_members.'};
const memberRole = {type:'string',enum:['admin','reviewer'],
  description:'Admins can edit the design and manage reviewers. Reviewers can open private designs and ask questions about them.'};
const listMembers = {
  name:'list_home_members',title:'List home members',
  description:'List active members and pending private invitations for a home you own or administer.',
  inputSchema:schema({projectId}), annotations:{...write,readOnlyHint:true}, requiresWriteScope:true,
};
const memberChanges = new Map([
  ['invite_home_member',{action:'invite',title:'Invite home member',
    description:'Create a private invitation for an email address. Owners may invite admins or reviewers. Admins may invite reviewers. Give the returned invitationUrl to the user to share with the recipient, who must sign in with that verified Google address.',
    inputSchema:schema({projectId,email:memberEmail,role:memberRole}),annotations:write}],
  ['update_home_member',{action:'update',title:'Change home member role',
    description:'Owner only. Change an active admin or reviewer to the other role. Find the exact member subject with list_home_members.',
    inputSchema:schema({projectId,subject:memberSubject,role:memberRole}),annotations:{...write,destructiveHint:true}}],
  ['remove_home_member',{action:'remove',title:'Remove home member',
    description:'Revoke a member’s private access. Owners may remove admins or reviewers. Admins may remove reviewers. Find the exact member subject with list_home_members.',
    inputSchema:schema({projectId,subject:memberSubject}),annotations:{...write,destructiveHint:true}}],
  ['cancel_home_invitation',{action:'cancel',title:'Cancel home invitation',
    description:'Cancel a pending invitation before it is claimed. Owners may cancel admin or reviewer invitations. Admins may cancel reviewer invitations.',
    inputSchema:schema({projectId,email:memberEmail}),annotations:{...write,destructiveHint:true}}],
]);
const memberTools = [listMembers,...Array.from(memberChanges, ([name,{action,...tool}])=>({name,...tool}))];
const reserved = new Set([listHomes,createHomeTool,...ownerTools,...memberTools].map(tool=>tool.name));
export const isHomeTool = tool => reserved.has(tool);

function homeSummary(home, request, reviewer = false) {
  const path = reviewer ? '/auth/reviewer/home' : homePath(home);
  return {projectId:home.id, name:home.name, slug:home.slug, url:new URL(path, request.url).href};
}

// Directory deployments can lag behind the account app. The same capability
// checks apply during discovery and execution, including calls from cached clients.
export function accountHomeTools({createHome,manageHome,listProjectMembers,changeProjectMember,authenticate,mallorn}) {
  function available(grant) {
    const management = manageHome && grant.supportsHomeManagement === true;
    const tools = [management ? listAll : listHomes];
    if (createHome && grant.supportsHomeCreation === true)
      tools.push(mallorn && grant.supportsMallorn === true ? copyHomeTool : createHomeTool);
    if (management) tools.push(...ownerTools);
    if (listProjectMembers && changeProjectMember && grant.supportsProjectMembers === true) tools.push(...memberTools);
    return tools;
  }

  async function execute(toolName, args, request, grant) {
    const tool = available(grant).find(t=>t.name === toolName);
    if (!tool) throw new DesignError(404,'unsupported_tool','This home operation is unavailable on this host.');
    validateToolArguments(args, tool.inputSchema);
    if (toolName === 'create_home' && args.layout !== undefined && !args.template)
      throw new DesignError(400,'invalid_arguments','Choose a project template before specifying a layout.');
    if (toolName === 'list_homes' && !args.includeArchived)
      return {homes:grant.homes.map(home => homeSummary(home, request, grant.reviewer === true))};
    if (toolName === 'update_home' && args.name === undefined && args.slug === undefined)
      throw new DesignError(400,'invalid_arguments','Supply a new name, slug or both.');
    const change = memberChanges.get(toolName);
    const members = toolName === listMembers.name || change;
    if ((!tool.annotations.readOnlyHint || tool.requiresWriteScope) && grant.canWrite !== true) {
      // Let the account issuer supply its OAuth scope challenge.
      await authenticate(request, 'write');
      throw new DesignError(403,'insufficient_scope','Grant Turnkey write access to manage homes.');
    }
    if (members && grant.canManageProjectMembers !== true)
      throw new DesignError(403,'reauthorization_required','Reconnect the Turnkey account and approve project membership access.');
    if (!members && !tool.annotations.readOnlyHint && grant.canManageHomes !== true)
      throw new DesignError(403,'reauthorization_required','Reconnect the Turnkey account and approve home management access.');
    const subject = grant.actor.id;
    let result;
    if (toolName === 'create_home') result = await createHome(subject, args);
    else if (toolName === listMembers.name) result = await listProjectMembers(subject, args.projectId, request);
    else if (change) result = await changeProjectMember(subject, change.action, args, request);
    else result = await manageHome(subject, toolName, args);
    if (result.error) throw new DesignError(result.status, result.code ?? 'home_operation_failed', result.error,
      {suggestion:result.suggestion,documentationTopic:'tool/'+toolName});
    if (toolName === 'list_homes') return {homes:result.homes.map(home => ({
      ...homeSummary(home,request), status:home.status, role:home.role, managed:home.managed,
    }))};
    if (toolName === listMembers.name) return {
      ...homeSummary(result.project,request), role:result.role, members:result.members, invitations:result.invitations,
    };
    if (change?.action === 'invite') return {
      ...homeSummary(result.project,request), invitation:result.invitation,
      invitationUrl:new URL(projectInvitationPath(result.project.id),request.url).href,
    };
    if (toolName === 'prepare_delete_home') {
      const {requestId,...details} = result;
      const approval = new URL(homeDeletionPath,request.url);
      approval.search = new URLSearchParams({projectId:details.projectId, requestId});
      return {...details, approvalUrl:approval.href, url:new URL(homePath({id:details.projectId,slug:details.slug}),request.url).href,
        warning:'Permanent deletion removes this home, its revision history and files for everyone. It cannot be undone. Ask the owner to open approvalUrl and confirm in Turnkey before calling delete_home.'};
    }
    if (toolName === 'delete_home') return result;
    return homeSummary(result.project, request);
  }
  return {available,execute};
}
