import {suggestSlug, validSlug} from '../shared/project-slug.mjs';

function fail(status, code, message, suggestion) {
  throw Object.assign(new Error(message), {status, code, suggestion});
}

function checkSubject(subject) {
  if (typeof subject !== 'string' || !/^[\x21-\x7e]{1,255}$/.test(subject))
    fail(400, 'invalid_subject', 'Expected an account identifier.');
}

function checkRole(role) {
  if (!['owner', 'editor'].includes(role)) fail(400, 'invalid_role', 'Expected an owner or editor.');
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

// One SQLite directory serializes claims for the whole host. The coordinator
// may be remote, so provisioning by stable ID must be safe to repeat.
export function createProjectDirectory({sql, transaction, provision}) {
  const run = (query, ...args) => sql.exec(query, ...args);
  const first = (query, ...args) => [...run(query, ...args)][0];
  transaction(() => {
    run('CREATE TABLE IF NOT EXISTS homes (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, branches TEXT NOT NULL, ready INTEGER NOT NULL)');
    run('CREATE TABLE IF NOT EXISTS home_members (joined INTEGER PRIMARY KEY AUTOINCREMENT, subject TEXT NOT NULL, home TEXT NOT NULL, role TEXT NOT NULL, UNIQUE(subject, home))');
    run('CREATE TABLE IF NOT EXISTS home_invitations (email_hash TEXT NOT NULL, home TEXT NOT NULL, role TEXT NOT NULL, claimed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(email_hash, home))');
    run('CREATE TABLE IF NOT EXISTS home_preferences (subject TEXT PRIMARY KEY, home TEXT NOT NULL)');
    run('CREATE TABLE IF NOT EXISTS home_claims (subject TEXT NOT NULL, request TEXT NOT NULL, home TEXT NOT NULL, PRIMARY KEY(subject, request))');
    run('CREATE INDEX IF NOT EXISTS home_claim_owner ON home_claims(home, subject)');
  });

  function projectById(id) {
    return project(first('SELECT * FROM homes WHERE id=? AND ready=1', id));
  }
  function projectBySlug(slug) {
    return project(first('SELECT * FROM homes WHERE slug=? AND ready=1', slug));
  }
  function membership(subject, id) {
    const row = first('SELECT role FROM home_members WHERE subject=? AND home=?', subject, id);
    return row ? {subject, role:row.role} : null;
  }
  function homes(subject) {
    const rows = run('SELECT id, name, slug FROM home_members JOIN homes ON home=id WHERE subject=? ORDER BY joined', subject);
    return [...rows].map(({id, name, slug}) => ({id, name, slug}));
  }
  function defaultHome(subject) {
    const row = first('SELECT home FROM home_preferences WHERE subject=?', subject);
    if (row && membership(subject, row.home)) return projectById(row.home);
    return project(first('SELECT homes.* FROM home_members JOIN homes ON home=id WHERE subject=? ORDER BY joined LIMIT 1', subject));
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
    if (!projectById(id)) fail(404, 'unavailable', 'Project unavailable.');
    checkRole(role);
    run('INSERT INTO home_members(subject,home,role) VALUES (?,?,?) ON CONFLICT(subject,home) DO UPDATE SET role=excluded.role', subject, id, role);
  }
  function hasPendingInvitations() {
    return Boolean(first('SELECT 1 FROM home_invitations WHERE claimed=0 LIMIT 1'));
  }

  // Only a server-verified email digest may reach this internal method.
  // Keeping the consumed row prevents a second subject or a replayed import
  // from claiming the same invitation after a membership is revoked.
  function claimInvitations(subject, emailHash) {
    checkSubject(subject);
    transaction(() => {
      const claimed = run('UPDATE home_invitations SET claimed=1 WHERE email_hash=? AND claimed=0 RETURNING home,role', emailHash);
      for (const {home, role} of claimed)
        run('INSERT INTO home_members(subject,home,role) VALUES (?,?,?) ON CONFLICT(subject,home) DO NOTHING', subject, home, role);
    });
  }

  function revoke(subject, id) {
    transaction(() => {
      run('DELETE FROM home_members WHERE subject=? AND home=?', subject, id);
      run('DELETE FROM home_preferences WHERE subject=? AND home=?', subject, id);
    });
  }

  function checkSlug(slug, name) {
    const taken = value => first('SELECT 1 FROM homes WHERE slug=?', value);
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
      const existing = first('SELECT * FROM homes WHERE id=?', id);
      const branches = JSON.stringify(publicBranches);
      if (existing) {
        if (!existing.ready || existing.name !== name || existing.slug !== slug || existing.branches !== branches)
          fail(409, 'registration_conflict', 'Check the existing project registration.');
        return project(existing);
      }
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

  function claim(subject, {name, slug}, requestId) {
    const previous = first('SELECT homes.* FROM home_claims JOIN homes ON home=id WHERE subject=? AND request=?', subject, requestId);
    if (previous) {
      if (previous.name !== name || previous.slug !== slug)
        fail(409, 'request_conflict', 'This request was already used for a different project.');
      return previous;
    }
    // After a tab closes mid-provisioning the same account can recover the
    // pending claim with the original fields and a fresh request ID.
    const pending = first('SELECT homes.* FROM homes JOIN home_claims ON id=home WHERE slug=? AND name=? AND subject=? AND ready=0 LIMIT 1',
      slug, name, subject);
    const id = pending?.id ?? crypto.randomUUID();
    if (!pending) {
      checkSlug(slug, name);
      run('INSERT INTO homes VALUES (?,?,?, ?,0)', id, name, slug, '[]');
    }
    run('INSERT INTO home_claims VALUES (?,?,?)', subject, requestId, id);
    return first('SELECT * FROM homes WHERE id=?', id);
  }

  async function createHome(subject, input, {select = true} = {}) {
    checkSubject(subject);
    const fields = homeFields(input);
    const {requestId} = input;
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(requestId))
      fail(400, 'invalid_request_id', 'A project request ID is required.');
    const row = transaction(() => claim(subject, fields, requestId));
    if (!row.ready) {
      try {
        await provision(project(row));
      } catch {
        fail(503, 'provision_failed', 'Could not finish creating your project. Try again.');
      }
    }
    return transaction(() => {
      if (!projectById(row.id)) {
        run('UPDATE homes SET ready=1 WHERE id=?', row.id);
        addMember(subject, row.id, 'owner');
        if (select) remember(subject, row.id);
      }
      if (!membership(subject, row.id)) fail(404, 'unavailable', 'Project unavailable.');
      return projectById(row.id);
    });
  }

  return {projectById, projectBySlug, membership, homes, defaultHome, selectHome,
    registerHome, hasPendingInvitations, claimInvitations, addMember, revoke, createHome};
}
