import {createProjectDirectory} from './project-directory.mjs';
import {createGoogleAccounts} from './account-google.mjs';
import {createAccountOAuth, createProjectOAuth} from './project-oauth.mjs';
import {connectorPath, projectIssuerPath, signInPath} from '../shared/project-links.mjs';

const notFound = () => new Response(null, {status:404, headers:{'Cache-Control':'no-store'}});

// All methods except fetch are private Worker RPCs. Only this object writes the
// account directory. Project documents and previews stay in their own objects.
export function createHomeDirectory(DurableObject) {
  return class HomeDirectory extends DurableObject {
    #directory;
    #accounts;
    #env;
    #storage;
    #connector;

    constructor(ctx, env) {
      super(ctx, env);
      this.#env = env;
      this.#storage = {sql:ctx.storage.sql, transaction:fn => ctx.storage.transactionSync(fn)};
      this.#directory = createProjectDirectory({...this.#storage, provision:project => {
        const namespace = env.PROJECTS;
        return namespace.get(namespace.idFromName(project.id)).provisionProject(project);
      }});
      this.#accounts = createGoogleAccounts({...this.#storage, origin:env.IDENTITY_ORIGIN,
        clientId:env.GOOGLE_CLIENT_ID, clientSecret:env.GOOGLE_CLIENT_SECRET, invitations:this.#directory});
      this.#storage.sql.exec('CREATE TABLE IF NOT EXISTS home_reviews (room TEXT PRIMARY KEY, project TEXT, selector TEXT, access TEXT)');
      this.#storage.sql.exec('CREATE TABLE IF NOT EXISTS account_profiles (subject TEXT PRIMARY KEY NOT NULL, display_name TEXT NOT NULL)');
    }

    getAccountSession(hash) {
      const session = this.#accounts.getAccountSession(hash);
      return session && {...session, displayName:this.accountDisplayName(session.subject)};
    }
    accountDisplayName(subject) {
      const [row] = this.#storage.sql.exec('SELECT display_name FROM account_profiles WHERE subject=?', subject);
      return row?.display_name ?? '';
    }
    setAccountDisplayName(subject, displayName) {
      this.#storage.sql.exec('INSERT INTO account_profiles VALUES(?,?) ON CONFLICT(subject) DO UPDATE SET display_name=excluded.display_name',
        subject, displayName);
    }
    projectById(id) { return this.#directory.projectById(id); }
    projectBySlug(slug) { return this.#directory.projectBySlug(slug); }
    homes(subject) { return this.#directory.homes(subject); }
    defaultHome(subject) { return this.#directory.defaultHome(subject); }
    membership(subject, id) { return this.#directory.membership(subject, id); }
    registerHome(input) { return this.#directory.registerHome(input); }
    revoke(subject, id) { return this.#directory.revoke(subject, id); }

    async changeHome(subject, action, input) {
      try {
        if (action === 'select') return {project:this.#directory.selectHome(subject, input.id)};
        if (action === 'create' || action === 'createFromMcp')
          return {project:await this.#directory.createHome(subject, input, {select:action === 'create'})};
        return {status:400, error:'Unknown action.'};
      } catch (error) {
        // RPC exceptions lose custom properties. Return only safe field errors.
        if (error.status >= 400 && error.status < 500)
          return {status:error.status, code:error.code, error:error.message, suggestion:error.suggestion};
        return {status:503, error:'Could not finish setting up this home. Try again.'};
      }
    }

    bindReview(room, projectId, selector, access) {
      this.#storage.sql.exec('INSERT INTO home_reviews VALUES(?,?,?,?)', room, projectId, JSON.stringify(selector), access);
    }
    review(room) {
      const [row] = this.#storage.sql.exec('SELECT * FROM home_reviews WHERE room=?', room);
      return row && {projectId:row.project, selector:JSON.parse(row.selector), access:row.access};
    }

    #accountOAuth() {
      return this.#connector ??= createAccountOAuth({...this.#storage, origin:this.#env.IDENTITY_ORIGIN,
        localCallbackPort:this.#env.MCP_LOCAL_CALLBACK_PORT,
        getEditor:req => this.#accounts.account(req), homes:subject => this.homes(subject), signInUrl:signInPath});
    }

    // Private RPC. An account grant is distinct from every project grant.
    async authorizeAccount(authorization, action) {
      const request = new Request(new URL('/mcp', this.#env.IDENTITY_ORIGIN),
        {headers:authorization ? {Authorization:authorization} : {}});
      try {
        const grant = await this.#accountOAuth().authorize(request, action);
        return {...grant, supportsHomeCreation:true};
      } catch (error) {
        if (![401,403].includes(error.status)) throw error;
        return {status:error.status, code:error.code, message:error.message, headers:error.headers};
      }
    }

    #oauth(project) {
      return createProjectOAuth({...this.#storage, origin:this.#env.IDENTITY_ORIGIN, projectId:project.id,
        localCallbackPort:this.#env.MCP_LOCAL_CALLBACK_PORT,
        resourcePath:connectorPath(project.id), issuerPath:projectIssuerPath(project.id),
        consentName:project.name+' (/'+project.slug+')', getEditor:req => this.#accounts.account(req),
        isMember:subject => Boolean(this.membership(subject, project.id)), signInUrl:signInPath});
    }

    // These private calls keep the bearer token in the directory. The project
    // rechecks the grant and current membership for each delivery.
    async bindEventGrant(authorization, projectId, account) {
      const project = this.projectById(projectId);
      if (!project) return null;
      const issuer = account ? this.#accountOAuth() : this.#oauth(project);
      return issuer.eventGrant(authorization);
    }
    eventAccess(identity, projectId) {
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
      const {origin, pathname} = new URL(request.url);
      if (origin !== this.#env.IDENTITY_ORIGIN) return notFound();
      if (pathname.startsWith('/auth/')) return this.#accounts.handle(request);
      if (this.#accountOAuth().matches(pathname)) return this.#accountOAuth().handle(request);
      const match = /^\/(?:\.well-known\/oauth-protected-resource\/api\/projects\/([\w-]+)\/mcp|\.well-known\/oauth-authorization-server\/oauth\/projects\/([\w-]+)|oauth\/projects\/([\w-]+)\/\w+)$/.exec(pathname);
      if (!match) return notFound();
      const project = this.projectById(match[1] || match[2] || match[3]);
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
