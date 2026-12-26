import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {createAccountOAuth, createProjectOAuth} from '../server/project-oauth.mjs';
import {editorIdentity} from '../server/project-api.mjs';

const origin='https://project.example',resource=origin+'/mcp';
const chatgpt='https://chatgpt.com/connector_platform_oauth_redirect';
const claude='https://claude.ai/api/mcp/auth_callback';
const verifier='a'.repeat(64),challenge=createHash('sha256').update(verifier).digest('base64url');
function fixture(t,resourcePath) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let member=true,time=Date.now();
  const config={origin,projectId:'fern',getEditor:r=>r.headers.get('Cookie')==='session=owner'?{subject:'google-42'}:null,
    isMember:s=>member && s==='google-42',signInUrl:path=>'/edit?'+new URLSearchParams({returnTo:path}),
    now:()=>time,sql:{exec:(q,...args)=>db.prepare(q).all(...args)},transaction:fn=>{
      db.exec('BEGIN');try{const v=fn();db.exec('COMMIT');return v;}catch(error){db.exec('ROLLBACK');throw error;}
    }};
  return {...clientFixture(createProjectOAuth({...config,resourcePath}), resourcePath),
    db,config,remove:()=>{member=false;},advance:n=>{time+=n;}};
}

function clientFixture(server, resourcePath='/mcp', endpoints='/oauth') {
  const resource=origin+resourcePath;
  const call=(path,opts)=>server.handle(new Request(new URL(path,origin),opts));
  const post=(path,form,headers={})=>call(path,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded',...headers},body:form});
  const register=(redirect,method='none')=>call(endpoints+'/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({redirect_uris:[redirect],token_endpoint_auth_method:method})});
  const fields=(client,redirect,scope='turnkey:read')=>new URLSearchParams({response_type:'code',client_id:client.client_id,redirect_uri:redirect,resource,scope,state:'xyz',code_challenge_method:'S256',code_challenge:challenge});
  async function consent(params) {
    return post(endpoints+'/authorize',new URLSearchParams({...Object.fromEntries(params),decision:'allow'}),{Cookie:'session=owner',Origin:origin});
  }
  const exchange=(c,redirect,code,extra={})=>{
    const fields={grant_type:'authorization_code',redirect_uri:redirect,code,code_verifier:verifier,resource,...extra};
    if(c.token_endpoint_auth_method==='client_secret_basic')return post(endpoints+'/token',new URLSearchParams(fields),{Authorization:'Basic '+btoa(c.client_id+':'+c.client_secret)});
    return post(endpoints+'/token',new URLSearchParams({...fields,client_id:c.client_id,...(c.client_secret?{client_secret:c.client_secret}:{})}));
  };
  const verify=(token,action='read')=>server.authorize(new Request(resource,{headers:token?{Authorization:'Bearer '+token}:{}}),
    endpoints==='/oauth' ? {projectId:'fern',action} : action);
  return {server,call,post,register,fields,consent,exchange,verify};
}

for (const [provider,uri,method] of [['Claude',claude,'client_secret_post'],['ChatGPT',chatgpt,'none'],['ChatGPT confidential',chatgpt,'client_secret_basic']]) {
  test(provider+' registration, invited sign-in, consent and scoped authorization',async t=>{
    const f=fixture(t);
    const protectedResource=await(await f.call('/.well-known/oauth-protected-resource/mcp')).json();
    assert.deepEqual(protectedResource.authorization_servers,[origin]);assert.equal(protectedResource.resource,resource);
    const metadata=await(await f.call('/.well-known/oauth-authorization-server')).json();
    assert.equal(metadata.issuer,origin);assert.deepEqual(metadata.code_challenge_methods_supported,['S256']);
    await assert.rejects(f.verify(),e=>e.status===401 && e.headers['WWW-Authenticate'].includes('/.well-known/oauth-protected-resource/mcp'));
    const registered=await f.register(uri,method);assert.equal(registered.status,201);const c=await registered.json();
    const fields=f.fields(c,uri);
    assert.equal(new URL((await f.call('/oauth/authorize?'+fields)).headers.get('Location'),origin).pathname,'/edit');
    const consentPage=await f.call('/oauth/authorize?'+fields,{headers:{Cookie:'session=owner'}});
    assert.equal(consentPage.headers.get('Referrer-Policy'),'strict-origin');
    const consentHtml=await consentPage.text();
    assert.match(consentHtml,/Allow access/);
    assert.doesNotMatch(consentHtml,/class="(?:home-)?brand"|lockup\.svg/);
    const consentResponse=await f.consent(fields);
    assert.equal(consentResponse.headers.get('Referrer-Policy'),'no-referrer');
    const codeUrl=new URL(consentResponse.headers.get('Location'));
    assert.equal(codeUrl.origin+codeUrl.pathname,uri);assert.equal(codeUrl.searchParams.get('iss'),origin);assert.equal(codeUrl.searchParams.get('state'),'xyz');
    const code=codeUrl.searchParams.get('code');assert.ok(code);
    assert.equal((await f.exchange(c,uri,code,{code_verifier:'b'.repeat(64)})).status,400);
    assert.equal((await f.exchange(c,uri,code,{resource:origin+'/wrong'})).status,400);
    const exchanged=await f.exchange(c,uri,code);assert.equal(exchanged.status,200);const tokens=await exchanged.json();
    const actor=(await f.verify(tokens.access_token)).actor;
    assert.equal(editorIdentity(actor),editorIdentity({subject:'google-42'}));
    await assert.rejects(f.verify(tokens.access_token,'write'),e=>e.code==='insufficient_scope');
    assert.ok(!f.db.prepare('SELECT digest FROM turnkey_oauth_tokens').all().some(r=>[code,tokens.access_token,tokens.refresh_token].includes(r.digest)));
    assert.equal((await f.exchange(c,uri,code)).status,400);
    await assert.rejects(f.verify(tokens.access_token),e=>e.status===401);
  });
}

test('consent cannot issue credentials after the browser session ends during authorization',async t=>{
  const {config, db} = fixture(t);
  const server = createAccountOAuth({...config, homes:() => [],
    getEditor:() => ({subject:'reader',isCurrent:() => false})});
  const f = clientFixture(server,'/mcp','/oauth/account');
  const client = await (await f.register(chatgpt)).json();
  const response = await f.consent(f.fields(client,chatgpt));
  const result = new URL(response.headers.get('Location')).searchParams;
  assert.equal(result.get('error'),'access_denied');
  assert.equal(result.has('code'),false);
  assert.equal(db.prepare('SELECT 1 FROM turnkey_oauth_grants').all().length,0);
  assert.equal(db.prepare('SELECT 1 FROM turnkey_oauth_tokens').all().length,0);
});

test('standalone discovery and challenges follow the requested route while existing credentials survive an upgrade',async t=>{
  const old=fixture(t,'/api/mcp');
  const client=await(await old.register(claude)).json();
  const fields=old.fields(client,claude);
  const code=new URL((await old.consent(fields)).headers.get('Location')).searchParams.get('code');
  const tokens=await(await old.exchange(client,claude,code)).json();
  const current=createProjectOAuth(old.config);
  const get=path=>current.handle(new Request(origin+path));
  const metadata='/.well-known/oauth-protected-resource';
  assert.equal((await(await get(metadata)).json()).resource,resource);
  assert.equal(current.matches(metadata+'/mcp/'),false);
  for(const path of ['/mcp','/api/mcp']) {
    assert.equal(current.matches(metadata+path),true);
    assert.equal((await(await get(metadata+path)).json()).resource,origin+path);
    const verify=(token,action='read')=>current.authorize(new Request(origin+path,{
      headers:token?{Authorization:'Bearer '+token}:{},
    }),{projectId:'fern',action});
    const challenge='resource_metadata="'+origin+metadata+path+'"';
    await assert.rejects(verify(),e=>e.status===401 && e.headers['WWW-Authenticate'].includes(challenge));
    assert.equal((await verify(tokens.access_token)).actor.id,'google-42');
    await assert.rejects(verify(tokens.access_token,'write'),e=>e.status===403 && e.headers['WWW-Authenticate'].includes(challenge));
  }
  const consent=await current.handle(new Request(origin+'/oauth/authorize?'+fields,{headers:{Cookie:'session=owner'}}));
  assert.ok((await consent.text()).includes('name="resource" value="'+origin+'/api/mcp"'));
  const refresh=target=>current.handle(new Request(origin+'/oauth/token',{method:'POST',body:new URLSearchParams({
    client_id:client.client_id,grant_type:'refresh_token',refresh_token:tokens.refresh_token,resource:target,
  })}));
  assert.equal((await(await refresh(resource+'/')).json()).error,'invalid_target');
  const renewed=await(await refresh(origin+'/api/mcp')).json();
  assert.equal((await old.verify(renewed.access_token)).actor.id,'google-42');
});

test('only the implicit standalone resource accepts aliases and resource targets must match exactly',async t=>{
  for(const path of [undefined,'/api/mcp','/mcp','/api/projects/fern/mcp']) {
    const f=fixture(t,path);
    const client=await(await f.register(chatgpt)).json();
    const other=path==='/mcp' ? '/api/mcp' : '/mcp';
    const invalid=['/mcp/','/api/mcp?extra=1','/api/projects/other/mcp'];
    if(path) {
      assert.equal(f.server.matches('/.well-known/oauth-protected-resource'+other),false);
      invalid.push(other);
    }
    const fields=f.fields(client,chatgpt);
    const code=new URL((await f.consent(fields)).headers.get('Location')).searchParams.get('code');
    assert.ok(code);
    for(const rejected of invalid) {
      fields.set('resource',origin+rejected);
      const response=new URL((await f.consent(fields)).headers.get('Location'));
      assert.equal(response.searchParams.get('error'),'invalid_target');
      assert.equal((await(await f.exchange(client,chatgpt,code,{resource:origin+rejected})).json()).error,'invalid_target');
    }
    const tokens=await(await f.exchange(client,chatgpt,code)).json();
    assert.equal((await f.verify(tokens.access_token)).actor.id,'google-42');
    if(path) await assert.rejects(f.server.authorize(new Request(origin+other,{headers:{Authorization:'Bearer '+tokens.access_token}}),
      {projectId:'fern',action:'read'}),e=>e.code==='invalid_target');
  }
});

for (const endpoints of ['/oauth','/oauth/account']) {
test('browser consent posts to '+endpoints+' with the exact origin and no OAuth query in the referrer', {
  skip:!process.env.PLAYWRIGHT_MODULE,timeout:30000,
},async t=>{
  const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
  const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  const project=fixture(t);
  const f=endpoints==='/oauth' ? project : clientFixture(createAccountOAuth({...project.config,homes:()=>[]}),'/mcp',endpoints);
  const client=await(await f.register(chatgpt)).json();
  const url=origin+endpoints+'/authorize?'+f.fields(client,chatgpt,'turnkey:read turnkey:write');
  const consent=await f.call(url,{headers:{Cookie:'session=owner'}});
  await page.route('**/*',async route=>{
    if(route.request().url()===url) return route.fulfill({
      headers:Object.fromEntries(consent.headers),body:await consent.text(),
    });
    return route.fulfill({status:204});
  });
  await page.goto(url);
  assert.equal(await page.getByText(/create new homes/).isVisible(),endpoints==='/oauth/account');
  const posted=page.waitForRequest(r=>r.method()==='POST');
  await page.getByRole('button',{name:'Allow access'}).click();
  const request=await posted,headers=await request.allHeaders();
  assert.equal(request.url(),origin+endpoints+'/authorize');
  assert.equal(headers.origin,origin);
  assert.equal(headers.referer,origin+'/');
  const response=await f.post(request.url(),request.postData(),{Cookie:'session=owner',Origin:headers.origin});
  assert.equal(response.status,303);
  assert.ok(new URL(response.headers.get('Location')).searchParams.has('code'));
});
}

test('rotates refresh credentials, prevents grant reuse and checks live membership on every operation',async t=>{
  const f=fixture(t),c=await(await f.register(claude)).json();
  async function connect() {
    const fields=f.fields(c,claude,'turnkey:read turnkey:write offline_access');
    const next=new URL((await f.consent(fields)).headers.get('Location'));
    return (await f.exchange(c,claude,next.searchParams.get('code'))).json();
  }
  const first=await connect();assert.ok((await f.verify(first.access_token,'write')).actor);
  f.advance(3600001);await assert.rejects(f.verify(first.access_token),e=>e.status===401);
  const refresh=value=>f.post('/oauth/token',new URLSearchParams({client_id:c.client_id,grant_type:'refresh_token',refresh_token:value,resource}));
  const renewed=await(await refresh(first.refresh_token)).json();assert.ok((await f.verify(renewed.access_token)).actor);
  assert.equal((await refresh(first.refresh_token)).status,400);await assert.rejects(f.verify(renewed.access_token),e=>e.status===401);
  const next=await connect();
  const revoked=await f.post('/oauth/revoke',new URLSearchParams({client_id:c.client_id,token:next.refresh_token}));
  assert.equal(revoked.status,200);await assert.rejects(f.verify(next.access_token),e=>e.status===401);
  const last=await connect();f.remove();await assert.rejects(f.verify(last.access_token),e=>e.status===401);
  assert.equal((await refresh(last.refresh_token)).status,400);
});

test('restricts callbacks, project, scope, consent origin and token clients',async t=>{
  const f=fixture(t);
  assert.equal((await f.register(claude+'?outside')).status,400);
  const c=await(await f.register(chatgpt)).json(),fields=f.fields(c,chatgpt);
  for(const headers of [{},{Origin:'null'},{Origin:'https://other.example'}]) {
    const form=new URLSearchParams(fields);
    form.set('decision','allow');
    const response=await f.post('/oauth/authorize',form,{Cookie:'session=owner',...headers});
    assert.equal(response.status,403);
    assert.equal(response.headers.has('Location'),false);
  }
  fields.set('scope','turnkey:read owner');
  const scopeFailure=new URL((await f.consent(fields)).headers.get('Location'));
  assert.equal(scopeFailure.searchParams.get('error'),'invalid_scope');assert.equal(scopeFailure.searchParams.get('iss'),origin);
  fields.set('scope','turnkey:read');fields.set('redirect_uri','https://example.net/callback');
  assert.equal((await f.consent(fields)).status,400);
  const good=f.fields(c,chatgpt),code=new URL((await f.consent(good)).headers.get('Location')).searchParams.get('code');
  const other=await(await f.register(chatgpt)).json();
  assert.equal((await f.exchange(other,chatgpt,code)).status,400);
  const tokens=await(await f.exchange(c,chatgpt,code)).json();
  const wrong=createProjectOAuth({...f.config,projectId:'other'});
  await assert.rejects(wrong.authorize(new Request(resource,{headers:{Authorization:'Bearer '+tokens.access_token}}),{projectId:'other',action:'read'}),e=>e.status===401);
});

test('account grants have their own issuer and cannot replace project grants, even at the same URL', async t=>{
  const project=fixture(t,'/mcp');
  let homes=[];
  const account=createAccountOAuth({...project.config,homes:async subject=>{
    assert.equal(subject,'google-42');
    return homes;
  }});
  const path='/oauth/account';
  const f=clientFixture(account,'/mcp',path);
  const info=await(await f.call('/.well-known/oauth-protected-resource/mcp')).json();
  assert.equal(info.resource,resource);
  assert.deepEqual(info.authorization_servers,[origin+path]);
  const metadata=await(await f.call('/.well-known/oauth-authorization-server'+path)).json();
  assert.equal(metadata.issuer,origin+path);
  assert.equal(metadata.authorization_endpoint,origin+path+'/authorize');
  for(const old of ['/oauth/register','/.well-known/oauth-authorization-server','/.well-known/oauth-protected-resource/api/mcp']) {
    assert.equal(account.matches(old),false);
    assert.equal((await f.call(old)).status,404);
  }
  const cookieOnly=new Request(resource,{headers:{Cookie:'session=owner'}});
  await assert.rejects(account.authorize(cookieOnly),e=>e.status===401 &&
    e.headers['WWW-Authenticate'].includes('/.well-known/oauth-protected-resource/mcp'));
  const old=await(await project.register(claude)).json();
  const fields=project.fields(old,claude);
  assert.equal((await f.consent(fields)).status,401);
  const oldCode=new URL((await project.consent(fields)).headers.get('Location')).searchParams.get('code');
  const projectGrant=await(await project.exchange(old,claude,oldCode)).json();
  assert.ok(projectGrant.access_token);
  await assert.rejects(f.verify(projectGrant.access_token),e=>e.status===401);
  for(const [redirect,method,write] of [[claude,'client_secret_post',false],[chatgpt,'none',true]]) {
    const client=await(await f.register(redirect,method)).json();
    const scope=write?'turnkey:read turnkey:write':'turnkey:read';
    const params=f.fields(client,redirect,scope);
    const url=path+'/authorize?'+params;
    const login=new URL((await f.call(url)).headers.get('Location'),origin);
    assert.equal(login.searchParams.get('returnTo'),url);
    const html=await(await f.call(url,{headers:{Cookie:'session=owner'}})).text();
    assert.match(html,/all homes you can access now or in the future/);
    assert.equal(html.includes('save revisions'),write);
    assert.equal(html.includes('create new homes'),write);
    assert.equal(html.includes('Permanent deletion of a managed home requires your explicit confirmation'),write);
    assert.equal(html.includes('name="consent_version"'),write);
    const allowed=new URL((await f.consent(params)).headers.get('Location'));
    assert.equal(allowed.searchParams.get('iss'),origin+path);
    const code=allowed.searchParams.get('code');
    assert.equal((await f.exchange(client,redirect,code,{resource:origin+'/api/mcp'})).status,400);
    const grant=await(await f.exchange(client,redirect,code)).json();
    assert.ok(grant.access_token);
    await assert.rejects(project.verify(grant.access_token),e=>e.status===401);
    const empty=await f.verify(grant.access_token);
    assert.deepEqual(empty,{actor:{id:'google-42'},homes:[],canWrite:write});
    if (!write) await assert.rejects(f.verify(grant.access_token,'write'),e=>e.code==='insufficient_scope');
    homes=[{id:'elm',slug:'elm-tree',name:'Elm'}];
    assert.deepEqual((await f.verify(grant.access_token,write?'write':'read')).homes,homes);
    homes=[];
    assert.deepEqual((await f.verify(grant.access_token)).homes,[]);
    const revoke=await f.post(path+'/revoke',new URLSearchParams({
      client_id:client.client_id,token:grant.refresh_token,...(client.client_secret?{client_secret:client.client_secret}:{}),
    }));
    assert.equal(revoke.status,200);
    await assert.rejects(f.verify(grant.access_token),e=>e.status===401);
  }
  assert.equal((await project.verify(projectGrant.access_token)).actor.id,'google-42');
});

test('only fresh account write consent enables home management across token rotations', async t=>{
  const project=fixture(t);
  const path='/oauth/account';
  const account=clientFixture(createAccountOAuth({...project.config,homes:()=>[],projectMembers:true}),'/mcp',path);
  const client=await(await account.register(chatgpt)).json();
  const write='turnkey:read turnkey:write';
  const fields=account.fields(client,chatgpt,write);
  const html=await(await account.call(path+'/authorize?'+fields,{headers:{Cookie:'session=owner'}})).text();
  const version=html.match(/name="consent_version" value="([^"]+)"/)?.[1];
  assert.equal(version,'homes-v3');
  assert.match(html,/review and decide access requests/);
  async function issue(f,client,params) {
    const callback=new URL((await f.consent(params)).headers.get('Location'));
    return (await f.exchange(client,chatgpt,callback.searchParams.get('code'))).json();
  }
  // An already open consent page lacks a version. Its grant retains design
  // write access even after refresh, without acquiring new permissions.
  for (const consent of [null,'homes-v1','homes-v2',version]) {
    const params=new URLSearchParams(fields);
    if (consent) params.set('consent_version',consent);
    const tokens=await issue(account,client,params);
    const members = consent === 'homes-v2' || consent === version;
    const expected={actor:{id:'google-42'},homes:[],canWrite:true,...(consent && {canManageHomes:true}),
      ...(members && {canManageProjectMembers:true}),...(consent===version && {canManageSharing:true})};
    assert.deepEqual(await account.verify(tokens.access_token,'write'),expected);
    async function checkRights(token) {
      const check = permission=>account.server.creationCheck('Bearer '+token,'google-42',permission);
      assert.equal((await check(true))(),members);
      assert.equal((await check('sharing'))(),consent===version);
    }
    await checkRights(tokens.access_token);
    const watch=await account.server.eventGrant('Bearer '+tokens.access_token);
    assert.ok(account.server.eventGrantActive(watch));
    const renewed=await(await account.post(path+'/token',new URLSearchParams({
      client_id:client.client_id, grant_type:'refresh_token',refresh_token:tokens.refresh_token,consent_version:version,
    }))).json();
    assert.deepEqual(await account.verify(renewed.access_token),expected);
    await checkRights(renewed.access_token);
    assert.deepEqual(await account.server.eventGrant('Bearer '+renewed.access_token),watch);
    await account.post(path+'/revoke',new URLSearchParams({client_id:client.client_id,token:renewed.refresh_token}));
    assert.equal(account.server.eventGrantActive(watch),false);
  }
  const readOnly=account.fields(client,chatgpt);
  readOnly.set('consent_version',version);
  const readGrant=await issue(account,client,readOnly);
  assert.deepEqual(await account.verify(readGrant.access_token),{actor:{id:'google-42'},homes:[],canWrite:false});

  const projectClient=await(await project.register(chatgpt)).json();
  const projectFields=project.fields(projectClient,chatgpt,write);
  const page=await project.call('/oauth/authorize?'+projectFields,{headers:{Cookie:'session=owner'}});
  assert.doesNotMatch(await page.text(),/name="consent_version"/);
  projectFields.set('consent_version',version);
  const projectGrant=await issue(project,projectClient,projectFields);
  assert.deepEqual(await project.verify(projectGrant.access_token,'write'),{actor:{id:'google-42'}});
});

// https://developers.openai.com/plugins/build/auth#redirect-url
test('only the account issuer accepts the single configured ChatGPT directory callback',async t=>{
  const base=fixture(t), path='/oauth/account';
  const uri='https://chatgpt.com/connector/oauth/Sample_9-Xa2';
  const account=chatgptCallback=>clientFixture(createAccountOAuth({
    ...base.config,homes:()=>[],chatgptCallback,
  }),'/mcp',path);
  const f=account(uri);
  const registration=await f.register(uri,'client_secret_basic');
  assert.equal(registration.status,201);
  const client=await registration.json();
  assert.equal(client.client_name,'ChatGPT');
  assert.deepEqual(client.redirect_uris,[uri]);
  assert.equal((await account().register(uri)).status,400);
  const project=clientFixture(createProjectOAuth({...base.config,chatgptCallback:uri}));
  assert.equal((await project.register(uri)).status,400);
  assert.throws(()=>account(chatgpt),/ChatGPT callback/);
  const invalid=['',null,123,[uri],uri.replace('https:','http:'),
    uri.replace('chatgpt.com','chatgpt.com.example'),uri.replace('chatgpt.com','user@chatgpt.com'),
    uri.replace('chatgpt.com','chatgpt.com:443'),uri.replace('Sample_9-Xa2',''),
    uri.replace('Sample_9-Xa2','x'.repeat(129)),uri+'/extra',uri+'/',uri+'?x=1',uri+'#frag',uri+'%2f',uri+'\n'];
  for(const value of invalid) {
    assert.throws(()=>account(value),/ChatGPT callback/);
    assert.equal((await (await f.register(value)).json()).error,'invalid_redirect_uri');
  }
  const dual=await f.call(path+'/register',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({redirect_uris:[chatgpt,uri]})});
  assert.equal((await dual.json()).error,'invalid_redirect_uri');
  assert.equal((await f.register(uri.toLowerCase())).status,400);
  assert.equal((await f.consent(f.fields(client,chatgpt))).status,400);
  const callback=new URL((await f.consent(f.fields(client,uri))).headers.get('Location'));
  assert.equal(callback.origin+callback.pathname,uri);
  assert.equal(callback.searchParams.get('iss'),origin+path);
  const code=callback.searchParams.get('code');
  assert.ok(code);
  const nextUri=uri+'B', rotated=account(nextUri);
  assert.equal((await rotated.register(nextUri)).status,201);
  assert.equal((await rotated.register(uri)).status,400);
  assert.equal((await rotated.consent(rotated.fields(client,nextUri))).status,401);
  assert.equal((await rotated.exchange(client,nextUri,code)).status,401);
  assert.equal((await f.exchange(client,chatgpt,code)).status,400);
  const grant=await (await account(uri).exchange(client,uri,code)).json();
  assert.equal((await f.verify(grant.access_token)).actor.id,'google-42');
  assert.equal((await f.server.eventGrant('Bearer '+grant.access_token)).chatgpt,true);
});

// https://developers.openai.com/plugins/build/auth#echo-the-resource-parameter-throughout-the-oauth-flow
// The directory can omit resource. This compatibility case is narrower than
// changing the resource requirement for every registered ChatGPT client.
test('the directory account client defaults an absent authorization resource on GET only',async t=>{
  const {config}=fixture(t), path='/oauth/account';
  const uri='https://chatgpt.com/connector/oauth/Example_9-Xa';
  const f=clientFixture(createAccountOAuth({...config,chatgptCallback:uri,homes:()=>[]}),'/mcp',path);
  const client=await (await f.register(uri)).json();
  const fields=f.fields(client,uri);
  fields.delete('resource');
  const page=await f.call(path+'/authorize?'+fields,{headers:{Cookie:'session=owner'}});
  assert.equal(page.status,200);
  const form=new URLSearchParams();
  for (const [,name,value] of (await page.text()).matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g))
    form.append(name,value);
  assert.deepEqual(form.getAll('resource'),[resource]);
  const rejected=new URL((await f.consent(fields)).headers.get('Location'));
  assert.equal(rejected.searchParams.get('error'),'invalid_target');
  assert.equal(rejected.searchParams.has('code'),false);
  const callback=new URL((await f.consent(form)).headers.get('Location'));
  assert.equal(callback.origin+callback.pathname,uri);
  assert.equal(callback.searchParams.get('state'),'xyz');
  const grant=await (await f.exchange(client,uri,callback.searchParams.get('code'))).json();
  assert.equal(grant.scope,'turnkey:read');
  assert.equal((await f.verify(grant.access_token)).actor.id,'google-42');
});

test('the directory account client can redeem a valid code without the resource parameter',async t=>{
  const {config}=fixture(t), path='/oauth/account';
  const uri='https://chatgpt.com/connector/oauth/Example_9-Xa';
  const f=clientFixture(createAccountOAuth({...config,chatgptCallback:uri,homes:()=>[]}),'/mcp',path);
  const client=await (await f.register(uri)).json();
  const callback=new URL((await f.consent(f.fields(client,uri))).headers.get('Location'));
  const exchange=new URLSearchParams({grant_type:'authorization_code',client_id:client.client_id,
    redirect_uri:uri,code:callback.searchParams.get('code'),code_verifier:verifier});
  for (const [key,value] of [['redirect_uri',chatgpt],['code_verifier','b'.repeat(64)]]) {
    const invalid=new URLSearchParams(exchange);
    invalid.set(key,value);
    assert.equal((await (await f.post(path+'/token',invalid)).json()).error,'invalid_grant');
  }
  const response=await f.post(path+'/token',exchange);
  assert.equal(response.status,200);
  const grant=await response.json();
  assert.equal(grant.scope,'turnkey:read');
  assert.equal((await f.verify(grant.access_token)).actor.id,'google-42');
  await assert.rejects(f.verify(grant.access_token,'write'),e=>e.status===403);
});

test('an explicit resource must be unique and exact throughout directory OAuth, including older grants',async t=>{
  const {config}=fixture(t), path='/oauth/account';
  const uri='https://chatgpt.com/connector/oauth/Example_9-Xa';
  const account=()=>clientFixture(createAccountOAuth({...config,chatgptCallback:uri,homes:()=>[]}),'/mcp',path);
  const before=account(),client=await (await before.register(uri)).json();
  const fields=before.fields(client,uri);
  const code=async ()=>new URL((await before.consent(fields)).headers.get('Location')).searchParams.get('code');
  const grant=await (await before.exchange(client,uri,await code())).json();
  const exchange=new URLSearchParams({grant_type:'authorization_code',client_id:client.client_id,
    redirect_uri:uri,code:await code(),code_verifier:verifier});
  const refresh=new URLSearchParams({grant_type:'refresh_token',client_id:client.client_id,refresh_token:grant.refresh_token});
  const current=account();
  for (const values of [[''],[' '],[origin+'/api/mcp'],[resource+'/'],['https://other.example/mcp'],
    [resource,resource],[resource,''],['',resource]]) {
    const malformed=source=>{
      const result=new URLSearchParams(source);
      result.delete('resource');
      for (const value of values) result.append('resource',value);
      return result;
    };
    const expected=values.length>1?'invalid_request':'invalid_target';
    const input=malformed(fields);
    const form=new URLSearchParams(input);
    form.set('decision','allow');
    // Preserve duplicate fields on the wire for both authorization methods.
    for (const response of [
      await current.call(path+'/authorize?'+input,{headers:{Cookie:'session=owner'}}),
      await current.post(path+'/authorize',form,{Cookie:'session=owner',Origin:origin}),
    ]) {
      const callback=new URL(response.headers.get('Location'));
      assert.equal(callback.searchParams.get('error'),expected);
      assert.equal(callback.searchParams.has('code'),false);
    }
    for (const request of [exchange,refresh]) {
      const failure=await current.post(path+'/token',malformed(request));
      assert.equal(failure.status,400);
      assert.equal((await failure.json()).error,expected);
    }
  }
  assert.equal((await current.verify(grant.access_token)).actor.id,'google-42');
  const fresh=await (await current.post(path+'/token',refresh)).json();
  assert.equal((await current.verify(fresh.access_token)).actor.id,'google-42');
  assert.equal((await current.post(path+'/token',exchange)).status,200);
});

test('stable ChatGPT, Claude, local and project clients still require a resource on authorization and exchange',async t=>{
  const base=fixture(t), path='/oauth/account', project='/oauth/projects/fern', projectResource='/api/projects/fern/mcp';
  const config={...base.config,chatgptCallback:'https://chatgpt.com/connector/oauth/Example_9-Xa',localCallbackPort:41551};
  const account=clientFixture(createAccountOAuth({...config,homes:()=>[]}),'/mcp',path);
  const scoped=clientFixture(createProjectOAuth({...config,issuerPath:project,resourcePath:projectResource}),projectResource,project);
  for (const [f,issuer,uri] of [[account,path,chatgpt],[account,path,claude],[account,path,'http://localhost:41551/callback'],
    [scoped,project,chatgpt],[base,'/oauth',chatgpt]]) {
    const client=await (await f.register(uri)).json();
    const fields=f.fields(client,uri);
    const valid=new URL((await f.consent(fields)).headers.get('Location'));
    const code=valid.searchParams.get('code');
    assert.ok(code);
    fields.delete('resource');
    for (const res of [await f.call(issuer+'/authorize?'+fields,{headers:{Cookie:'session=owner'}}),await f.consent(fields)]) {
      const denied=new URL(res.headers.get('Location'));
      assert.equal(denied.searchParams.get('error'),'invalid_target');
      assert.equal(denied.searchParams.has('code'),false);
    }
    const exchange=await f.post(issuer+'/token',new URLSearchParams({grant_type:'authorization_code',
      client_id:client.client_id,redirect_uri:uri,code,code_verifier:verifier}));
    assert.equal((await exchange.json()).error,'invalid_target');
    assert.equal((await f.exchange(client,uri,code)).status,200);
  }
});

test('enabling a directory callback preserves stable ChatGPT account clients and refresh grants',async t=>{
  const base=fixture(t), path='/oauth/account';
  const account=chatgptCallback=>clientFixture(createAccountOAuth({
    ...base.config,homes:()=>[],chatgptCallback,
  }),'/mcp',path);
  const before=account(),client=await (await before.register(chatgpt)).json();
  const callback=new URL((await before.consent(before.fields(client,chatgpt))).headers.get('Location'));
  const grant=await (await before.exchange(client,chatgpt,callback.searchParams.get('code'))).json();
  const uri='https://chatgpt.com/connector/oauth/Demo_9-Z_5ca';
  const after=account(uri);
  assert.equal((await after.register(chatgpt)).status,201);
  assert.equal((await after.consent(after.fields(client,uri))).status,400);
  assert.equal((await after.verify(grant.access_token)).actor.id,'google-42');
  const renewed=await after.post(path+'/token',new URLSearchParams({
    client_id:client.client_id,grant_type:'refresh_token',refresh_token:grant.refresh_token,resource,
  }));
  assert.equal(renewed.status,200);
  assert.equal((await after.verify((await renewed.json()).access_token)).actor.id,'google-42');
});

// https://code.claude.com/docs/en/mcp#use-a-fixed-oauth-callback-port
test('native clients use only the configured localhost port, with consent and PKCE',async t=>{
  const base=fixture(t), uri='http://localhost:41551/callback';
  assert.equal((await base.register(uri)).status,400);
  const account=port=>clientFixture(createAccountOAuth({...base.config,homes:()=>[],localCallbackPort:port}),'/mcp','/oauth/account');
  assert.throws(()=>account('41551@example.org'),/callback port/);
  const f=account('41551');
  for (const redirect of [uri+'/extra',uri+'?q=1',uri.replace('localhost','localhost.example'),uri.replace('41551','41552')])
    assert.equal((await f.register(redirect)).status,400);
  const client=await (await f.register(uri)).json();
  assert.match(client.client_name,/Local MCP client/);
  const fields=f.fields(client,uri);
  const allowed=await f.consent(fields);
  const callback=new URL(allowed.headers.get('Location'));
  assert.equal(callback.origin+callback.pathname,uri);
  const code=callback.searchParams.get('code');
  assert.equal((await account(41552).exchange(client,uri,code)).status,401);
  assert.equal((await f.exchange(client,uri,code,{code_verifier:'z'.repeat(64)})).status,400);
  const token=await (await f.exchange(client,uri,code)).json();
  assert.equal((await f.verify(token.access_token)).actor.id,'google-42');
});
