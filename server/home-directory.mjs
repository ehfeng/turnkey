import {createProjectDirectory, regionalStarter} from './project-directory.mjs';
import {rejectHostedRequest} from './hosted-request.mjs';
import {deletionPage} from './home-deletion-page.mjs';
import {accountSessionDigest, createGoogleAccounts} from './account-google.mjs';
import {createReviewerAuth} from './reviewer-auth.mjs';
import {ensureReviewerHome} from './reviewer-home.mjs';
import {isReviewerCopyId, isReviewerHomeId, isReviewerSubject} from '../shared/reviewer.mjs';
import {isAccountIcon} from '../shared/account-icons.mjs';
import {canEditProject,projectMemberRole} from '../shared/project-members.mjs';
import {createAccountOAuth, createProjectOAuth, forgetAccountOAuth, forgetProjectOAuth} from './project-oauth.mjs';
import {connectorPath, homeDeletionPath, projectIssuerPath, signInPath} from '../shared/project-links.mjs';

const notFound = () => new Response(null, {status:404, headers:{'Cache-Control':'no-store'}});

// All methods except fetch are private Worker RPCs. Only this object writes the
// account directory. Project documents and previews stay in their own objects.
export function createHomeDirectory(DurableObject) {
  return class HomeDirectory extends DurableObject {
    #directory;
    #accounts;
    #reviewer;
    #env;
    #storage;
    #connector;

    constructor(ctx, env) {
      super(ctx, env);
      this.#env = env;
      this.#storage = {sql:ctx.storage.sql, transaction:fn => ctx.storage.transactionSync(fn)};
      this.#directory = createProjectDirectory({...this.#storage,env,storage:ctx.storage,
        signupRegion:subject => {
          const [row] = this.#storage.sql.exec('SELECT region FROM account_regions WHERE subject=?', subject);
          return row?.region;
        },
        provision:async (project, region) => {
          const receipt = await this.#coordinator(project.id, {region}).provisionProject(project);
          if (receipt?.id !== project.id) throw Error('Incomplete project registration.');
        },
        purge:async id => {
          const receipt = await this.#coordinator(id).purgeHome(id);
          if (receipt?.projectId !== id || receipt.deleted !== true) throw Error('Incomplete project deletion.');
        },
        cleanup:id => {
          // Never let an old invitation fall through to the pre-migration room handler.
          this.#storage.sql.exec('UPDATE home_reviews SET project=NULL, selector=NULL, access=NULL WHERE project=?', id);
          forgetProjectOAuth(this.#storage.sql, id, env.IDENTITY_ORIGIN+connectorPath(id));
        },
      });
      this.#accounts = createGoogleAccounts({...this.#storage, origin:env.IDENTITY_ORIGIN,
        clientId:env.GOOGLE_CLIENT_ID, clientSecret:env.GOOGLE_CLIENT_SECRET, invitations:this.#directory});
      this.#reviewer = createReviewerAuth({...this.#storage, env,
        account:request => this.#accounts.account(request),
        ensureHome:() => this.#reviewerHome(),
        forgetGrants:subject => {
          // A viewer-only installation may never have started either issuer.
          const {sql} = this.#storage;
          const [exists] = sql.exec("SELECT 1 FROM sqlite_master WHERE name='turnkey_oauth_grants'");
          if (exists) forgetAccountOAuth(sql,subject);
        },
      });
      this.#storage.sql.exec('CREATE TABLE IF NOT EXISTS home_reviews (room TEXT PRIMARY KEY, project TEXT, selector TEXT, access TEXT)');
      this.#storage.sql.exec('CREATE TABLE IF NOT EXISTS account_profile_icons (subject TEXT PRIMARY KEY NOT NULL, icon TEXT NOT NULL)');
      this.#storage.sql.exec(`CREATE TABLE IF NOT EXISTS account_deletion_requests (
        session TEXT PRIMARY KEY REFERENCES account_sessions(digest) ON DELETE CASCADE,
        token TEXT NOT NULL, expires INTEGER NOT NULL)`);
      this.#storage.sql.exec('CREATE TABLE IF NOT EXISTS directory_upgrades (feature TEXT PRIMARY KEY)');
    }

    #coordinator(id, {namespace = this.#env.PROJECTS, region} = {}) {
      const key = namespace.idFromName(id);
      // Only the first get() for this ID can influence placement.
      // https://developers.cloudflare.com/durable-objects/reference/data-location/#provide-a-location-hint
      return region ? namespace.get(key, {locationHint:region}) : namespace.get(key);
    }

    #reviewerHome() {
      return ensureReviewerHome({sql:this.#storage.sql,env:this.#env});
    }

    // Only the synthetic viewer can consume this session. The caller cannot
    // choose a coordinator, a project slug or an account subject.
    async reviewerSession(request) {
      const {origin,pathname} = new URL(request.url);
      if (request.method !== 'GET' || origin !== this.#env.IDENTITY_ORIGIN || pathname !== '/auth/reviewer/home' ||
          await this.#accounts.account(request)) return null;
      const editor = await this.#reviewer.session(request);
      if (!editor) return null;
      const project = await this.#reviewerHome();
      return editor.isCurrent() ? {reviewer:true,subject:editor.subject,project} : null;
    }

    getAccountSession(hash, {includeDefaultHome} = {}) {
      const session = this.#accounts.getAccountSession(hash);
      return session && {...session, ...this.accountProfile(session.subject), supportsSharing:true,
        ...(includeDefaultHome && {defaultHome:this.defaultHome(session.subject)})};
    }
    accountDisplayName(subject) {
      const [row] = this.#storage.sql.exec('SELECT display_name FROM account_profiles WHERE subject=?', subject);
      return row?.display_name ?? '';
    }
    accountProfile(subject) {
      const [row] = this.#storage.sql.exec('SELECT icon FROM account_profile_icons WHERE subject=?', subject);
      return {displayName:this.accountDisplayName(subject), icon:row?.icon ?? ''};
    }
    // Deploy the directory before the app. The previous trusted app verified
    // callers, but sent no credential on its second, private write RPC. Once
    // any account has been deleted even a rolled-back app must supply proof.
    #allowsUnboundWrites() {
      const [upgraded] = this.#storage.sql.exec("SELECT 1 FROM directory_upgrades WHERE feature='bound_account_writes'");
      return !upgraded;
    }
    #browserAccess(subject, credential) {
      if (isReviewerSubject(subject)) return false;
      if (credential === undefined) return this.#allowsUnboundWrites();
      if (typeof credential?.legacyProjectId === 'string')
        return Boolean(this.membership(subject, credential.legacyProjectId));
      return typeof credential === 'string' && this.#accounts.getAccountSession(credential)?.subject === subject;
    }
    #saveDisplayName(subject, displayName) {
      this.#storage.sql.exec('INSERT INTO account_profiles VALUES(?,?) ON CONFLICT(subject) DO UPDATE SET display_name=excluded.display_name',
        subject, displayName);
    }
    setAccountDisplayName(subject, displayName, credential) {
      if (!this.#browserAccess(subject, credential)) return false;
      this.#saveDisplayName(subject, displayName);
    }
    setAccountProfile(subject, {displayName, icon}, credential) {
      if (credential === undefined || !this.#browserAccess(subject, credential)) return false;
      if (icon !== '' && !isAccountIcon(icon)) throw Error('Invalid account icon.');
      const {sql, transaction} = this.#storage;
      return transaction(() => {
        if (displayName !== undefined) this.#saveDisplayName(subject, displayName);
        if (icon) sql.exec('INSERT INTO account_profile_icons VALUES(?,?) ON CONFLICT(subject) DO UPDATE SET icon=excluded.icon', subject, icon);
        else sql.exec('DELETE FROM account_profile_icons WHERE subject=?', subject);
        return this.accountProfile(subject);
      });
    }

    // Only the signed-in browser route uses this RPC. It supplies a digest of
    // its secure cookie, never a subject or a connector grant. Check ownership
    // again at confirmation and commit revocation and cleanup together.
    accountDeletion(hash, confirmation, legacyProjectId) {
      if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) return {status:401, error:'Sign in to continue.'};
      if (confirmation !== undefined) this.#accountOAuth(); // Initialize tables outside the transaction.
      const {sql, transaction} = this.#storage;
      return transaction(() => {
        const account = this.getAccountSession(hash);
        if (!account) return {status:401, error:'Sign in to continue.'};
        const {subject, displayName} = account;
        const now = Date.now();
        sql.exec('DELETE FROM account_deletion_requests WHERE expires<=?', now);
        if (confirmation === undefined) {
          const impact = this.#directory.accountImpact(subject, legacyProjectId);
          const result = {status:200, displayName, ...impact};
          sql.exec('DELETE FROM account_deletion_requests WHERE session=?', hash);
          if (impact.blockers.length) return result;
          const confirmationToken = crypto.randomUUID(), expires = now + 10 * 60 * 1000;
          sql.exec('INSERT INTO account_deletion_requests VALUES (?,?,?)', hash, confirmationToken, expires);
          return {...result, confirmationToken, expiresAt:new Date(expires).toISOString()};
        }
        const [pending] = sql.exec('SELECT token FROM account_deletion_requests WHERE session=?', hash);
        if (!pending || pending.token !== confirmation?.confirmationToken)
          return {status:403, error:'Open the account deletion page again to confirm.'};
        if (confirmation.confirmationText !== 'DELETE MY ACCOUNT')
          return {status:400, error:'The confirmation text did not match.'};
        sql.exec('DELETE FROM account_deletion_requests WHERE session=?', hash);
        const {blockers} = this.#directory.forgetAccount(subject, legacyProjectId);
        if (blockers.length) return {status:409, error:'Resolve your home ownership before deleting your account.', blockers};
        forgetAccountOAuth(sql, subject);
        sql.exec('DELETE FROM account_profiles WHERE subject=?', subject);
        sql.exec('DELETE FROM account_profile_icons WHERE subject=?', subject);
        sql.exec('DELETE FROM account_sessions WHERE subject=?', subject);
        sql.exec("INSERT OR IGNORE INTO directory_upgrades VALUES ('bound_account_writes')");
        return {status:200, deleted:true};
      });
    }
    // Only the kind of hint is needed for aggregate request timings.
    #withPlacement(project, includePlacement) {
      if (!project || !includePlacement) return project;
      try {
        const [row] = this.#storage.sql.exec('SELECT placement FROM home_regions WHERE home=?', project.id);
        if (row) return {...project, placement:row.placement};
      } catch {
        // Skip the measurement. Project lookup and authorization still have to succeed.
      }
      return project;
    }
    // Read one account's project, role and optional viewer menu synchronously.
    // A valid session without access is distinct from an unknown cookie.
    #browserProject(home, {sessionDigest, includePlacement, includeViewer} = {}) {
      const project = this.#withPlacement(home, includePlacement);
      const session = project && sessionDigest && this.getAccountSession(sessionDigest);
      if (!session) return project;
      const access = this.membership(session.subject, project.id);
      if (includeViewer)
        return {...project, viewer:{session, role:access?.role ?? null, homes:this.homes(session.subject)}};
      return {...project, member:access && {...session, role:access.role}};
    }
    projectById(id, options) {
      return this.#browserProject(this.#directory.projectById(id), options);
    }
    projectBySlug(slug, options) {
      return this.#browserProject(this.#directory.projectBySlug(slug), options);
    }
    homes(subject, {forCreation, credential} = {}) {
      const homes = isReviewerSubject(subject) ? [] : this.#directory.homes(subject);
      if (!forCreation) return homes;
      const setup = {homes, supportsHomeRegion:true};
      if (credential === undefined || !this.#browserAccess(subject, credential)) return setup;
      const pending = this.#pendingClaims(subject, null, 11);
      return {...setup, pendingHomes:pending.slice(0,10), morePending:pending.length > 10};
    }
    defaultHome(subject) { return isReviewerSubject(subject) ? null : this.#directory.defaultHome(subject); }
    membership(subject, id) { return isReviewerSubject(subject) ? null : this.#directory.membership(subject, id); }
    workHistory(projectId, action, input) { return this.#directory.workHistory(projectId, action, input); }
    registerHome(input) {
      if (Array.isArray(input?.members) && input.members.some(member=>isReviewerSubject(member?.subject)))
        throw Error('Reserved account identifier.');
      return this.#directory.registerHome(input);
    }
    revoke(subject, id) { return this.#directory.revoke(subject, id); }

    // One unfinished project may have several retry IDs. Recover its first
    // claim for this account and starter. Never return a network-derived hint.
    #pendingClaims(subject, starter, limit) {
      const rows = this.#storage.sql.exec(`SELECT h.name, h.slug, c.request AS requestId, r.region
        FROM home_claims c JOIN homes h ON h.id=c.home LEFT JOIN home_starters s ON s.home=c.home
        LEFT JOIN home_regions r ON r.home=c.home AND r.placement='selected'
        WHERE c.subject=? AND h.ready=0 AND (s.starter IS ? OR s.starter=?)
          AND c.rowid=(SELECT MIN(rowid) FROM home_claims WHERE subject=c.subject AND home=c.home)
        ORDER BY c.rowid LIMIT ?`, subject, starter, regionalStarter(starter), limit);
      return [...rows].map(({region, ...fields}) => region ? {...fields, region} : fields);
    }

    pendingMallorn(subject, layout, credential) {
      if (credential === undefined || !this.#browserAccess(subject, credential) ||
          !['fireside','table-for-eight'].includes(layout)) return null;
      return this.#pendingClaims(subject, 'mallorn-house/' + layout, 1)[0] ?? null;
    }

    async changeHome(subject, action, input, credential) {
      try {
        if (isReviewerSubject(subject)) return {status:403,code:'access_denied',error:'This sample is read-only.'};
        if (action === 'select' && !this.#browserAccess(subject, credential))
          return {status:403, code:'access_denied', error:'Sign in to continue.'};
        if (action === 'select') return {project:this.#directory.selectHome(subject, input.id)};
        const regional = ['regional:create','regional:createFromMcp','regional:forkMallorn','regional:forkMallornFromMcp'].includes(action);
        if (regional) action = action.slice('regional:'.length);
        const fork = action === 'forkMallorn' || action === 'forkMallornFromMcp';
        if (action === 'create' || action === 'createFromMcp' || fork) {
          const browser = action === 'create' || action === 'forkMallorn';
          // Only the original, unhinted creation RPC predates bound write credentials.
          if (credential === undefined && (fork || regional || input?.region !== undefined || input?.automaticRegion !== undefined))
            return {status:403, code:'access_denied', error:'Sign in to continue.'};
          let stillAuthorized;
          if (browser) stillAuthorized = () => this.#browserAccess(subject, credential);
          else if (credential === undefined) {
            const issuer = this.#accountOAuth();
            stillAuthorized = () => this.#allowsUnboundWrites() && issuer.hasCreationGrant(subject);
          } else stillAuthorized = await this.#accountOAuth().creationCheck(credential, subject);
          let starter;
          if (fork) {
            const {layout, bundle} = input ?? {};
            if (!['fireside','table-for-eight'].includes(layout) || !bundle || typeof bundle !== 'object' || Array.isArray(bundle))
              return {status:400, code:'invalid_arguments', error:'Choose a valid Mallorn House layout.'};
            starter = {
              id:'mallorn-house/' + layout,
              provision:async (project, region) => {
                const receipt = await this.#coordinator(project.id, {region}).provisionMallornProject(project, {subject, layout, bundle});
                if (receipt?.projectId !== project.id || typeof receipt.revisionId !== 'string' || !receipt.revisionId.trim())
                  throw Error('Incomplete Mallorn House copy.');
              },
            };
          }
          return {project:await this.#directory.createHome(subject, input, {select:browser, stillAuthorized, starter})};
        }
        if (action === 'list_homes') {
          const owners = this.#directory.ownerHomes(subject);
          const owned = new Map(owners.map(home => [home.id,home]));
          const active = this.#directory.homeMemberships(subject).map(home => ({...home,status:'active',...owned.get(home.id)}));
          const inactive = owners.filter(home => home.status !== 'active').map(home => ({...home,role:'owner'}));
          return {homes:[...active,...inactive]};
        }
        if (action === 'update_home') return {project:this.#directory.updateHome(subject, input)};
        if (action === 'archive_home') return {project:this.#directory.archiveHome(subject, input)};
        if (action === 'restore_home') return {project:this.#directory.restoreHome(subject, input)};
        if (action === 'prepare_delete_home') {
          const home = this.#directory.ownerHomes(subject).find(home => home.id === input.projectId);
          if (home?.managed) {
            // Avoid blocking access if a separately deployed coordinator lacks purge support.
            let supported = false;
            try { supported = await this.#coordinator(home.id).homeDeletionSupported(home.id); }
            catch { /* Older and unavailable coordinators both fail closed. */ }
            if (supported !== true) return {status:409,code:'unsupported_home',
              error:'This coordinator cannot verify permanent deletion. Check the deployment before retrying.'};
          }
          return this.#directory.prepareHomeDeletion(subject, input);
        }
        if (action === 'delete_home') {
          this.#accountOAuth(); // Ensure the grant tables exist for transactional cleanup.
          return await this.#directory.deleteHome(subject, input);
        }
        return {status:400, error:'Unknown action.'};
      } catch (error) {
        // RPC exceptions lose custom properties. Return only safe field errors.
        if (error.status >= 400 && error.status < 500)
          return {status:error.status, code:error.code, error:error.message, suggestion:error.suggestion};
        if (error.code === 'purge_failed') return {status:503,code:error.code,error:error.message};
        return {status:503, error:'Could not finish the home operation. Try again.'};
      }
    }

    #memberCredential(subject, credential, consent = true) {
      if (typeof credential?.authorization === 'string')
        return this.#accountOAuth().creationCheck(credential.authorization, subject, consent);
      return () => credential !== undefined && this.#browserAccess(subject, credential);
    }

    async projectMembers(subject, projectId, credential) {
      try {
        const [authorized,canShare] = await Promise.all([
          this.#memberCredential(subject,credential),this.#memberCredential(subject,credential,'sharing'),
        ]);
        if (!authorized()) return {status:403,code:'access_denied',error:'Sign in to manage project members.'};
        const roster = this.#directory.projectMembers(subject, projectId);
        if (!canShare()) roster.invitations = roster.invitations.filter(invite => !invite.viaEmail);
        return {...roster,members:roster.members.map(member => {
          const displayName = this.accountDisplayName(member.subject);
          return displayName ? {...member,displayName} : member;
        })};
      } catch (error) {
        if (error.status >= 400 && error.status < 500)
          return {status:error.status,code:error.code,error:error.message};
        return {status:503,error:'Could not load project members. Try again.'};
      }
    }

    async changeProjectMember(subject, action, input, credential) {
      try {
        const [stillAuthorized,canShare] = await Promise.all([
          this.#memberCredential(subject,credential),this.#memberCredential(subject,credential,'sharing'),
        ]);
        if (!stillAuthorized()) return {status:403,code:'access_denied',error:'Sign in to manage project members.'};
        const legacyProjectId = this.#env.ORIGINAL_CONNECTOR === 'legacy' ? this.#env.PROJECT_ID : undefined;
        return await this.#directory.changeProjectMember(subject, action, input, {stillAuthorized, canShare, legacyProjectId});
      } catch (error) {
        if (error.status >= 400 && error.status < 500)
          return {status:error.status,code:error.code,error:error.message};
        return {status:503,error:'Could not save project access. Try again.'};
      }
    }

    async sharing(subject, action, input, credential) {
      try {
        const anonymous = subject == null && action === 'resolve';
        if (!anonymous && (typeof subject !== 'string' || isReviewerSubject(subject) ||
            (['accept','request','publish'].includes(action) && typeof credential !== 'string') ||
            !(typeof credential === 'string' || typeof credential?.authorization === 'string')))
          return {status:403,code:'access_denied',error:'Sign in to continue.'};
        const authorized = anonymous ? () => true : await this.#memberCredential(subject,credential,'sharing');
        if (!authorized()) return {status:403,code:'access_denied',error:'Sign in to continue.'};
        const result = await this.#directory.shares.sharing(subject,action,input ?? {},{
          authorized,session:typeof credential === 'string' ? credential : undefined,
          selection:(id,revision) => {
            const original = id === this.#env.PROJECT_ID ? this.#env.ORIGINAL_PROJECTS : undefined;
            return this.#coordinator(id,{namespace:original}).browserSelection({revision,branch:'main'},false);
          },
        });
        if (result.members) result.members = result.members.map(member => ({
          ...member, displayName:this.accountDisplayName(member.subject),
        }));
        return result;
      } catch (error) {
        if (error.status >= 400 && error.status < 500 || error.code === 'email_unavailable')
          return {status:error.status,code:error.code,error:error.message};
        return {status:503,error:'Sharing is unavailable. Try again.'};
      }
    }

    alarm() { return this.#directory.shares.alarm(); }

    bindReview(room, projectId, selector, access) {
      if (!this.projectById(projectId)) return false;
      this.#storage.sql.exec('INSERT INTO home_reviews VALUES(?,?,?,?)', room, projectId, JSON.stringify(selector), access);
    }
    review(room) {
      const [row] = this.#storage.sql.exec('SELECT * FROM home_reviews WHERE room=?', room);
      if (row && !row.project) return {projectId:null};
      return row && {projectId:row.project, selector:JSON.parse(row.selector), access:row.access};
    }

    async #oauthEditor(request, allowReviewer=false) {
      const digest = await accountSessionDigest(request);
      const editor = digest && this.#accounts.getAccountSession(digest);
      if (!editor && allowReviewer) return this.#reviewer.session(request);
      return editor && {...editor, isCurrent:() => this.#accounts.getAccountSession(digest)?.subject === editor.subject};
    }

    #accountOAuth() {
      return this.#connector ??= createAccountOAuth({...this.#storage, origin:this.#env.IDENTITY_ORIGIN,
        localCallbackPort:this.#env.MCP_LOCAL_CALLBACK_PORT,
        chatgptCallback:this.#env.MCP_CHATGPT_CALLBACK,
        getEditor:req => this.#oauthEditor(req,true), projectMembers:true,
        // Read current roles in the same query as the active project list on every MCP call.
        homes:subject => isReviewerSubject(subject) ? [] : this.#directory.homeMemberships(subject).map(home => ({
          ...home,role:projectMemberRole(home.role),
        })),
        reviewerActive:async subject => await this.#reviewer.sync() === subject && this.#reviewer.current(subject),
        signInUrl:path => this.#reviewer.enabled()
          ? '/auth/reviewer?'+new URLSearchParams({returnTo:path}) : signInPath(path)});
    }

    // Private RPC. An account grant is distinct from every project grant.
    async authorizeAccount(authorization, action, {projectRoles} = {}) {
      const request = new Request(new URL('/mcp', this.#env.IDENTITY_ORIGIN),
        {headers:authorization ? {Authorization:authorization} : {}});
      try {
        const grant = await this.#accountOAuth().authorize(request, action);
        if (isReviewerSubject(grant.actor.id)) {
          // Copy IDs come solely from the directory’s verified OAuth grant.
          // Never send a write-capable grant to the shared seed coordinator.
          if (grant.canWrite || grant.reviewerCopyId !== undefined) {
            const id = grant.reviewerCopyId;
            if (grant.canWrite !== true || !isReviewerCopyId(id) || !this.#reviewer.current(grant.actor.id) ||
                id === this.#env.PROJECT_ID || id === this.#env.SOURCE_PROJECT_ID ||
                [...this.#storage.sql.exec('SELECT 1 FROM homes WHERE id=? UNION ALL SELECT 1 FROM deleted_homes WHERE id=?',id,id)].length)
              return {status:403,code:'access_denied',message:'Invalid reviewer copy.'};
            return {actor:grant.actor,reviewer:true,canWrite:true,canManageHomes:false,
              supportsHomeCreation:false,supportsHomeManagement:false,supportsMallorn:false,
              homes:[{id,name:'Maple House',slug:'review-maple-house',publicBranches:[]}]};
          }
          const project = await this.#reviewerHome();
          if (!this.#reviewer.current(grant.actor.id)) return {status:401,code:'invalid_token',message:'Sign in again.'};
          return {...grant, reviewer:true, canWrite:false, canManageHomes:false,
            supportsHomeCreation:false, supportsHomeManagement:false, supportsMallorn:false, homes:[project]};
        }
        // Earlier app Workers apply account write scope to every returned
        // home. Only a role-aware caller can be given read-only homes.
        const homes = projectRoles === true ? grant.homes : grant.homes.filter(home => home.role !== 'reviewer');
        return {...grant, homes, supportsHomeCreation:true, supportsHomeRegion:true, supportsHomeManagement:true,
          supportsMallorn:true, supportsAgentSetup:true, supportsProjectMembers:true, supportsProjectSharing:true,
          supportsShareEmail:this.#directory.shares.emailEnabled()};
      } catch (error) {
        if (![401,403].includes(error.status)) throw error;
        return {status:error.status, code:error.code, message:error.message, headers:error.headers};
      }
    }

    #oauth(project) {
      return createProjectOAuth({...this.#storage, origin:this.#env.IDENTITY_ORIGIN, projectId:project.id,
        localCallbackPort:this.#env.MCP_LOCAL_CALLBACK_PORT,
        resourcePath:connectorPath(project.id), issuerPath:projectIssuerPath(project.id),
        consentName:project.name+' (/'+project.slug+')', getEditor:req => this.#oauthEditor(req),
        isMember:subject => Boolean(this.membership(subject, project.id)),
        canWriteProject:subject => canEditProject(this.membership(subject, project.id)?.role), signInUrl:signInPath});
    }

    // These private calls keep the bearer token in the directory. The project
    // rechecks the grant and current membership for each delivery.
    async bindEventGrant(authorization, projectId, account) {
      if (isReviewerHomeId(projectId)) return null;
      const project = this.projectById(projectId);
      if (!project) return null;
      const issuer = account ? this.#accountOAuth() : this.#oauth(project);
      return issuer.eventGrant(authorization);
    }
    eventAccess(identity, projectId) {
      if (isReviewerHomeId(projectId) || isReviewerSubject(identity.subject)) return null;
      // Mirror the app's project list here to withdraw account access from
      // already-open streams and scheduled deliveries independently of the app.
      const binding = this.#env.DESIGN_REQUEST_PROJECTS;
      if (identity.account && binding!==undefined) {
        const enabled = typeof binding==='string' ? JSON.parse(binding) : binding;
        if (!Array.isArray(enabled) || !enabled.includes(projectId)) return null;
      }
      const project = this.projectById(projectId);
      if (!project) return null;
      const issuer = identity.account ? this.#accountOAuth() : this.#oauth(project);
      if (!issuer.eventGrantActive(identity)) return null;
      const member = Boolean(this.membership(identity.subject,projectId));
      return member || identity.account ? {member} : null;
    }

    async authorizeAgent(authorization, projectId, action) {
      const project = this.projectById(projectId);
      if (!project) return {status:404};
      const request = new Request(new URL(connectorPath(projectId), this.#env.IDENTITY_ORIGIN),
        {headers:authorization ? {Authorization:authorization} : {}});
      try {
        return await this.#oauth(project).authorize(request, {projectId, action});
      } catch (error) {
        if (![401,403].includes(error.status)) throw error;
        return {status:error.status, code:error.code, message:error.message, headers:error.headers};
      }
    }

    fetch(request) {
      const blocked = rejectHostedRequest(request, {application:true});
      if (blocked) return blocked;
      const {origin, pathname} = new URL(request.url);
      if (origin !== this.#env.IDENTITY_ORIGIN) return notFound();
      if (pathname === homeDeletionPath) return deletionPage(request, this.#accounts, this.#directory);
      if (pathname === '/auth/reviewer' || pathname === '/auth/reviewer/sign-out') return this.#reviewer.handle(request);
      if (pathname.startsWith('/auth/')) return this.#accounts.handle(request);
      if (this.#accountOAuth().matches(pathname)) return this.#accountOAuth().handle(request);
      const match = /^\/(?:\.well-known\/oauth-protected-resource\/api\/projects\/([\w-]+)\/mcp|\.well-known\/oauth-authorization-server\/oauth\/projects\/([\w-]+)|oauth\/projects\/([\w-]+)\/(\w+))$/.exec(pathname);
      if (!match) return notFound();
      const [, resourceId, issuerId, endpointId, action] = match;
      const id = resourceId || issuerId || endpointId;
      // Allow logout during an archive without exposing the MCP resource,
      // accepting new authorizations or exchanging codes and refresh tokens.
      const logout = issuerId || (action === 'revoke' && request.method === 'POST');
      const project = this.projectById(id) ?? (logout ? this.#directory.archivedProjectById(id) : null);
      return project ? this.#oauth(project).handle(request) : notFound();
    }
  };
}

// Called by the coordinator for every MCP operation, including writes after
// discovery. Never substitute the current browser session for a missing grant.
export async function authorizeHomeAgent(request, {env, projectId, action}) {
  const directory = env.HOME_DIRECTORY.get(env.HOME_DIRECTORY.idFromName(env.HOME_OBJECT));
  const result = await directory.authorizeAgent(request.headers.get('Authorization'), projectId, action);
  if (result.actor) return result;
  if (result.status === 404) return null;
  throw Object.assign(new Error(result.message), result);
}
