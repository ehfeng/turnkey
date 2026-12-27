import {createWorkHistory} from './work-history.mjs';
import {createShareDirectory} from './share-directory.mjs';
import {suggestSlug, validSlug} from '../shared/project-slug.mjs';
import {isProjectRegion} from '../shared/project-region.mjs';
import {sha256Hex} from '../shared/digest.mjs';
import {isReviewerHomeId, isReviewerSubject} from '../shared/reviewer.mjs';
import {canManageProjectMembers, canManageProjectRole, isInvitableProjectRole, projectMemberRole} from '../shared/project-members.mjs';

function fail(status, code, message, suggestion) {
  throw Object.assign(new Error(message), {status, code, suggestion});
}

function checkSubject(subject) {
  if (typeof subject !== 'string' || !/^[\x21-\x7e]{1,255}$/.test(subject))
    fail(400, 'invalid_subject', 'Expected an account identifier.');
}

function checkRole(role) {
  if (role !== 'owner' && !isInvitableProjectRole(projectMemberRole(role)))
    fail(400, 'invalid_role', 'Expected an owner, admin, contributor or reviewer.');
}

function homeFields(input) {
  const name = typeof input?.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > 128 || /[\x00-\x1f\x7f]/.test(name))
    fail(400, 'invalid_name', 'Enter a home name of up to 128 characters.');
  const slug = typeof input.slug === 'string' ? input.slug.trim().toLowerCase() : '';
  return {name, slug};
}

function project(row) {
  if (!row) return null;
  return {id:row.id, name:row.name, slug:row.slug, publicBranches:JSON.parse(row.branches)};
}

// Preserve the original 0 (provisioning) and 1 (active) values across upgrades.
// Only an active row may grant access outside owner management operations.
const archived = 2, deleting = 3;
const deletionText = row => 'DELETE /' + row.slug;

async function claimDigest(subject, requestId) {
  const bytes = new TextEncoder().encode(JSON.stringify([subject, requestId]));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return btoa(String.fromCharCode(...new Uint8Array(hash)));
}

async function inviteAddress(email) {
  const address = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (address.length > 254 || !/^[^\s@<>\x00-\x1f\x7f]+@[^\s@<>\x00-\x1f\x7f]+\.[^\s@<>\x00-\x1f\x7f]+$/.test(address))
    fail(400, 'invalid_email', 'Enter the email address the recipient uses to sign in with Google.');
  return {address, hash:await sha256Hex(new TextEncoder().encode(address))};
}

// A pre-region directory checks the starter before opening a coordinator.
// Mark hinted claims while pending so even a full rollback cannot consume
// their first lookup without the hint. A blank home normally has no starter.
export const regionalStarter = starter => 'regional:' + (starter ?? '');

// Keep retention rules in the database so a rolled-back directory that only
// knows homes and home_claims still applies them in the same transaction.
function installRegionCleanup(run, first) {
  // Keep the 0.65 trigger intact across rollbacks. A 0.65 directory can
  // finish a pending signup or fallback claim without knowing these labels.
  run(`CREATE TRIGGER IF NOT EXISTS home_regions_clear_defaults AFTER UPDATE OF ready ON homes
    WHEN OLD.ready=0 AND NEW.ready<>0 BEGIN
      UPDATE home_regions SET region=NULL WHERE home=NEW.id AND placement IN ('signup','fallback');
    END`);
  const {installed} = first(`SELECT count(*) AS installed FROM sqlite_master WHERE type='trigger'
    AND name IN ('home_regions_activate','home_regions_forget','home_regions_purge')`);
  if (installed === 3) return;

  run(`CREATE TRIGGER IF NOT EXISTS home_regions_activate AFTER UPDATE OF ready ON homes
    WHEN OLD.ready=0 AND NEW.ready<>0 BEGIN
      UPDATE home_regions SET region=NULL WHERE home=NEW.id AND placement='automatic';
    END`);
  run(`CREATE TRIGGER IF NOT EXISTS home_regions_forget AFTER DELETE ON home_claims
    WHEN NOT EXISTS (SELECT 1 FROM home_claims WHERE home=OLD.home) BEGIN
      UPDATE home_regions SET region=NULL WHERE home=OLD.home AND region IS NOT NULL;
    END`);
  run(`CREATE TRIGGER IF NOT EXISTS home_regions_purge AFTER DELETE ON homes BEGIN
      DELETE FROM home_regions WHERE home=OLD.id;
    END`);

  // Repair pre-trigger rollbacks once. Keep the choice type for timings and
  // the original region while it can still be needed for a creation retry.
  run('DELETE FROM home_regions WHERE NOT EXISTS (SELECT 1 FROM homes WHERE id=home_regions.home)');
  run(`UPDATE home_regions SET region=NULL WHERE region IS NOT NULL AND (
    NOT EXISTS (SELECT 1 FROM home_claims WHERE home=home_regions.home) OR
    (placement='automatic' AND EXISTS (SELECT 1 FROM homes WHERE id=home_regions.home AND ready<>0)))`);
  run(`INSERT INTO home_starters(home, starter)
    SELECT h.id, ? || COALESCE(s.starter, '') FROM homes h JOIN home_regions r ON r.home=h.id
    LEFT JOIN home_starters s ON s.home=h.id WHERE h.ready=0 AND r.region IS NOT NULL
      AND (s.starter IS NULL OR s.starter NOT GLOB 'regional:*')
    ON CONFLICT(home) DO UPDATE SET starter=excluded.starter`, regionalStarter());
}

// One SQLite directory serializes claims for the whole host. The coordinator
// may be remote, so provisioning by stable ID must be safe to repeat.
export function createProjectDirectory({sql, transaction, provision, purge, cleanup, signupRegion, now = Date.now, env = {}, storage}) {
  const run = (query, ...args) => sql.exec(query, ...args);
  const first = (query, ...args) => [...run(query, ...args)][0];
  transaction(() => {
    run('CREATE TABLE IF NOT EXISTS homes (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, branches TEXT NOT NULL, ready INTEGER NOT NULL)');
    run('CREATE TABLE IF NOT EXISTS home_members (joined INTEGER PRIMARY KEY AUTOINCREMENT, subject TEXT NOT NULL, home TEXT NOT NULL, role TEXT NOT NULL, UNIQUE(subject, home))');
    run('CREATE INDEX IF NOT EXISTS home_members_role ON home_members(home, role)');
    run('CREATE TABLE IF NOT EXISTS home_invitations (email_hash TEXT NOT NULL, home TEXT NOT NULL, role TEXT NOT NULL, claimed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(email_hash, home))');
    run(`CREATE TABLE IF NOT EXISTS home_invitation_contacts (
      email_hash TEXT NOT NULL, home TEXT NOT NULL, email TEXT NOT NULL, subject TEXT,
      PRIMARY KEY(email_hash,home))`);
    run('CREATE INDEX IF NOT EXISTS home_invitation_subject ON home_invitation_contacts(subject,home)');
    run('CREATE TABLE IF NOT EXISTS home_preferences (subject TEXT PRIMARY KEY, home TEXT NOT NULL)');
    run('CREATE TABLE IF NOT EXISTS home_claims (subject TEXT NOT NULL, request TEXT NOT NULL, home TEXT NOT NULL, PRIMARY KEY(subject, request))');
    run('CREATE INDEX IF NOT EXISTS home_claim_owner ON home_claims(home, subject)');
    run('CREATE TABLE IF NOT EXISTS home_starters (home TEXT PRIMARY KEY, starter TEXT NOT NULL)');
    run('CREATE TABLE IF NOT EXISTS home_regions (home TEXT PRIMARY KEY, region TEXT, placement TEXT NOT NULL)');
    installRegionCleanup(run, first);
    run('CREATE TABLE IF NOT EXISTS managed_homes (home TEXT PRIMARY KEY)');
    run('CREATE TABLE IF NOT EXISTS home_originals (home TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL)');
    run('CREATE TABLE IF NOT EXISTS home_retired_slugs (slug TEXT PRIMARY KEY, home TEXT NOT NULL)');
    run('CREATE TABLE IF NOT EXISTS home_deletion_requests (home TEXT NOT NULL, subject TEXT NOT NULL, token TEXT NOT NULL, request TEXT NOT NULL, expires INTEGER NOT NULL, approved INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(home,subject))');
    run('CREATE TABLE IF NOT EXISTS deleted_homes (id TEXT PRIMARY KEY)');
    run('CREATE TABLE IF NOT EXISTS deleted_home_claims (digest TEXT PRIMARY KEY)');
  });

  const history = createWorkHistory({run,first,transaction,now,membership});
  const shares = createShareDirectory({run,first,transaction,now,fail,inviteAddress,projectById,
    membership,projectMembers,addMember,env,storage});

  function projectById(id) {
    return project(first('SELECT * FROM homes WHERE id=? AND ready=1', id));
  }
  // Only used to revoke previously issued credentials while access is suspended.
  function archivedProjectById(id) {
    return project(first('SELECT * FROM homes WHERE id=? AND ready=?', id, archived));
  }
  function projectBySlug(slug) {
    return project(first('SELECT * FROM homes WHERE slug=? AND ready=1', slug));
  }
  function membership(subject, id) {
    const row = first('SELECT role FROM home_members JOIN homes ON id=home WHERE subject=? AND home=? AND ready=1', subject, id);
    return row ? {subject, role:row.role} : null;
  }
  function homeMemberships(subject) {
    return [...run('SELECT id, name, slug, role FROM home_members JOIN homes ON home=id WHERE subject=? AND ready=1 ORDER BY joined', subject)];
  }
  function homes(subject) {
    return homeMemberships(subject).map(({id, name, slug}) => ({id, name, slug}));
  }
  function defaultHome(subject) {
    const row = first('SELECT home FROM home_preferences WHERE subject=?', subject);
    if (row && membership(subject, row.home)) return projectById(row.home);
    return project(first('SELECT homes.* FROM home_members JOIN homes ON home=id WHERE subject=? AND ready=1 ORDER BY joined LIMIT 1', subject));
  }
  function selectHome(subject, id) {
    return transaction(() => {
      if (!membership(subject, id)) fail(404, 'unavailable', 'Project unavailable.');
      remember(subject, id);
      return projectById(id);
    });
  }
  function remember(subject, id) {
    run('INSERT OR REPLACE INTO home_preferences VALUES (?, ?)', subject, id);
  }
  function addMember(subject, id, role = 'editor') {
    checkSubject(subject);
    checkRole(role);
    // A private operator repair can replace the last revoked owner without
    // reopening an archive or a partially deleted home. Never revive a claim.
    if (!projectById(id) && !(role === 'owner' && first(`SELECT 1 FROM homes WHERE id=? AND ready IN (?,?)
      AND NOT EXISTS (SELECT 1 FROM home_members WHERE home=id AND role='owner')`, id, archived, deleting)))
      fail(404, 'unavailable', 'Project unavailable.');
    if (role !== 'owner') {
      run('DELETE FROM home_deletion_requests WHERE home=? AND subject=?', id, subject);
      if (membership(subject,id)?.role === 'owner') {
        history.forgetMember(subject,id);
        shares.forgetMember(subject,id);
      }
    }
    run('INSERT INTO home_members(subject,home,role) VALUES (?,?,?) ON CONFLICT(subject,home) DO UPDATE SET role=excluded.role', subject, id, role);
  }
  function hasPendingInvitations() {
    return Boolean(first('SELECT 1 FROM home_invitations JOIN homes ON home=id WHERE claimed=0 AND ready=1 LIMIT 1'));
  }

  // Only a server-verified email digest may reach this internal method.
  // Keeping the consumed row prevents a second subject or a replayed import
  // from claiming the same invitation after a membership is revoked.
  function claimInvitations(subject, emailHash) {
    checkSubject(subject);
    transaction(() => {
      const claimed = [...run(`UPDATE home_invitations SET claimed=1 WHERE email_hash=? AND claimed=0
        AND home IN (SELECT id FROM homes WHERE ready=1) RETURNING home,role`, emailHash)];
      for (const {home, role} of claimed) {
        const joined = first(`INSERT INTO home_members(subject,home,role) VALUES (?,?,?)
          ON CONFLICT(subject,home) DO NOTHING RETURNING subject`, subject, home, role);
        if (joined) {
          shares.forgetMember(subject,home);
          run('UPDATE home_invitation_contacts SET subject=? WHERE email_hash=? AND home=?', subject, emailHash, home);
        }
        else run('DELETE FROM home_invitation_contacts WHERE email_hash=? AND home=?', emailHash, home);
      }
    });
  }

  function revoke(subject, id) {
    transaction(() => {
      run('DELETE FROM home_deletion_requests WHERE home=? AND subject=?', id, subject);
      removeMember(subject, id);
    });
  }

  function removeMember(subject, id) {
    history.forgetMember(subject,id);
    shares.forgetMember(subject,id);
    run('DELETE FROM home_members WHERE subject=? AND home=?', subject, id);
    run('DELETE FROM home_preferences WHERE subject=? AND home=?', subject, id);
    run('DELETE FROM home_invitation_contacts WHERE subject=? AND home=?', subject, id);
  }

  function memberManager(subject, id) {
    if (typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id))
      fail(400, 'invalid_arguments', 'Choose a project.');
    const actor = membership(subject, id);
    if (!actor || isReviewerSubject(subject)) fail(404, 'unavailable', 'Project unavailable.');
    if (!canManageProjectMembers(actor.role))
      fail(403, 'member_management_required', 'Only an owner or admin can manage project members.');
    return projectMemberRole(actor.role);
  }

  function projectMembers(subject, id) {
    const role = memberManager(subject, id);
    const members = [...run(`SELECT m.subject, m.role, (SELECT c.email FROM home_invitation_contacts c
      WHERE c.home=m.home AND c.subject=m.subject ORDER BY c.email LIMIT 1) AS email
      FROM home_members m WHERE m.home=? ORDER BY m.joined`, id)]
      .map(row => ({subject:row.subject,role:projectMemberRole(row.role),...(row.email && {email:row.email})}));
    const invitations = [...run(`SELECT c.email, i.role FROM home_invitations i
      JOIN home_invitation_contacts c USING(email_hash,home) WHERE i.home=? AND i.claimed=0 ORDER BY c.email`, id)].map(row => ({...row}));
    for (const {email,role:target,share} of run('SELECT email,role,share FROM share_invitations WHERE home=? ORDER BY email',id))
      invitations.push({email,role:target,viaEmail:true,...(role==='owner' && {shareId:share})});
    return {project:projectById(id),role,members,invitations};
  }

  async function changeProjectMember(subject, action, input, {stillAuthorized, legacyProjectId, canShare = () => true} = {}) {
    const {projectId:id, role, subject:target, email} = input ?? {};
    const address = ['invite','cancel'].includes(action) ? await inviteAddress(email) : null;
    return transaction(() => {
      if (!stillAuthorized?.()) fail(403, 'access_denied', 'Sign in with a connection that can manage project members.');
      const actorRole = memberManager(subject, id);
      const checkTarget = targetRole => {
        if (!canManageProjectRole(actorRole, targetRole))
          fail(403, 'role_forbidden', 'You do not have permission to manage that role.');
      };
      if (action === 'invite' || action === 'update') {
        if (!isInvitableProjectRole(role)) fail(400, 'invalid_role', 'Choose Admin, Contributor or Reviewer.');
        checkTarget(role);
      }
      const project = projectById(id);
      if (address) {
        const explicit = shares.invitation(id,address.hash);
        if (explicit) {
          if (!canShare()) fail(403,'reauthorization_required','Reconnect and approve project sharing.');
          checkTarget(explicit.role);
          if (action !== 'cancel') fail(409,'pending_invitation','Cancel the saved-view invitation first.');
          shares.cancel(id,address.hash);
          return {project};
        }
        const prior = first(`SELECT i.role, i.claimed, c.email, c.subject FROM home_invitations i
          LEFT JOIN home_invitation_contacts c USING(email_hash,home) WHERE i.email_hash=? AND i.home=?`, address.hash, id);
        if (prior && !prior.claimed) checkTarget(prior.role);
        if (action === 'cancel') {
          if (prior && !prior.claimed) {
            run('UPDATE home_invitations SET claimed=1 WHERE email_hash=? AND home=?', address.hash, id);
            run('DELETE FROM home_invitation_contacts WHERE email_hash=? AND home=?', address.hash, id);
          }
          return {project};
        }
        if (prior?.subject && membership(prior.subject, id))
          fail(409, 'already_member', 'That email address already has project access. Change the member’s role directly.');
        run(`INSERT INTO home_invitations(email_hash,home,role,claimed) VALUES (?,?,?,0)
          ON CONFLICT(email_hash,home) DO UPDATE SET role=excluded.role,claimed=0`, address.hash, id, role);
        run(`INSERT INTO home_invitation_contacts(email_hash,home,email,subject) VALUES (?,?,?,NULL)
          ON CONFLICT(email_hash,home) DO UPDATE SET email=excluded.email,subject=NULL`, address.hash, id, address.address);
        return {project,invitation:{email:address.address,role}};
      }
      if (action === 'update' || action === 'remove') {
        checkSubject(target);
        const member = membership(target, id);
        if (!member && action === 'remove') return {project};
        if (!member) fail(404, 'unavailable', 'Project member unavailable.');
        checkTarget(member.role);
        if (id === legacyProjectId && member.role === 'editor')
          fail(409, 'legacy_access', 'This member’s access is managed by the original project sign-in service.');
        if (action === 'remove') removeMember(target, id);
        else addMember(target, id, role);
        return {project};
      }
      fail(400, 'invalid_arguments', 'Choose a project member action.');
    });
  }

  function checkSlug(slug, name, id = '') {
    const taken = value => first(`SELECT 1 FROM homes WHERE slug=?
      UNION ALL SELECT 1 FROM home_retired_slugs WHERE slug=? AND home<>?`, value, value, id);
    if (validSlug(slug) && !taken(slug)) return;
    const base = suggestSlug(slug) || suggestSlug(name) || 'home';
    let suggestion = base;
    for (let n = 2; !validSlug(suggestion) || taken(suggestion); n++) {
      const suffix = '-' + n;
      suggestion = base.slice(0, 63 - suffix.length).replace(/-$/, '') + suffix;
    }
    if (!validSlug(slug)) fail(400, 'invalid_slug', 'Choose another project URL.', suggestion);
    fail(409, 'slug_unavailable', 'That project URL is taken.', suggestion);
  }

  // Operator-only registration links existing coordinator IDs without writing
  // project data. A repeated import cannot undo a later membership revocation.
  function registerHome(input) {
    const {name, slug} = homeFields(input);
    const {id, publicBranches = [], members = [], invitations = []} = input;
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id) ||
        !Array.isArray(publicBranches) || publicBranches.some(branch => typeof branch !== 'string' || !branch.trim()) ||
        !Array.isArray(members) || !Array.isArray(invitations)) fail(400, 'invalid_registration', 'Invalid project registration.');
    return transaction(() => {
      if (first('SELECT 1 FROM deleted_homes WHERE id=?', id))
        fail(409, 'registration_conflict', 'That project ID has been retired.');
      const existing = first('SELECT * FROM homes WHERE id=?', id);
      const branches = JSON.stringify(publicBranches);
      if (existing) {
        if (existing.ready !== 1 || existing.name !== name || existing.slug !== slug || existing.branches !== branches)
          fail(409, 'registration_conflict', 'Check the existing project registration.');
        return project(existing);
      }
      if (isReviewerHomeId(id)) fail(409, 'registration_conflict', 'That project ID is reserved.');
      checkSlug(slug, name);
      run('INSERT INTO homes VALUES (?,?,?,?,1)', id, name, slug, branches);
      for (const {subject, role} of members) addMember(subject, id, role);
      for (const {emailHash, role = 'editor'} of invitations) {
        if (typeof emailHash !== 'string' || !/^[a-f0-9]{64}$/.test(emailHash))
          fail(400, 'invalid_invitation', 'Expected a verified email address digest.');
        checkRole(role);
        run('INSERT INTO home_invitations(email_hash,home,role) VALUES (?,?,?)', emailHash, id, role);
      }
      return projectById(id);
    });
  }

  // Only a fresh reservation chooses a location. A retry (including one
  // from before regional placement) keeps the first lookup's exact hint.
  function placementFor(subject, region, automaticRegion) {
    if (region) return {hint:region, placement:'selected'};
    if (automaticRegion) return {hint:automaticRegion, placement:'automatic'};
    const signup = signupRegion?.(subject);
    if (isProjectRegion(signup)) return {hint:signup, placement:'signup'};
    // Cloudflare's closest hint for US West is Western North America.
    return {hint:'wnam', placement:'fallback'};
  }

  function claim(subject, {name, slug}, {requestId, region, automaticRegion}, starter) {
    // A blank-home retry must never activate a partially initialized copy.
    // Only the starter identity belongs here. Its assets live in the project.
    function retry({id, ready}) {
      const saved = first('SELECT region, placement FROM home_regions WHERE home=?', id);
      const expected = !ready && saved?.region ? regionalStarter(starter) : starter;
      const stored = first('SELECT starter FROM home_starters WHERE home=?', id)?.starter;
      // The initial region implementation could reserve an unmarked claim
      // during a rollback. Protect it before the next attempt leaves SQLite.
      if (stored === starter && stored !== expected)
        run('INSERT OR REPLACE INTO home_starters VALUES (?,?)', id, expected);
      else if (stored !== expected)
        fail(409, 'request_conflict', 'This request was already used for a different project.');
      // A retry from another network must reuse the first browser hint.
      // Only a deliberate region choice is part of the request identity.
      if ((saved?.placement === 'selected' ? saved.region : undefined) !== region)
        fail(409, 'request_conflict', 'Use the original home region to retry this project.');
      return saved?.region;
    }
    const previous = first(`SELECT homes.*, o.name AS originalName, o.slug AS originalSlug
      FROM home_claims c JOIN homes ON c.home=homes.id LEFT JOIN home_originals o ON o.home=homes.id
      WHERE c.subject=? AND c.request=?`, subject, requestId);
    if (previous) {
      if (previous.ready > 1) fail(404, 'unavailable', 'Project unavailable.');
      if ((previous.originalName ?? previous.name) !== name || (previous.originalSlug ?? previous.slug) !== slug)
        fail(409, 'request_conflict', 'This request was already used for a different project.');
      return {...previous, hint:retry(previous)};
    }
    // After a tab closes mid-provisioning the same account can recover the
    // pending claim with the original fields and a fresh request ID.
    const pending = first('SELECT homes.* FROM homes JOIN home_claims ON id=home WHERE slug=? AND name=? AND subject=? AND ready=0 LIMIT 1',
      slug, name, subject);
    const id = pending?.id ?? crypto.randomUUID();
    let hint;
    if (pending) hint = retry(pending);
    else {
      checkSlug(slug, name);
      run('INSERT INTO homes VALUES (?,?,?, ?,0)', id, name, slug, '[]');
      const choice = placementFor(subject, region, automaticRegion);
      hint = choice.hint;
      run('INSERT INTO home_starters VALUES (?,?)', id, regionalStarter(starter));
      run('INSERT INTO home_regions VALUES (?,?,?)', id, hint, choice.placement);
    }
    run('INSERT INTO home_claims VALUES (?,?,?)', subject, requestId, id);
    return {...first('SELECT * FROM homes WHERE id=?', id), hint};
  }

  async function createHome(subject, input, {select = true, stillAuthorized, starter} = {}) {
    checkSubject(subject);
    const fields = homeFields(input);
    const {requestId, region, automaticRegion} = input;
    if ((region !== undefined && !isProjectRegion(region)) ||
        (automaticRegion !== undefined && !isProjectRegion(automaticRegion)))
      fail(400, 'invalid_region', 'Choose an available home region.');
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(requestId))
      fail(400, 'invalid_request_id', 'A project request ID is required.');
    const digest = await claimDigest(subject, requestId);
    const row = transaction(() => {
      // A deletion can finish while we wait for the digest. After this point
      // the pending claim itself prevents account deletion during provisioning.
      if (stillAuthorized && !stillAuthorized()) fail(403, 'access_denied', 'Sign in to continue.');
      if (first('SELECT 1 FROM deleted_home_claims WHERE digest=?', digest))
        fail(409, 'request_conflict', 'This request has already been used.');
      return claim(subject, fields, {requestId, region, automaticRegion}, starter?.id);
    });
    if (!row.ready) {
      try {
        if (starter) await starter.provision(project(row), row.hint);
        else await provision(project(row), row.hint);
      } catch {
        fail(503, 'provision_failed', 'Could not finish creating your project. Try again.');
      }
    }
    return transaction(() => {
      // A delayed provisioning reply must never reactivate an archived or
      // deleting project that another invocation has already finalized.
      if (first('UPDATE homes SET ready=1 WHERE id=? AND ready=0 RETURNING id', row.id)) {
        if (row.hint) {
          if (starter) run('UPDATE home_starters SET starter=? WHERE home=?', starter.id, row.id);
          else run('DELETE FROM home_starters WHERE home=?', row.id);
        }
        addMember(subject, row.id, 'owner');
        if (select) remember(subject, row.id);
      }
      if (!membership(subject, row.id)) fail(404, 'unavailable', 'Project unavailable.');
      return projectById(row.id);
    });
  }

  // Only self-service projects were provisioned by this directory. An
  // operator registration may point at an entirely different storage service.
  const managed = '(EXISTS(SELECT 1 FROM home_claims c WHERE c.home=h.id) OR EXISTS(SELECT 1 FROM managed_homes s WHERE s.home=h.id))';
  const status = ready => ready === deleting ? 'deleting' : ready === archived ? 'archived' : ready === 0 ? 'pending' : 'active';
  function ownerHomes(subject) {
    const rows = run(`SELECT h.id, h.name, h.slug, h.ready, ${managed} AS managed
      FROM home_members m JOIN homes h ON h.id=m.home
      WHERE m.subject=? AND m.role='owner' AND h.ready<>0 ORDER BY m.joined`, subject);
    return [...rows].map(({id, name, slug, ready, managed}) => ({
      id, name, slug, managed:Boolean(managed),
      status:status(ready),
    }));
  }

  // Include archived and partially deleted homes. A provisioning claim has
  // no membership yet, so it must also be checked before removing the account.
  function accountImpact(subject, legacyProjectId) {
    checkSubject(subject);
    const rows = run(`SELECT h.id, h.name, h.slug, h.ready,
        m.role='owner' AND NOT EXISTS (SELECT 1 FROM home_members other
          WHERE other.home=h.id AND other.role='owner' AND other.subject<>m.subject) AS soleOwner
      FROM home_members m JOIN homes h ON h.id=m.home WHERE m.subject=?
      UNION SELECT h.id, h.name, h.slug, h.ready, 1 FROM home_claims c
        JOIN homes h ON h.id=c.home WHERE c.subject=? AND h.ready=0`, subject, subject);
    const blockers = [];
    let remainingSharedCount = 0;
    for (const {id, name, slug, ready, soleOwner} of rows) {
      // The original project's independent issuer cannot be revoked here.
      if (id === legacyProjectId) blockers.push({id, name, slug, status:status(ready), legacy:true});
      else if (soleOwner) blockers.push({id, name, slug, status:status(ready)});
      else remainingSharedCount++;
    }
    return {blockers, remainingSharedCount};
  }

  // Called only in the same synchronous transaction as the ownership check.
  // A co-owner must retain management rights when the creator leaves. Keep
  // only the fact this was a self-service home, never the creator's request.
  function forgetAccount(subject, legacyProjectId) {
    const impact = accountImpact(subject, legacyProjectId);
    if (impact.blockers.length) return impact;
    history.forgetAccount(subject);
    shares.forgetAccount(subject);
    run('INSERT OR IGNORE INTO managed_homes SELECT home FROM home_claims WHERE subject=?', subject);
    for (const table of ['home_members','home_preferences','home_deletion_requests','home_claims','home_invitation_contacts'])
      run('DELETE FROM '+table+' WHERE subject=?', subject);
    return impact;
  }

  function owned(subject, id, forDeletion = false) {
    checkSubject(subject);
    const row = first(`SELECT h.*, m.role, ${managed} AS managed
      FROM home_members m JOIN homes h ON h.id=m.home WHERE m.subject=? AND h.id=? AND h.ready<>0`, subject, id);
    if (!row) fail(404, 'unavailable', 'Project unavailable.');
    if (row.role !== 'owner') fail(403, 'owner_required', 'Only a home owner can do that.');
    if (forDeletion && (!row.managed || typeof purge !== 'function'))
      fail(409, 'unsupported_home', 'This home cannot be permanently deleted through the directory.');
    if (!forDeletion && row.ready === deleting)
      fail(409, 'deletion_pending', 'Permanent deletion is already underway.');
    return row;
  }

  function updateHome(subject, input) {
    const {projectId:id} = input;
    return transaction(() => {
      const row = owned(subject, id);
      if (!Object.hasOwn(input,'name') && !Object.hasOwn(input,'slug'))
        fail(400, 'invalid_arguments', 'Supply a new name or slug.');
      const {name, slug} = homeFields({name:row.name, slug:row.slug, ...input});
      if (name === row.name && slug === row.slug) return project(row);
      // Retries must compare with the original create payload after a rename,
      // including for homes created before this table was introduced.
      if (row.managed) run('INSERT OR IGNORE INTO home_originals VALUES (?,?,?)', id, row.name, row.slug);
      if (slug !== row.slug) {
        checkSlug(slug, name, id);
        // Never let a saved link silently start pointing at a different home.
        run('INSERT INTO home_retired_slugs VALUES (?,?)', row.slug, id);
        run('DELETE FROM home_retired_slugs WHERE slug=? AND home=?', slug, id);
      }
      run('UPDATE homes SET name=?, slug=? WHERE id=?', name, slug, id);
      run('DELETE FROM home_deletion_requests WHERE home=?', id);
      return project({...row,name,slug});
    });
  }

  function setStatus(subject, {projectId:id}, ready) {
    return transaction(() => {
      const row = owned(subject, id);
      if (row.ready !== ready) {
        if (ready === archived) history.archive(id);
        run('UPDATE homes SET ready=? WHERE id=?', ready, id);
        run('DELETE FROM home_deletion_requests WHERE home=?', id);
      }
      return project(row);
    });
  }
  const archiveHome = (subject, input) => setStatus(subject, input, archived);
  const restoreHome = (subject, input) => setStatus(subject, input, 1);

  function prepareHomeDeletion(subject, {projectId}) {
    return transaction(() => {
      const row = owned(subject, projectId, true);
      const confirmationToken = crypto.randomUUID(), requestId = crypto.randomUUID();
      const expires = now() + 10 * 60 * 1000;
      run('INSERT OR REPLACE INTO home_deletion_requests(home,subject,token,request,expires) VALUES (?,?,?,?,?)',
        projectId, subject, confirmationToken, requestId, expires);
      return {projectId, name:row.name, slug:row.slug, confirmationToken, requestId, expiresAt:new Date(expires).toISOString()};
    });
  }

  // Only the signed-in browser route can record a decision. Its URL never
  // contains the token used by the connector to execute the deletion.
  function reviewHomeDeletion(subject, {projectId, requestId}, decision, text) {
    return transaction(() => {
      const pending = first(`SELECT expires FROM home_deletion_requests
        WHERE home=? AND subject=? AND request=? AND approved=0 AND expires>?`, projectId, subject, requestId, now());
      if (!pending) fail(404, 'unavailable', 'This request is unavailable or has expired.');
      const row = owned(subject, projectId, true);
      const confirmationText = deletionText(row);
      if (decision === 'cancel') {
        run('DELETE FROM home_deletion_requests WHERE home=? AND subject=?', projectId, subject);
      } else if (decision === 'approve') {
        if (text !== confirmationText) fail(400, 'incorrect_text', 'The confirmation text did not match.');
        run('UPDATE home_deletion_requests SET approved=1 WHERE home=? AND subject=?', projectId, subject);
      } else if (decision !== undefined) fail(400, 'invalid_decision', 'Choose approve or cancel.');
      return {name:row.name, confirmationText, expiresAt:new Date(pending.expires).toISOString()};
    });
  }

  async function deleteHome(subject, {projectId, confirmationToken}) {
    // Persist the access barrier before crossing the coordinator binding.
    // On failure only a confirmed owner can resume the idempotent purge.
    transaction(() => {
      owned(subject, projectId, true);
      if (!first(`SELECT 1 FROM home_deletion_requests
        WHERE home=? AND subject=? AND token=? AND approved=1 AND expires>?`, projectId, subject, confirmationToken ?? null, now()))
        fail(409, 'confirmation_required', 'The owner must approve this request in Turnkey before it expires.');
      history.forgetHome(projectId);
      run('UPDATE homes SET ready=? WHERE id=?', deleting, projectId);
    });
    try {
      const claims = run('SELECT subject, request FROM home_claims WHERE home=?', projectId);
      const digests = await Promise.all([...claims].map(row => claimDigest(row.subject,row.request)));
      await purge(projectId);
      transaction(() => {
        if (first('SELECT 1 FROM deleted_homes WHERE id=?', projectId)) return;
        cleanup?.(projectId);
        shares.forgetHome(projectId);
        run('INSERT INTO deleted_homes VALUES (?)', projectId);
        for (const digest of digests) run('INSERT INTO deleted_home_claims VALUES (?)', digest);
        for (const table of ['home_members','home_preferences','home_invitations','home_invitation_contacts','home_claims','home_starters',
          'home_originals','home_retired_slugs','home_deletion_requests','managed_homes']) run('DELETE FROM '+table+' WHERE home=?', projectId);
        run('DELETE FROM homes WHERE id=?', projectId);
      });
    } catch {
      fail(503, 'purge_failed', 'Could not finish deletion. The home remains inaccessible. Retry the confirmed deletion.');
    }
    return {projectId, deleted:true};
  }

  return {projectById, archivedProjectById, projectBySlug, membership, homeMemberships, homes, defaultHome, selectHome,
    ownerHomes, updateHome, archiveHome, restoreHome, prepareHomeDeletion, reviewHomeDeletion, deleteHome,
    registerHome, hasPendingInvitations, claimInvitations, addMember, revoke, createHome, accountImpact, forgetAccount,
    projectMembers, changeProjectMember, shares, workHistory:history.workHistory};
}
