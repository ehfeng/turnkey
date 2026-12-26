import {readOAuthBody} from '../server/oauth-body.mjs';
import {browserBrand} from '../shared/browser-brand.mjs';
import {homePath, projectInvitationPath, signInPath} from '../shared/project-links.mjs';
import {canManageProjectRole} from '../shared/project-members.mjs';
import {escapeHtml as escape} from '../shared/html.mjs';

export const projectMembersRoute = '/settings/project-members';
export const projectMembersPath = id => projectMembersRoute+'?'+new URLSearchParams({projectId:id});

const headers = {
  'Content-Type':'text/html; charset=utf-8', 'Cache-Control':'private, no-store', Vary:'Cookie',
  'Referrer-Policy':'strict-origin', 'X-Content-Type-Options':'nosniff', 'X-Robots-Tag':'noindex',
  'Content-Security-Policy':"default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};
const roleLabels = {owner:'Owner', admin:'Admin', contributor:'Contributor', reviewer:'Reviewer'};
const roleLabel = role => roleLabels[role === 'editor' ? 'admin' : role];

function page(request, title, content, status = 200) {
  return new Response(request.method === 'HEAD' ? null : `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)} · turnkey.place</title>
${browserBrand}<link rel="stylesheet" href="/app/house.css"></head>
<body data-onboarding="consent" class="project-members-page"><main class="home-content">
<h1>${escape(title)}</h1>${content}</main></body></html>`, {status,headers});
}

function roleOptions(roles, selected) {
  return roles.map(role => `<option value="${role}"${role === selected ? ' selected' : ''}>${roleLabel(role)}</option>`).join('');
}

function memberRow(member, actorRole, editableRoles, path) {
  const {subject, role, email} = member;
  const label = member.displayName || email || subject;
  const editable = canManageProjectRole(actorRole, role);
  return `<li><div class="project-member-identity"><strong><bdi>${escape(label)}</bdi></strong>
${email && email !== label ? `<span><bdi>${escape(email)}</bdi></span>` : ''}<span>${roleLabel(role)}</span></div>
${editable ? `<div class="project-member-actions">
${editableRoles.length > 1 ? `<form method="post" action="${path}">
<input type="hidden" name="subject" value="${escape(subject)}">
<select name="role" aria-label="Role for ${escape(label)}">${roleOptions(editableRoles, role === 'editor' ? 'admin' : role)}</select>
<button name="action" value="update" aria-label="Save role for ${escape(label)}">Save role</button></form>` : ''}
<form method="post" action="${path}">
<input type="hidden" name="subject" value="${escape(subject)}">
<button name="action" value="remove" aria-label="Remove ${escape(label)}">Remove</button></form></div>` : ''}</li>`;
}

function invitationRow({email, role, viaEmail}, actorRole, path) {
  return `<li><div class="project-member-identity"><strong><bdi>${escape(email)}</bdi></strong><span>${roleLabel(role)}${viaEmail ? ' · Email invitation' : ''}</span></div>
${canManageProjectRole(actorRole, role) ? `<form method="post" action="${path}">
<input type="hidden" name="email" value="${escape(email)}">
<button name="action" value="cancel" aria-label="Cancel invitation for ${escape(email)}">Cancel invitation</button></form>` : ''}</li>`;
}

function invitationLink(request, project) {
  const link = new URL(projectInvitationPath(project.id), request.url).href;
  return `<label class="project-invitation-link">Project link<input type="url" readonly value="${escape(link)}"></label>`;
}

function managementPage(request, roster, feedback, inviteInput) {
  const {project, role, members, invitations} = roster;
  const path = escape(projectMembersPath(project.id));
  const roles = ['reviewer','contributor','admin'].filter(target => canManageProjectRole(role,target));
  return page(request,'Project members',`
<p><bdi>${escape(project.name)}</bdi></p>
<section aria-labelledby="invite-heading"><h2 id="invite-heading">Invite a member</h2>
<form class="project-member-invite" method="post" action="${path}">
<label>Email address<input name="email" type="email" autocomplete="off" maxlength="254" required value="${escape(inviteInput?.email ?? '')}"></label>
<label>Role<select name="role" aria-describedby="invite-role-help" required>${roleOptions(roles, inviteInput?.role)}</select></label>
<p id="invite-role-help">Reviewers can open the private project and ask an assistant about the design.${roles.includes('admin') ? ' Contributors can edit the design. Admins can also manage reviewers.' : ''}</p>
${feedback ? `<div class="home-error" role="alert">${escape(feedback.error)}</div>` : ''}
<button class="home-primary" name="action" value="invite">Create invitation</button></form></section>
<section aria-labelledby="members-heading"><h2 id="members-heading">Current members</h2>
<ul class="project-member-list">${members.map(member => memberRow(member, role, roles, path)).join('')}</ul></section>
<section aria-labelledby="pending-heading"><h2 id="pending-heading">Pending invitations</h2>
${invitations.length ? `<ul class="project-member-list">${invitations.map(invite => invitationRow(invite, role, path)).join('')}</ul>
${invitations.some(invite => !invite.viaEmail) ? '<p>Send this link to people you invited manually.</p>'+invitationLink(request, project) : ''}` : '<p>No pending invitations.</p>'}</section>
<a class="home-secondary" href="${escape(homePath(project))}">Back to project</a>`, feedback?.status);
}

function invitationCreated(request, {project, invitation}) {
  return page(request,'Invitation ready',`
<p>Send this project link to <strong><bdi>${escape(invitation.email)}</bdi></strong>. They can open it with the Google account for that email address.</p>
${invitationLink(request, project)}
<a class="home-secondary" href="${escape(projectMembersPath(project.id))}">Back to project members</a>`,201);
}

const actionFields = {invite:['email','role'], cancel:['email'], update:['subject','role'], remove:['subject']};

async function readAction(request, projectId) {
  if (request.headers.get('Content-Type')?.split(';')[0] !== 'application/x-www-form-urlencoded') return null;
  const body = await readOAuthBody(request);
  if (!body) return null;
  const fields = new URLSearchParams(await body.text());
  const action = fields.get('action');
  if (!Object.hasOwn(actionFields, action)) return null;
  const keys = actionFields[action];
  if (fields.size !== keys.length + 1 || !keys.every(key => fields.getAll(key).length === 1)) return null;
  return {action,input:{...Object.fromEntries(keys.map(key => [key,fields.get(key)])),projectId}};
}

export async function routeProjectMembers(request, directory, current, credential) {
  const {pathname, origin, searchParams, search} = new URL(request.url);
  const projectId = searchParams.get('projectId');
  const post = request.method === 'POST';
  const unavailable = (status = 404, message = 'Return to your project and open its member settings.') =>
    page(request,'Project members unavailable',`<p>${message}</p><a class="home-secondary" href="/">Return home</a>`,status);
  if (!post && !['GET','HEAD'].includes(request.method))
    return new Response(null,{status:405,headers:{...headers,Allow:'GET, HEAD, POST'}});
  if (searchParams.size !== 1 || !/^[\w-]{1,128}$/.test(projectId ?? '')) return unavailable();
  if (post && (!current || request.headers.get('Origin') !== origin)) return unavailable(403);
  if (!current) return new Response(null,{status:303,headers:{...headers,Location:signInPath(pathname+search)}});

  try {
    const authorized = await credential();
    let feedback, inviteInput;
    if (post) {
      const update = await readAction(request, projectId);
      if (!update) {
        feedback = {status:400,error:'Use the project members form to make changes.'};
      } else {
        const {action, input} = update;
        const result = await directory.changeProjectMember(current.subject, action, input, authorized);
        if (action === 'invite' && result?.invitation) return invitationCreated(request, result);
        if (result?.project) return new Response(null,{status:303,headers:{...headers,Location:projectMembersPath(projectId)}});
        if (![400,409].includes(result?.status)) return result?.status === 503 ? unavailable(503,'Try again later.') : unavailable();
        feedback = result;
        if (action === 'invite') inviteInput = input;
      }
    }
    const roster = await directory.projectMembers(current.subject, projectId, authorized);
    if (roster?.status === 503) return unavailable(503,'Try again later.');
    return roster?.project ? managementPage(request, roster, feedback, inviteInput) : unavailable();
  } catch {
    // A directory can be independently deployed and may not support this route yet.
    return unavailable(503,'Try again later.');
  }
}
