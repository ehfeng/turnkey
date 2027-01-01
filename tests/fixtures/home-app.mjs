import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {nodeDesignStorage} from '../../server/design-plugin.mjs';
import {createHomeDirectory, authorizeHomeAgent} from '../../server/home-directory.mjs';
import {createProjectAppCoordinator} from '../../server/project-app-coordinator.mjs';
import {createHostedWorker} from '../../hosted/worker.mjs';

export const origin = 'https://homes.example';
const idFromName = name => ({name, equals:other => other.name === name});

// The native backend uses R2's list and multi-key delete bindings.
// https://developers.cloudflare.com/r2/api/workers/workers-api-reference/#bucket-method-definitions
function bucket() {
  const files = new Map();
  return {
    async list({prefix,limit=1000}) {
      const names = [...files.keys()].filter(key => key.startsWith(prefix)).sort();
      const objects = names.slice(0,limit).map(key => ({key,size:files.get(key).size}));
      return {objects,truncated:names.length>limit,...(names.length>limit && {cursor:names[limit-1]}),delimitedPrefixes:[]};
    },
    async delete(keys) { for (const key of [keys].flat()) files.delete(key); },
    async put(key, data) { files.set(key, new Blob([data])); },
    async get(key) {
      const file = files.get(key);
      return file && {size:file.size, body:file.stream(), arrayBuffer:() => file.arrayBuffer(),
        json:async () => JSON.parse(await file.text())};
    },
  };
}

// Run the deployed request path against SQLite. Only Google and the platform
// bindings (object names, lifetime, storage and background work) are simulated.
export function homeApp(t, googleProfile = subject => ({sub:subject}), {sendEventWebhook,createSourceAuthoring,createProjectExtensions,roomEditProjects} = {}) {
  const {fetch:fetchProject}=createHostedWorker(undefined,undefined,{roomEditProjects});
  const tasks = [], projects = new Map(), contexts = new Map();
  const env = {PROJECT_ID:'original', HOME_OBJECT:'homes', ALLOW_CREATION:true, REDIRECT_HOME:true,
    GOOGLE_CLIENT_ID:'example', GOOGLE_CLIENT_SECRET:'fixture', IDENTITY_ORIGIN:origin,
    PROJECT_ASSETS:bucket(), SOURCE_OUTPUTS:bucket()};
  function context(id) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const {sql, transaction} = nodeDesignStorage(db);
    let alarm = null, pending = Promise.resolve();
    return {id, waitUntil:work => tasks.push(work),
      blockConcurrencyWhile(fn) {
        const task = pending.then(fn);
        pending = task.catch(()=>{});
        return task;
      },
      // https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#deletealarm
      storage:{sql, transactionSync:transaction, getAlarm:async () => alarm, setAlarm:async at => {alarm=at;},
        deleteAlarm:async () => {alarm=null;},
        // https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#deleteall
        deleteAll:async () => transaction(()=>{
          for (const {name} of sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*'"))
            sql.exec('DROP TABLE "' + name.replaceAll('"','""') + '"');
        })}};
  }
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === 'https://oauth2.googleapis.com/token')
      return Response.json({access_token:init.body.get('code')});
    assert.equal(url, 'https://openidconnect.googleapis.com/v1/userinfo');
    return Response.json(googleProfile(init.headers.Authorization.slice(7)));
  });
  const Coordinator = createProjectAppCoordinator(class {}, {authorize:authorizeHomeAgent, sendEventWebhook, createSourceAuthoring, createProjectExtensions, roomEditProjects});
  env.PROJECTS = {idFromName, get(id) {
    if (!contexts.has(id.name)) contexts.set(id.name, context(id));
    if (!projects.has(id.name)) projects.set(id.name, new Coordinator(contexts.get(id.name), env));
    return projects.get(id.name);
  }};
  const Directory = createHomeDirectory(class {});
  const directoryContext = context(idFromName('homes'));
  const directory = new Directory(directoryContext, env);
  env.HOME_DIRECTORY = {idFromName, get:() => directory};
  const request = (path, init) => fetchProject(new Request(new URL(path, origin), init), env);
  async function login(subject, returnTo = '/', cf) {
    const start = await request('/auth/google?' + new URLSearchParams({returnTo}));
    const state = new URL(start.headers.get('Location')).searchParams.get('state');
    const callback = '/auth/google/callback?' + new URLSearchParams({code:subject, state});
    const incoming = new Request(origin+callback, {headers:{Cookie:start.headers.get('Set-Cookie').split(';')[0]}});
    if (cf) Object.defineProperty(incoming,'cf',{value:cf});
    const result = await fetchProject(incoming,env);
    assert.equal(result.headers.get('Location'), returnTo);
    return result.headers.getSetCookie()[0].split(';')[0];
  }
  return {directory, directoryStorage:directoryContext.storage, env, request, login, settle:() => Promise.all(tasks),
    storage:id => contexts.get(id).storage,
    restart:id => projects.delete(id),
  };
}

export async function connectRpc(request, cookie, path = '/mcp', scope = 'turnkey:read turnkey:write',
  callback = 'https://chatgpt.com/connector_platform_oauth_redirect') {
  const resource = origin+path;
  const challenge = await request(resource);
  assert.equal(challenge.status, 401);
  const metadata = challenge.headers.get('WWW-Authenticate').match(/resource_metadata="([^"]+)"/)[1];
  const doc = await (await request(metadata)).json();
  assert.equal(doc.resource, resource);
  const issuer = doc.authorization_servers[0];
  const server = await (await request('/.well-known/oauth-authorization-server'+issuer.slice(origin.length))).json();
  assert.equal(server.issuer, issuer);
  const registration = await request(server.registration_endpoint, {method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({redirect_uris:[callback],token_endpoint_auth_method:'none'})});
  const {client_id} = await registration.json();
  const verifier = 'v'.repeat(64);
  const fields = {client_id, redirect_uri:callback, resource, response_type:'code', scope,
    code_challenge_method:'S256', code_challenge:createHash('sha256').update(verifier).digest('base64url')};
  const consent = await request(server.authorization_endpoint+'?'+new URLSearchParams(fields), {headers:{Cookie:cookie}});
  const html = await consent.text();
  assert.ok(html.includes('action="'+new URL(server.authorization_endpoint).pathname+'"'));
  const post = (path, params) => request(path, {method:'POST', body:new URLSearchParams(params),
    headers:{Origin:origin, Cookie:cookie}});
  const form = new URLSearchParams();
  for (const [,name,value] of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g))
    form.append(name,value);
  form.set('decision','allow');
  const allowed = await post(server.authorization_endpoint, form);
  const code = new URL(allowed.headers.get('Location')).searchParams.get('code');
  const exchanged = await post(server.token_endpoint, {grant_type:'authorization_code', client_id, redirect_uri:callback,
    resource, code_verifier:verifier, code});
  const {access_token} = await exchanged.json();
  assert.ok(access_token);
  const rpc = (method, params, endpoint = path, headers = {}) => request(endpoint, {method:'POST',
    headers:{Accept:'application/json, text/event-stream', Authorization:'Bearer '+access_token,'Content-Type':'application/json', ...headers},
    body:JSON.stringify({jsonrpc:'2.0', id:1, method, params})});
  rpc.api = (path, init={}) => request('/api/v1/'+path,{...init,
    headers:{Authorization:'Bearer '+access_token,...init.headers}});
  rpc.revoke = () => post(server.revocation_endpoint,{client_id,token:access_token});
  return rpc;
}

export async function connectAgent(request, projectId, cookie, path = '/api/projects/'+projectId+'/mcp') {
  const rpc = await connectRpc(request, cookie, path);
  return (name, args, target = projectId) => rpc('tools/call', {name, arguments:{projectId:target,...args}},
    target === projectId ? path : '/api/projects/'+target+'/mcp');
}
