import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {createProjectOAuth} from '../server/project-oauth.mjs';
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
  const server=createProjectOAuth({...config,resourcePath});
  const resource=origin+(resourcePath ?? '/mcp');
  const call=(path,opts)=>server.handle(new Request(new URL(path,origin),opts));
  const post=(path,form,headers={})=>call(path,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded',...headers},body:form});
  const register=(redirect,method='none')=>call('/oauth/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({redirect_uris:[redirect],token_endpoint_auth_method:method})});
  const fields=(client,redirect,scope='turnkey:read')=>new URLSearchParams({response_type:'code',client_id:client.client_id,redirect_uri:redirect,resource,scope,state:'xyz',code_challenge_method:'S256',code_challenge:challenge});
  async function consent(params) {
    return post('/oauth/authorize',new URLSearchParams({...Object.fromEntries(params),decision:'allow'}),{Cookie:'session=owner',Origin:origin});
  }
  const exchange=(c,redirect,code,extra={})=>{
    const fields={grant_type:'authorization_code',redirect_uri:redirect,code,code_verifier:verifier,resource,...extra};
    if(c.token_endpoint_auth_method==='client_secret_basic')return post('/oauth/token',new URLSearchParams(fields),{Authorization:'Basic '+btoa(c.client_id+':'+c.client_secret)});
    return post('/oauth/token',new URLSearchParams({...fields,client_id:c.client_id,...(c.client_secret?{client_secret:c.client_secret}:{})}));
  };
  const verify=(token,action='read')=>server.authorize(new Request(resource,{headers:token?{Authorization:'Bearer '+token}:{}}),{projectId:'fern',action});
  return {db,config,server,call,post,register,fields,consent,exchange,verify,remove:()=>{member=false;},advance:n=>{time+=n;}};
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
    assert.match(await consentPage.text(),/Allow access/);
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

test('a browser submits consent with the exact origin and no OAuth query in the referrer', {
  skip:!process.env.PLAYWRIGHT_MODULE,timeout:30000,
},async t=>{
  const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
  const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  const f=fixture(t),client=await(await f.register(chatgpt)).json();
  const url=origin+'/oauth/authorize?'+f.fields(client,chatgpt);
  const consent=await f.call(url,{headers:{Cookie:'session=owner'}});
  await page.route('**/*',async route=>{
    if(route.request().url()===url) return route.fulfill({
      headers:Object.fromEntries(consent.headers),body:await consent.text(),
    });
    return route.fulfill({status:204});
  });
  await page.goto(url);
  const posted=page.waitForRequest(r=>r.method()==='POST');
  await page.getByRole('button',{name:'Allow access'}).click();
  const request=await posted,headers=await request.allHeaders();
  assert.equal(request.url(),origin+'/oauth/authorize');
  assert.equal(headers.origin,origin);
  assert.equal(headers.referer,origin+'/');
  const response=await f.post(request.url(),request.postData(),{Cookie:'session=owner',Origin:headers.origin});
  assert.equal(response.status,303);
  assert.ok(new URL(response.headers.get('Location')).searchParams.has('code'));
});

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
