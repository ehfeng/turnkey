import {addDialogShortcut} from '../preview/keyboard-hints.mjs';
import {canManageProjectRole, projectMemberRole} from '../shared/project-members.mjs';
import {escapeHtml as escape} from '../shared/html.mjs';
import {normalizeSavedView} from '../shared/saved-view.mjs';

const roles = {reviewer:'Can view', contributor:'Can edit', admin:'Admin', owner:'Owner'};
const roleName = role => roles[projectMemberRole(role)];

function rolePicker(label, selected = 'reviewer') {
  const choices = selected === 'admin' ? ['reviewer','contributor','admin'] : ['reviewer','contributor'];
  return `<select name="role" aria-label="${escape(label)}">${choices.map(role =>
    `<option value="${role}"${role === selected ? ' selected' : ''}>${roles[role]}</option>`).join('')}</select>`;
}

function viewLabel(view, name) {
  const scope = view.scope === 'house' || !view.scope ? 'Whole house' : view.scope.split('/').at(-1);
  return (name || scope) + ' · Rev ' + view.revisionId.replace(/^(?:sha256:)?([a-f0-9]{8})[a-f0-9-]{24,}$/i,'$1');
}

function group(title, rows, name, open) {
  if (!rows.length) return '';
  return `<details data-group="${name}"${open ? ' open' : ''}><summary>${title} <span>${rows.length}</span></summary>
    <ul>${rows.map(row => '<li>'+row+'</li>').join('')}</ul></details>`;
}

function management(data, open, target) {
  const {emailEnabled,verified,verifyUrl,requests=[],members=[],invitations=[],shares=[]} = data;
  const enabled = verified && emailEnabled;
  const enroll = !emailEnabled ? 'Email invitations and access requests are unavailable on this server.'
    : `Verify your email to invite people and receive access requests.
      ${verifyUrl ? `<a href="${escape(verifyUrl)}">Verify email</a>` : ''}`;
  const invite = enabled ? `<form class="share-invite">
    <label for="share-address">Invite by email</label>
    <input id="share-address" name="email" type="email" placeholder="name@example.com" required maxlength="254" autocomplete="off">
    ${rolePicker('Invitation access')}<button class="share-primary" name="invite">Send invite</button>
    <p>Invited people can open the whole project, starting at this view.</p></form>` : `<p class="share-enroll">${enroll}</p>`;
  const pending = requests.map(({requestId,email,note},i) => `
    <form data-index="${i}"${requestId === target ? ' class="share-target"' : ''}>
      <div><bdi>${escape(email)}</bdi>${note ? `<p>${escape(note)}</p>` : ''}</div>
      ${rolePicker('Access for '+email)}
      <button name="approve" class="share-primary">Approve</button>
      <button name="decline">Decline</button>
    </form>`);
  const invites = invitations.map(({email,role,shareId},i) => `
    <form data-index="${i}">
      <div><bdi>${escape(email)}</bdi><p>${roleName(role)}</p></div>
      ${shareId && enabled ? '<button name="resend">Resend</button>' : ''}
      <button name="cancel" class="share-danger">Revoke</button>
    </form>`);
  const people = members.map(({displayName,email,subject,role},i) => {
    const name = displayName || email || subject;
    return `<form data-index="${i}">
      <div><bdi>${escape(name)}</bdi>${email && email !== name ? `<p>${escape(email)}</p>` : ''}</div>
      ${canManageProjectRole(data.role,role)
        ? rolePicker('Role for '+name, projectMemberRole(role)) +
          '<button name="update">Save</button><button name="remove" class="share-danger">Remove</button>'
        : `<span>${roleName(role)}</span>`}
    </form>`;
  });
  const published = shares.flatMap(({publicId,view},i) => !publicId ? [] : [`
    <form data-index="${i}">
      <div><a target="_blank" rel="noreferrer" href="/s/${encodeURIComponent(publicId)}">${escape(viewLabel(view))}</a></div>
      <button name="copyPublic">Copy link</button>
      <button name="unpublish" class="share-danger">Revoke</button>
    </form>`]);
  return group('Access requests',pending,'requests',true) + invite +
    group('Pending invitations',invites,'invitations',open.has('invitations')) +
    group('Project members',people,'members',open.has('members')) +
    group('Public images',published,'images',open.has('images'));
}

export function mountShareDialog({trigger,readView,projectId,requestId,capture}) {
  if (!trigger) return;
  trigger.innerHTML = `<svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
    <path d="M12 15V3m-5 5 5-5 5 5M5 11H4v10h16V11h-1"/></svg><span>Share</span>`;
  trigger.setAttribute('aria-label','Share');
  trigger.hidden = false;
  trigger.addEventListener('click', () => open());
  if (requestId) open(requestId);

  async function api(action, fields = {}) {
    const response = await fetch('/api/sharing', {method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({projectId,action,...fields})});
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) throw Error(data?.error?.message || data?.error || 'Sharing is unavailable. Please try again.');
    return data;
  }

  function open(target) {
    // A native close event can trail the next click by a frame.
    document.querySelector('.share-dialog:not([open])')?.remove();
    const dialog = document.createElement('dialog');
    dialog.className = 'share-dialog';
    dialog.setAttribute('aria-labelledby','share-title');
    dialog.innerHTML = `<header><div><h2 id="share-title" tabindex="-1" autofocus>Share</h2><p></p></div>
      <button type="button" aria-label="Close sharing">×</button></header>
      <div class="share-body">
        <form class="share-link" hidden>
          <div><select name="audience" aria-label="Link access"><option value="private">People with access</option></select><p></p></div>
          <button class="share-primary" name="copy">Copy link</button>
        </form>
        <div class="share-manage"></div>
      </div>
      <footer><p role="status"></p><p role="alert"></p>
        <input aria-label="Link to copy" readonly hidden></footer>`;
    const close = dialog.querySelector('header button'), body = dialog.querySelector('.share-body');
    const link = dialog.querySelector('.share-link'), audience = link.elements.audience;
    const manage = dialog.querySelector('.share-manage'), status = dialog.querySelector('[role=status]');
    const error = dialog.querySelector('[role=alert]'), fallback = dialog.querySelector('footer input');
    addDialogShortcut(dialog,close,'share.close');
    close.addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => dialog.remove(), {once:true});
    document.body.append(dialog);
    dialog.showModal();

    let data, view, shareId, publicId;
    const sameView = other => JSON.stringify(normalizeSavedView(other)) === JSON.stringify(view);
    function describe() {
      const anyone = audience.value === 'anyone';
      link.querySelector('p').textContent = anyone
        ? 'Anyone with this link can see a still image of this view. The project model stays private.'
        : publicId ? 'Only members can use this link. The public image stays available until you revoke it below.'
        : 'Project members open this revision at the same camera angle.';
      link.elements.copy.textContent = anyone && !publicId ? 'Create public link' : 'Copy link';
      fallback.hidden = true;
      status.textContent = error.textContent = '';
    }
    audience.addEventListener('change',describe);
    async function refresh() {
      data = await api('list');
      const openGroups = new Set([...manage.querySelectorAll('details[open]')].map(d=>d.dataset.group));
      const email = manage.querySelector('[name=email]')?.value;
      const role = manage.querySelector('.share-invite [name=role]')?.value;
      manage.innerHTML = data.role === 'owner' ? management(data, openGroups, target) : '';
      if (email && manage.querySelector('.share-invite')) {
        manage.querySelector('[name=email]').value = email;
        manage.querySelector('.share-invite [name=role]').value = role;
      }
      if (data.role === 'owner' && capture && audience.length === 1) audience.add(new Option('Anyone with the link','anyone'));
      if (data.role !== 'owner') audience.remove(1);
      const existing = data.shares?.find(row => sameView(row.view));
      shareId = existing?.shareId ?? shareId;
      if (publicId && !existing?.publicId) audience.value = 'private';
      publicId = existing?.publicId;
      describe();
    }

    async function copy(id) {
      if (!dialog.open) return;
      if (!id) throw Error('This link is no longer available.');
      const url = new URL('/s/'+encodeURIComponent(id),location.origin).href;
      try {
        await navigator.clipboard.writeText(url);
        return 'Link copied.';
      } catch {
        fallback.value = url;
        fallback.hidden = false;
        fallback.select();
        return 'Select and copy this link.';
      }
    }
    async function act(form, action) {
      const i = form.dataset.index, role = form.elements.role?.value;
      const {members,requests,invitations,shares} = data;
      if (action === 'copyPublic') return copy(shares[i].publicId);
      if (action === 'copy' || action === 'invite') {
        if (!shareId) ({shareId,publicId} = await api('create',{view}));
        if (!dialog.open) return;
        if (action === 'copy') {
          if (audience.value !== 'anyone') return copy(shareId);
          if (!publicId) {
            const image = await capture();
            if (!dialog.open) return;
            if (!sameView(readView())) throw Error('The view changed. Close sharing and reopen it for the new view.');
            ({publicId} = await api('publish',{shareId,image}));
            await refresh();
          }
          return copy(publicId);
        }
        await api('invite',{shareId,email:form.elements.email.value.trim(),role});
        form.reset();
      } else if (action === 'approve' || action === 'decline') {
        await api('decide',{requestId:requests[i].requestId,decision:action,...(action === 'approve' && {role})});
      } else if (action === 'resend' || action === 'cancel') {
        await api(action,{email:invitations[i].email});
      } else if (action === 'unpublish') {
        await api(action,{shareId:shares[i].shareId});
      } else if (action === 'update' || action === 'remove') {
        await api(action,{subject:members[i].subject,...(action === 'update' && {role})});
      } else return;
      await refresh();
      return {invite:'Invitation queued.',approve:'Access granted.',decline:'Request declined.',resend:'Invitation queued.',
        cancel:'Invitation revoked.',unpublish:'Public link revoked.',remove:'Project access removed.',update:'Access updated.'}[action];
    }
    async function run(task) {
      if (body.inert) return;
      const focused = document.activeElement;
      const group = focused.closest('details')?.dataset.group;
      body.inert = true;
      fallback.hidden = true;
      status.textContent = 'Please wait…';
      error.textContent = '';
      try { status.textContent = await task() || ''; }
      catch (e) { error.textContent = e.message; status.textContent = ''; }
      finally {
        body.inert = false;
        if (dialog.open && fallback.hidden) {
          const next = focused.isConnected ? focused : manage.querySelector(`details[data-group="${group}"] summary`) ||
            manage.querySelector('[name=email]') || close;
          next.focus({preventScroll:true});
        }
      }
    }
    dialog.addEventListener('submit', event => {
      event.preventDefault();
      if (event.submitter) run(() => act(event.target,event.submitter.name));
    });
    run(async () => {
      view = normalizeSavedView(readView());
      if (!view) throw Error('This view cannot be shared. Try a different room.');
      await refresh();
      dialog.querySelector('h2').textContent = 'Share '+data.project.name;
      const room = document.querySelector('#review-location')?.textContent;
      dialog.querySelector('header p').textContent = viewLabel(view, room);
      link.hidden = false;
      if (target) {
        const request = manage.querySelector('.share-target');
        if (!request) return 'This request is no longer pending.';
        request.scrollIntoView({block:'nearest'});
      }
    });
  }
}
