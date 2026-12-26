import {normalizeSavedView} from '../shared/saved-view.mjs';
import {projectMemberRole} from '../shared/project-members.mjs';
import {createShareEmail} from './share-email.mjs';

// Invitations sent by email are separate from legacy automatic sign-in
// invitations. A Google login alone must never consume a saved-view invite.
export function createShareDirectory({run, first, transaction, now, fail, inviteAddress,
  projectById, membership, projectMembers, addMember, env, storage}) {
  const mail = transaction(() => {
    run('CREATE TABLE IF NOT EXISTS share_contacts (subject TEXT PRIMARY KEY, email TEXT NOT NULL, hash TEXT NOT NULL)');
    run('CREATE UNIQUE INDEX IF NOT EXISTS share_contact_hash ON share_contacts(hash)');
    run(`CREATE TABLE IF NOT EXISTS share_views (
      id TEXT PRIMARY KEY, home TEXT NOT NULL, view TEXT NOT NULL, public_id TEXT UNIQUE, image TEXT,
      UNIQUE(home,view))`);
    run('CREATE TABLE IF NOT EXISTS share_creation_limits (subject TEXT PRIMARY KEY, started INTEGER NOT NULL, count INTEGER NOT NULL)');
    run('CREATE INDEX IF NOT EXISTS active_public_views ON share_views(home) WHERE public_id IS NOT NULL');
    run(`CREATE TABLE IF NOT EXISTS share_invitations (
      home TEXT NOT NULL, email_hash TEXT NOT NULL, email TEXT NOT NULL, role TEXT NOT NULL,
      share TEXT NOT NULL, inviter TEXT NOT NULL, PRIMARY KEY(home,email_hash))`);
    run(`CREATE TABLE IF NOT EXISTS share_requests (
      id TEXT PRIMARY KEY, home TEXT NOT NULL, subject TEXT NOT NULL, share TEXT NOT NULL,
      note TEXT NOT NULL, state TEXT NOT NULL, UNIQUE(home,subject))`);
    return createShareEmail({run,first,env,storage,now});
  });

  const contact = subject => subject && first('SELECT email, hash FROM share_contacts WHERE subject=?',subject);
  function verifyContact(subject,email,hash) {
    // A changed or reassigned address cannot inherit the former identity's
    // pending requests, or leave approval links in another person's inbox.
    const valid = email && hash && email.length <= 254 && /^[^\s@<>\x00-\x1f\x7f]+@[^\s@<>\x00-\x1f\x7f]+$/.test(email);
    const previous = contact(subject);
    if (previous && (!valid || previous.hash !== hash)) forgetContact(subject);
    if (!valid) return;
    const former = first('SELECT subject FROM share_contacts WHERE hash=? AND subject<>?',hash,subject);
    if (former) forgetContact(former.subject);
    run('INSERT OR REPLACE INTO share_contacts VALUES(?,?,?)',subject,email,hash);
  }
  const invitation = (home,hash) => first(`SELECT i.role,i.share FROM share_invitations i
    JOIN home_members m ON i.home=m.home AND i.inviter=m.subject AND m.role='owner'
    WHERE i.home=? AND i.email_hash=?`,home,hash);
  function cancel(home,hash) {
    run('DELETE FROM share_invitations WHERE home=? AND email_hash=?',home,hash);
    run("DELETE FROM share_outbox WHERE home=? AND kind='invite' AND ref=?",home,hash);
  }
  function forgetMember(subject,home) {
    for (const row of [...run('SELECT email_hash FROM share_invitations WHERE home=? AND inviter=?',home,subject)])
      cancel(home,row.email_hash);
    run("DELETE FROM share_outbox WHERE kind<>'invite' AND ref IN (SELECT id FROM share_requests WHERE subject=? AND home=?)",subject,home);
    run('DELETE FROM share_requests WHERE subject=? AND home=?',subject,home);
  }
  function forgetContact(subject) {
    for (const {home,email_hash} of [...run('SELECT home,email_hash FROM share_invitations WHERE inviter=? OR email_hash=?',subject,contact(subject)?.hash ?? null)])
      cancel(home,email_hash);
    run("DELETE FROM share_outbox WHERE kind<>'invite' AND ref IN (SELECT id FROM share_requests WHERE subject=?)",subject);
    run('DELETE FROM share_requests WHERE subject=?',subject);
    run('DELETE FROM share_contacts WHERE subject=?',subject);
  }
  function forgetAccount(subject) {
    forgetContact(subject);
    run('DELETE FROM share_limits WHERE subject=?',subject);
    run('DELETE FROM share_creation_limits WHERE subject=?',subject);
  }
  function forgetHome(home) {
    for (const table of ['share_views','share_invitations','share_requests','share_outbox'])
      run('DELETE FROM '+table+' WHERE home=?',home);
  }
  function roleCheck(role) {
    if (!['reviewer','contributor'].includes(role))
      fail(400,'invalid_role','Choose Can view or Can edit.');
  }
  function unavailable() { fail(404,'unavailable','This shared view is unavailable.'); }

  // Neither a stale decision nor an invitation may overwrite current roles.
  function grant(subject,home,role,{hash,email}) {
    if (membership(subject,home)) fail(409,'already_member','This person already has access.');
    addMember(subject,home,role);
    cancel(home,hash);
    run('UPDATE home_invitations SET claimed=1 WHERE home=? AND email_hash=?',home,hash);
    run('INSERT OR REPLACE INTO home_invitation_contacts(email_hash,home,email,subject) VALUES(?,?,?,?)',hash,home,email,subject);
    run(`DELETE FROM share_outbox WHERE home=? AND kind='pending' AND ref IN
      (SELECT id FROM share_requests WHERE home=? AND subject=?)`,home,home,subject);
    run("UPDATE share_requests SET state='approved',note='' WHERE home=? AND subject=?",home,subject);
  }

  function enter(subject,action,{shareId,note=''},identity) {
    if (typeof shareId !== 'string') unavailable();
    const row = first('SELECT id,home,view,public_id FROM share_views WHERE id=? OR public_id=?',shareId,shareId);
    const project = row && projectById(row.home);
    if (!project) unavailable();
    if (row.public_id === shareId) {
      if (action !== 'resolve') unavailable();
      // Public grants reveal only an owner's rendered still, never the
      // project identifier, private URL, camera metadata, or source geometry.
      return {role:'public',image:first('SELECT image FROM share_views WHERE id=?',row.id).image};
    }
    const home = row.home;
    const role = subject && projectMemberRole(membership(subject,home)?.role);
    if (role) {
      if (action !== 'resolve') fail(409,'already_member','You already have access.');
      return {project,role,shareId,view:JSON.parse(row.view)};
    }
    const invite = identity && invitation(home,identity.hash);
    const request = subject && first('SELECT state FROM share_requests WHERE subject=? AND home=?',subject,home);
    if (action === 'resolve') {
      const access = invite?.share === shareId ? 'invited' :
        ['pending','declined'].includes(request?.state) ? request.state : 'restricted';
      return {access,verified:Boolean(identity),emailEnabled:mail.enabled(),
        ...(access==='invited' && {invitationRole:invite.role})};
    }
    if (!identity) fail(403,'verification_required','Sign in again with your verified Google email.');
    if (action === 'accept') {
      if (invite?.share !== shareId) unavailable();
      grant(subject,home,invite.role,identity);
      return {ok:true};
    }
    if (typeof note !== 'string' || note.length > 1000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(note))
      fail(400,'invalid_note','Enter up to 1,000 characters.');
    if (request?.state === 'pending') return {ok:true};
    if (request?.state === 'declined') fail(409,'declined','Your request was declined.');
    if (invite?.share === shareId) fail(409,'invited','Accept your invitation to continue.');
    if (!first(`SELECT 1 FROM home_members m JOIN share_contacts c ON c.subject=m.subject
      WHERE m.home=? AND m.role='owner' LIMIT 1`,home))
      fail(409,'owner_contact_required','The owner needs to enable email notifications.');
    const id = crypto.randomUUID();
    run("INSERT OR REPLACE INTO share_requests VALUES(?,?,?,?,?,'pending')",id,home,subject,shareId,note.trim());
    mail.queue(subject,home,'pending',id);
    return {ok:true};
  }

  function manage(subject,action,input,address,identity) {
    const {projectId:home, shareId, role} = input;
    if (typeof home !== 'string') unavailable();
    const actor = projectMemberRole(membership(subject,home)?.role);
    if (!actor) unavailable();
    const project = projectById(home);
    if (action === 'create') {
      const view = JSON.stringify(input.view);
      const row = first('SELECT id,public_id FROM share_views WHERE home=? AND view=?',home,view);
      if (row) return {shareId:row.id,...(actor==='owner' && row.public_id && {publicId:row.public_id})};
      const at = now();
      run('DELETE FROM share_creation_limits WHERE started<=?',at-3600000);
      const {count} = first(`INSERT INTO share_creation_limits VALUES (?,?,1)
        ON CONFLICT(subject) DO UPDATE SET count=count+1 RETURNING count`,subject,at);
      if (count > 120) fail(429,'rate_limited','Too many new views. Try again later.');
      const id = crypto.randomUUID();
      run('INSERT INTO share_views(id,home,view) VALUES(?,?,?)',id,home,view);
      return {shareId:id};
    }
    if (action === 'list') {
      const result = {project,role:actor,emailEnabled:mail.enabled(),verified:Boolean(identity)};
      if (actor !== 'owner') return result;
      const {members,invitations} = projectMembers(subject,home);
      const requests = [...run(`SELECT r.id AS requestId,r.share AS shareId,c.email,r.note
        FROM share_requests r JOIN share_contacts c ON c.subject=r.subject
        WHERE r.home=? AND r.state='pending' ORDER BY r.rowid`,home)];
      // Always return every revocable link, even after many private shares.
      const shares = [...run(`SELECT id,view,public_id FROM share_views WHERE home=? AND
        (public_id IS NOT NULL OR rowid IN (SELECT rowid FROM share_views WHERE home=? ORDER BY rowid DESC LIMIT 100))
        ORDER BY rowid DESC`,home,home)]
        .map(row => ({shareId:row.id,view:JSON.parse(row.view),...(row.public_id && {publicId:row.public_id})}));
      return {...result,members,invitations,requests,shares};
    }
    if (actor !== 'owner') fail(403,'owner_required','Only owners can manage sharing.');
    if (['publish','unpublish','invite'].includes(action) &&
        (typeof shareId !== 'string' || !first('SELECT 1 FROM share_views WHERE id=? AND home=?',shareId,home))) unavailable();
    if (action === 'publish') {
      const {image} = input;
      if (typeof image !== 'string' || image.length > 800000 ||
          !/^data:image\/jpeg;base64,\/9j\/[a-zA-Z0-9+/]+={0,2}$/.test(image))
        fail(400,'invalid_image','Supply a JPEG of the saved view.');
      const existing = first('SELECT public_id FROM share_views WHERE id=?',shareId);
      if (existing.public_id) return {shareId,publicId:existing.public_id};
      if (first('SELECT COUNT(*) AS total FROM share_views WHERE home=? AND public_id IS NOT NULL',home).total >= 20)
        fail(409,'image_limit','Revoke a public image before publishing another. Each project can have 20.');
      const row = first(`UPDATE share_views SET public_id=?, image=?
        WHERE id=? RETURNING public_id`,crypto.randomUUID(),image,shareId);
      return {shareId,publicId:row.public_id};
    }
    if (action === 'unpublish') {
      run('UPDATE share_views SET public_id=NULL,image=NULL WHERE id=?',shareId);
      return {shareId};
    }
    if (address) {
      const {address:email,hash} = address;
      const prior = invitation(home,hash);
      if (action === 'cancel') {
        cancel(home,hash);
        return {ok:true};
      }
      if (!identity) fail(403,'verification_required','Sign in again to verify your email address.');
      if (action === 'resend') {
        if (!prior) unavailable();
      } else {
        roleCheck(role);
        if (first(`SELECT 1 FROM share_contacts c JOIN home_members m ON m.subject=c.subject WHERE m.home=? AND c.hash=?
          UNION ALL SELECT 1 FROM home_invitation_contacts WHERE home=? AND email_hash=? AND subject IS NOT NULL`,home,hash,home,hash))
          fail(409,'already_member','That account already has access.');
        if (first('SELECT 1 FROM home_invitations WHERE home=? AND email_hash=? AND claimed=0',home,hash))
          fail(409,'pending_invitation','Cancel the existing project invitation first.');
        if (prior?.share === shareId && prior.role === role) return {ok:true};
        run('INSERT OR REPLACE INTO share_invitations VALUES(?,?,?,?,?,?)',home,hash,email,role,shareId,subject);
      }
      mail.queue(subject,home,'invite',hash);
      return {ok:true};
    }
    if (action === 'decide') {
      const {requestId,decision} = input;
      if (typeof requestId !== 'string' || !['approve','decline'].includes(decision))
        fail(400,'invalid_decision','Choose approve or decline.');
      const request = first(`SELECT subject FROM share_requests WHERE id=? AND home=? AND state='pending'`,requestId,home);
      if (!request) unavailable();
      const requester = contact(request.subject);
      if (!requester) unavailable();
      const approved = decision === 'approve';
      if (approved) {
        roleCheck(role);
        grant(request.subject,home,role,requester);
      } else {
        run("DELETE FROM share_outbox WHERE kind='pending' AND ref=?",requestId);
        run("UPDATE share_requests SET state='declined',note='' WHERE id=?",requestId);
      }
      mail.queue(subject,home,approved?'approved':'declined',requestId);
      return {ok:true};
    }
    fail(400,'invalid_action','Choose a sharing action.');
  }

  async function sharing(subject,action,input,{authorized,selection,session}) {
    const address = ['invite','resend','cancel'].includes(action) ? await inviteAddress(input.email) : null;
    if (action === 'create') {
      const {projectId} = input;
      if (typeof projectId !== 'string' || !authorized() || !membership(subject,projectId)) unavailable();
      const view = normalizeSavedView(input.view);
      if (!view) fail(400,'invalid_view','Supply a valid saved view.');
      const selected = await selection(projectId,view.revisionId);
      if (selected?.revisionId !== view.revisionId) unavailable();
      input = {projectId,view};
    }
    const result = transaction(() => {
      if (!authorized()) fail(403,'access_denied','Sign in to continue.');
      // Bind acceptance to the verified login on this browser. A different
      // session for the same subject cannot lend it a newly verified address.
      const identity = session ? first(`SELECT c.email,c.hash FROM share_contacts c
        JOIN share_session_emails s ON s.email_hash=c.hash WHERE c.subject=? AND s.session=?`,subject,session)
        : contact(subject);
      return ['resolve','request','accept'].includes(action) ? enter(subject,action,input,identity)
        : manage(subject,action,input,address,identity);
    });
    if (['invite','resend','request','decide'].includes(action)) await mail.schedule();
    return result;
  }
  return {sharing,verifyContact,forgetAccount,forgetHome,forgetMember,invitation,cancel,alarm:mail.alarm,emailEnabled:mail.enabled};
}
