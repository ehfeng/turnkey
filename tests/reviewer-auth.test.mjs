import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import test from 'node:test';
import {createHomeDirectory} from '../server/home-directory.mjs';
import {isReviewerCopyId,isReviewerSeedId,isReviewerSubject} from '../shared/reviewer.mjs';
import {homeApp,origin} from './fixtures/home-app.mjs';

const entry = '/auth/reviewer', home = entry+'/home';
const hash = value => createHash('sha256').update(value).digest('hex');
const random = () => randomBytes(32).toString('base64url');
const browser = (Cookie,path=home) => new Request(new URL(path,origin),{headers:{Cookie}});
const post = (fields,headers) => ({method:'POST',headers:{Origin:origin,...headers},body:new URLSearchParams(fields)});
const fields = password => ({username:'reviewer',password});
const newPassword = env => {
  const password = random();
  env.REVIEWER_PASSWORD_SHA256 = hash(password);
  return password;
};
const signIn = async (request,password,returnTo) => {
  const response = await request(entry,post({...fields(password),...(returnTo && {returnTo})}));
  assert.equal(response.status,303);
  assert.ok(response.headers.get('Location') === (returnTo || home));
  assert.match(response.headers.get('Cache-Control'),/no-store/);
  const cookies = response.headers.getSetCookie();
  assert.equal(cookies.length,1);
  assert.ok(/^__Host-turnkey-reviewer=[a-f0-9]{64}; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=28800$/.test(cookies[0]));
  return cookies[0].split(';')[0];
};

// Use the hosted public client contract, with a different PKCE verifier per flow.
const listing = 'https://chatgpt.com/connector/oauth/Review_a-12Z';
const bothScopes = 'turnkey:read turnkey:write';
async function oauth(request,project,redirect_uri='https://chatgpt.com/connector_platform_oauth_redirect',
  {omitResource=false,scope=bothScopes}={}) {
  const issuer = project ? '/oauth/projects/'+project : '/oauth/account';
  const target = omitResource ? {} : {resource:origin+(project ? '/api/projects/'+project+'/mcp' : '/mcp')};
  const registration = await request(issuer+'/register',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({redirect_uris:[redirect_uri],token_endpoint_auth_method:'none'})});
  assert.equal(registration.status,201);
  const {client_id} = await registration.json(), code_verifier = random();
  const query = new URLSearchParams({client_id,...target,redirect_uri,scope,response_type:'code',
    code_challenge:createHash('sha256').update(code_verifier).digest('base64url'),code_challenge_method:'S256'});
  const path = issuer+'/authorize?'+query;
  const consent = async (Cookie,loginPath=path) => {
    const response = await request(loginPath,{headers:{Cookie}});
    assert.equal(response.status,200);
    const html = await response.text(), form = new URLSearchParams();
    for (const [,name,value] of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g))
      form.append(name,value);
    form.set('decision','allow');
    return {form,html};
  };
  const approve = async (Cookie,form) => {
    const response = await request(issuer+'/authorize',post(form,{Cookie}));
    assert.equal(response.status,303);
    const callback = new URL(response.headers.get('Location'));
    assert.equal(callback.origin+callback.pathname,redirect_uri);
    return callback.searchParams;
  };
  const issue = body => request(issuer+'/token',post({client_id,...target,scope,...body}));
  return {path,consent,approve,
    exchange:code=>issue({code,code_verifier,redirect_uri,grant_type:'authorization_code'}),
    refresh:(refresh_token,requested=scope)=>issue({refresh_token,grant_type:'refresh_token',scope:requested}),
    revoke:token=>request(issuer+'/revoke',post({client_id,token}))};
}

// https://developers.openai.com/plugins/build/auth#redirect-url
for (const omitResource of [false,true]) test('the ChatGPT directory callback retains read-only reviewer access '+
  (omitResource ? 'without resource' : 'with an explicit resource'),async t=>{
  const {settle,env,request,directory} = homeApp(t);
  env.MCP_CHATGPT_CALLBACK = listing;
  const password = newPassword(env);
  const flow = await oauth(request,undefined,listing,{omitResource,scope:'turnkey:read'});
  const login = new URL((await request(flow.path)).headers.get('Location'),origin);
  assert.equal(login.pathname,entry);
  const resume = login.searchParams.get('returnTo');
  assert.equal(resume,flow.path);
  const cookie = await signIn(request,password,resume);
  const {form,html} = await flow.consent(cookie);
  assert.match(html,/read-only access to the synthetic Maple House sample/);
  assert.deepEqual(form.getAll('resource'),[origin+'/mcp']);
  const missing = new URLSearchParams(form);
  missing.delete('resource');
  const denied = await flow.approve(cookie,missing);
  assert.equal(denied.get('error'),'invalid_target');
  assert.equal(denied.has('code'),false);
  const response = await flow.approve(cookie,form);
  assert.equal(response.get('iss'),origin+'/oauth/account');
  const tokens = await (await flow.exchange(response.get('code'))).json();
  assert.equal(tokens.scope,'turnkey:read');
  const fresh = await (await flow.refresh(tokens.refresh_token,bothScopes)).json();
  assert.equal(fresh.scope,'turnkey:read');
  const auth = 'Bearer '+fresh.access_token;
  const grant = await directory.authorizeAccount(auth,'read');
  assert.equal(grant.reviewer,true);
  assert.deepEqual(grant.homes.map(h=>h.name),['Maple House']);
  assert.ok(isReviewerSeedId(grant.homes[0].id));
  assert.equal((await directory.authorizeAccount(auth,'write')).status,403);
  await settle();
});

test('each listing write approval gets an isolated disposable copy that survives refresh and respects revocation',async t=>{
  const {settle,env,request,directory,directoryStorage:{sql}} = homeApp(t);
  env.MCP_CHATGPT_CALLBACK = listing;
  const cookie = await signIn(request,newPassword(env));
  const viewer = await directory.reviewerSession(browser(cookie));
  const flow = await oauth(request,undefined,listing,{omitResource:true});
  async function connect() {
    const {form,html} = await flow.consent(cookie);
    assert.match(html,/separate disposable copy of the synthetic Maple House sample/);
    assert.match(html,/Only new branches can be edited\. The main branch is read-only/);
    assert.match(html,/resets after 24 hours/);
    assert.match(html,/cannot access personal homes or manage homes/);
    assert.match(html,/up to 90 days/);
    assert.equal(form.has('consent_version'),false);
    const response = await flow.approve(cookie,form);
    assert.ok(response.has('code'));
    assert.equal((await flow.approve(cookie,form)).get('error'),'access_denied');
    const tokens = await (await flow.exchange(response.get('code'))).json();
    assert.equal(tokens.scope,bothScopes);
    return tokens;
  }
  async function copy(token) {
    const auth='Bearer '+token;
    const grant=await directory.authorizeAccount(auth,'write');
    assert.equal(grant.actor.id,viewer.subject);
    assert.equal(grant.reviewer,true);
    assert.equal(grant.canWrite,true);
    for (const key of ['canManageHomes','supportsHomeCreation','supportsHomeManagement'])
      assert.equal(grant[key],false);
    assert.equal(grant.homes.length,1);
    const id=grant.homes[0].id;
    assert.ok(isReviewerCopyId(id));
    assert.notEqual(id,viewer.project.id);
    assert.deepEqual(await directory.authorizeAccount(auth,'read'),grant);
    assert.equal(await directory.bindEventGrant(auth,id,true),null);
    assert.equal(directory.membership(viewer.subject,id),null);
    return id;
  }
  const a=await connect(), id=await copy(a.access_token);
  const b=await connect();
  assert.notEqual(await copy(b.access_token),id);
  const fresh=await (await flow.refresh(a.refresh_token)).json();
  assert.equal(fresh.scope,bothScopes);
  assert.equal(await copy(fresh.access_token),id);
  assert.equal((await flow.revoke(fresh.refresh_token)).status,200);
  assert.equal((await directory.authorizeAccount('Bearer '+fresh.access_token,'read')).status,401);
  assert.ok(await copy(b.access_token));
  newPassword(env);
  assert.equal((await directory.authorizeAccount('Bearer '+b.access_token,'write')).status,401);
  assert.equal((await (await flow.refresh(b.refresh_token)).json()).error,'invalid_grant');
  assert.equal(sql.exec('SELECT 1 FROM turnkey_oauth_grants WHERE subject=?',viewer.subject).length,0);
  await settle();
});

test('a listing copy requires its own fresh consent bound to the reviewer, client, scopes, resource and PKCE',async t=>{
  const {settle,env,request,login,directoryStorage:{sql}} = homeApp(t);
  env.MCP_CHATGPT_CALLBACK = listing;
  const cookie = await signIn(request,newPassword(env)), owner = await login('owner');
  const flow = await oauth(request,undefined,listing);
  const second = await oauth(request,undefined,listing);
  const {form} = await flow.consent(cookie);
  const params = new URL(flow.path,origin);
  params.searchParams.set('scope','turnkey:read');
  const read = await flow.consent(cookie,params.href);
  assert.match(read.html,/read-only access to the synthetic Maple House sample/);
  const altered = async (key,value,expected='access_denied')=>{
    const changed = new URLSearchParams(form);
    if (value===null) changed.delete(key);
    else changed.set(key,value);
    const rejected = await flow.approve(cookie,changed);
    assert.equal(rejected.get('error'),expected,key);
    assert.equal(rejected.has('code'),false);
  };
  // The prior read-only signature for the same reviewer and PKCE cannot grant writes.
  await altered('reviewer_consent',read.form.get('reviewer_consent'));
  await altered('reviewer_consent',null);
  await altered('client_id',new URL(second.path,origin).searchParams.get('client_id'));
  await altered('scope',bothScopes+' offline_access');
  await altered('scope','turnkey:read');
  await altered('resource',origin+'/api/mcp','invalid_target');
  await altered('code_challenge',random());
  await altered('state','something-else');
  assert.equal((await flow.approve(owner,form)).get('error'),'access_denied');
  assert.equal((await flow.approve(cookie,(await flow.consent(owner)).form)).get('error'),'access_denied');
  const cancelled = new URLSearchParams(form);
  cancelled.set('decision','deny');
  assert.equal((await flow.approve(cookie,cancelled)).get('error'),'access_denied');
  assert.equal((await flow.approve(cookie,form)).get('error'),'access_denied');
  const expired = (await flow.consent(cookie)).form;
  sql.exec('UPDATE turnkey_reviewer_consents SET expires=0');
  assert.equal((await flow.approve(cookie,expired)).get('error'),'access_denied');
  assert.equal(sql.exec('SELECT 1 FROM turnkey_oauth_grants').length,0);
  await settle();
});

test('the optional reviewer page is disabled by default, accepts only same-origin forms and cannot redirect off site',async t=>{
  const {settle,env,request,directoryStorage:{sql}} = homeApp(t);
  const flow = await oauth(request);
  for (const invalid of [undefined,'','A'.repeat(64),'0'.repeat(63),random()]) {
    env.REVIEWER_PASSWORD_SHA256 = invalid;
    assert.equal((await request(entry)).status,404);
    assert.equal((await request(entry,post(fields(random())))).status,404);
    assert.ok((await request(flow.path)).headers.get('Location').startsWith('/auth/google?'));
  }
  const password = newPassword(env);
  assert.equal((await request(entry,{method:'PUT'})).status,405);
  for (const Origin of ['','null','https://other.example'])
    assert.equal((await request(entry,post(fields(password),{Origin}))).status,403);
  assert.equal((await request(entry,post(fields(password),{'Content-Type':'text/plain'}))).status,415);
  assert.equal((await request(entry,post(fields('x'.repeat(17000))))).status,413);
  const repeated = post(fields(password));
  repeated.body.append('password',password);
  assert.equal((await request(entry,repeated)).status,400);
  for (const returnTo of ['//other.example','/auth/google','/oauth/account/authorize?x=1#fragment',
    '/oauth/account/authorize?x=1\r\n','/oauth/account/authorize/../token?x=1','/oauth/projects/normal/authorize?x=1']) {
    assert.equal((await request(entry+'?'+new URLSearchParams({returnTo}))).status,400);
    assert.equal((await request(entry,post({...fields(password),returnTo}))).status,400);
  }
  const login = await request(flow.path);
  const choice = await request(login.headers.get('Location'));
  assert.equal(choice.status,200);
  assert.match(choice.headers.get('Cache-Control'),/no-store/);
  assert.match(choice.headers.get('Content-Security-Policy'),/frame-ancestors 'none'.*form-action 'self'/);
  const html = await choice.text();
  assert.ok(html.includes('Continue with Google</a><details class="reviewer-login"><summary>Reviewer sign-in</summary>'));
  assert.ok(!html.includes(password) && !html.includes(env.REVIEWER_PASSWORD_SHA256));
  const cookie = await signIn(request,password,flow.path);
  const {subject} = sql.exec('SELECT subject FROM reviewer_identity')[0];
  assert.ok(isReviewerSubject(subject));
  assert.ok((await flow.consent(cookie)).form.has('reviewer_consent'));
  await settle();
});

test('wrong credentials are rate limited across restarts without storing guesses or creating a project',async t=>{
  const {settle,env,request,directoryStorage} = homeApp(t);
  const password = newPassword(env);
  assert.equal((await request(entry,post({username:'another',password}))).status,403);
  for (let i=1;i<10;i++) {
    const wrong = random();
    const failure = await request(entry,post(fields(wrong)));
    assert.equal(failure.status,403);
    assert.ok(!(await failure.text()).includes(wrong));
  }
  const Directory = createHomeDirectory(class {});
  const restarted = new Directory({storage:directoryStorage},env);
  const attempt = () => restarted.fetch(new Request(origin+entry,post(fields(password))));
  const limited = await attempt();
  assert.equal(limited.status,429);
  assert.equal(limited.headers.get('Retry-After'),'60');
  const {sql} = directoryStorage;
  assert.equal(sql.exec('SELECT 1 FROM sqlite_master WHERE name=?','reviewer_home').length,0);
  sql.exec('UPDATE reviewer_identity SET reset=0');
  const original = env.PROJECTS;
  env.PROJECTS = null;
  const unavailable = await attempt();
  assert.equal(unavailable.status,503);
  assert.equal(unavailable.headers.has('Set-Cookie'),false);
  assert.equal(sql.exec('SELECT 1 FROM reviewer_sessions').length,0);
  env.PROJECTS = original;
  assert.equal((await attempt()).status,303);
  await settle();
});

test('reviewer sessions are hashed, expire, sign out independently and never identify an account',async t=>{
  const {settle,request,directory,env,directoryStorage:{sql}} = homeApp(t);
  const password = newPassword(env);
  const cookie = await signIn(request,password);
  const {subject,project} = await directory.reviewerSession(browser(cookie));
  assert.ok(isReviewerSubject(subject) && isReviewerSeedId(project.id));
  const [{digest}] = sql.exec('SELECT digest FROM reviewer_sessions');
  assert.ok(digest===hash(cookie.split('=')[1]));
  for (const table of ['account_sessions','account_profiles','homes','home_members','home_preferences'])
    assert.equal(sql.exec('SELECT 1 FROM '+table).length,0,table);
  assert.equal(directory.getAccountSession(digest),null);
  assert.equal(directory.accountDeletion(digest).status,401);
  assert.equal(directory.setAccountDisplayName(subject,'Other'),false);
  assert.equal(directory.membership(subject,project.id),null);
  assert.equal(directory.defaultHome(subject),null);
  assert.deepEqual(directory.homes(subject),[]);
  assert.throws(()=>directory.registerHome({id:'normal',slug:'normal',name:'Normal',members:[{subject,role:'owner'}]}));
  for (const action of ['create','createFromMcp','list_homes','update_home','delete_home'])
    assert.equal((await directory.changeHome(subject,action,{projectId:project.id})).status,403);
  for (const req of [browser(cookie,'/'),browser(cookie,'https://other.example'+home),
    browser(cookie+'; '+cookie),browser(cookie.replace('reviewer','account'))])
    assert.equal(await directory.reviewerSession(req),null);
  const signOut = Origin=>request(entry+'/sign-out',post({},{Origin,Cookie:cookie}));
  assert.equal((await signOut('https://other.example')).status,403);
  assert.ok(await directory.reviewerSession(browser(cookie)));
  const signedOut = await signOut(origin);
  assert.equal(signedOut.status,303);
  assert.ok(signedOut.headers.get('Set-Cookie').startsWith('__Host-turnkey-reviewer=;'));
  assert.equal(await directory.reviewerSession(browser(cookie)),null);
  const second = await signIn(request,password);
  sql.exec('UPDATE reviewer_sessions SET expires=0');
  assert.equal(await directory.reviewerSession(browser(second)),null);
  assert.equal((await request(entry)).status,200);
  assert.equal(sql.exec('SELECT 1 FROM reviewer_sessions').length,0);
  await settle();
});

test('a cold start without reviewer credentials retires old sessions even before OAuth has been used',async t=>{
  const {settle,request,directoryStorage,env} = homeApp(t);
  const cookie = await signIn(request,newPassword(env));
  const Directory = createHomeDirectory(class {});
  const cold = config => new Directory({storage:directoryStorage},config);
  assert.ok(await cold(env).reviewerSession(browser(cookie)));
  cold({...env,REVIEWER_PASSWORD_SHA256:undefined});
  assert.equal(await cold(env).reviewerSession(browser(cookie)),null);
  await settle();
});

test('sample and personal approvals cannot cross sessions and only valid Google identities authorize projects',async t=>{
  const {settle,env,request,login,directory} = homeApp(t);
  const password = newPassword(env);
  const cookie = await signIn(request,password);
  const viewer = await directory.reviewerSession(browser(cookie));
  const google = await login('normal');
  const both = google+'; '+cookie;
  assert.equal(await directory.reviewerSession(browser(both)),null);
  assert.equal((await request(entry,post(fields(password),{Cookie:both}))).status,409);
  const flow = await oauth(request);
  const personal = await flow.consent(both);
  assert.ok(personal.html.includes('create new homes') && !personal.form.has('reviewer_consent'));
  const sample = await flow.consent(cookie);
  assert.ok(sample.html.includes('read-only access to the synthetic Maple House sample'));
  assert.ok(!sample.html.includes('create new homes') && !sample.form.has('consent_version'));
  assert.equal((await flow.approve(both,sample.form)).get('error'),'access_denied');
  assert.equal((await flow.approve(cookie,personal.form)).get('error'),'access_denied');
  const normal = await flow.exchange((await flow.approve(both,personal.form)).get('code'));
  const grant = await directory.authorizeAccount('Bearer '+(await normal.json()).access_token,'write');
  assert.equal(grant.actor.id,'normal');
  assert.equal(grant.canManageHomes,true);
  directory.registerHome({id:'normal-home',slug:'normal',name:'Normal',members:[{subject:'normal',role:'owner'}]});
  const project = await oauth(request,'normal-home');
  const redirect = await request(project.path,{headers:{Cookie:cookie}});
  assert.ok(redirect.headers.get('Location').startsWith('/auth/google?'));
  const projectForm = await project.consent(both);
  assert.equal((await project.approve(cookie,projectForm.form)).get('error'),'access_denied');
  // Simulate an unexpected Google identity in the reserved namespace.
  const start = await request('/auth/google');
  const state = new URL(start.headers.get('Location')).searchParams.get('state');
  const finish = await request('/auth/google/callback?'+new URLSearchParams({state,code:viewer.subject}),
    {headers:{Cookie:start.headers.get('Set-Cookie').split(';')[0]}});
  assert.equal(finish.status,403);
  assert.equal(finish.headers.has('Set-Cookie'),false);
  await settle();
});

for (const change of ['rotate','disable']) test('reviewer grants are read-only and revoked with pending codes and sessions on '+change,async t=>{
  const {settle,env,request,login,directory,directoryStorage:{sql}} = homeApp(t);
  const password = newPassword(env);
  const cookie = await signIn(request,password);
  const viewer = await directory.reviewerSession(browser(cookie));
  const flow = await oauth(request);
  const personal = await login('normal');
  const approve = async Cookie => (await flow.approve(Cookie,(await flow.consent(Cookie)).form)).get('code');
  const personalGrant = await flow.exchange(await approve(personal));
  const personalAuth = 'Bearer '+(await personalGrant.json()).access_token;
  const pending = await approve(cookie);
  const issued = await flow.exchange(await approve(cookie));
  assert.equal(issued.status,200);
  const tokens = await issued.json();
  assert.equal(tokens.scope,'turnkey:read');
  const refreshed = await flow.refresh(tokens.refresh_token);
  assert.equal(refreshed.status,200);
  const fresh = await refreshed.json();
  assert.equal(fresh.scope,'turnkey:read');
  const auth = 'Bearer '+fresh.access_token;
  const grant = await directory.authorizeAccount(auth,'read');
  assert.equal(grant.reviewer,true);
  assert.equal(grant.actor.id,viewer.subject);
  assert.deepEqual(grant.homes,[viewer.project]);
  for (const permission of ['canWrite','canManageHomes','supportsHomeCreation','supportsHomeManagement'])
    assert.equal(grant[permission],false);
  assert.equal((await directory.authorizeAccount(auth,'write')).status,403);
  directory.registerHome({id:'normal-home',slug:'normal',name:'Normal',members:[{subject:'normal',role:'owner'}]});
  assert.equal((await directory.authorizeAgent(auth,'normal-home','read')).status,401);
  assert.equal((await directory.authorizeAgent(auth,viewer.project.id,'read')).status,404);
  assert.equal(await directory.bindEventGrant(auth,'normal-home',true),null);
  assert.equal(await directory.bindEventGrant(auth,viewer.project.id,true),null);
  const [{id}] = sql.exec('SELECT id FROM turnkey_oauth_grants WHERE subject=?',viewer.subject);
  assert.equal(directory.eventAccess({subject:viewer.subject,grantId:id,account:true},'normal-home'),null);
  if (change==='rotate') newPassword(env);
  else delete env.REVIEWER_PASSWORD_SHA256;
  if (change==='rotate') assert.equal((await directory.authorizeAccount(auth,'read')).status,401);
  else assert.equal((await (await flow.refresh(fresh.refresh_token)).json()).error,'invalid_grant');
  assert.equal((await directory.authorizeAccount(auth,'read')).status,401);
  assert.equal((await (await flow.refresh(fresh.refresh_token)).json()).error,'invalid_grant');
  assert.equal((await (await flow.exchange(pending)).json()).error,'invalid_grant');
  assert.equal(await directory.reviewerSession(browser(cookie)),null);
  assert.equal((await request(entry,post(fields(password)))).status,change==='rotate'?403:404);
  assert.equal(sql.exec('SELECT 1 FROM turnkey_oauth_grants WHERE subject=?',viewer.subject).length,0);
  assert.equal((await directory.authorizeAccount(personalAuth,'write')).actor.id,'normal');
  // Restoring a prior verifier must never restore its retired sessions.
  env.REVIEWER_PASSWORD_SHA256 = hash(password);
  const replacement = await signIn(request,password);
  assert.notEqual((await directory.reviewerSession(browser(replacement))).subject,viewer.subject);
  assert.equal(await directory.reviewerSession(browser(cookie)),null);
  assert.equal((await directory.authorizeAccount(auth,'read')).status,401);
  await settle();
});
