import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {chmod,mkdtemp,readdir,readFile,rm,stat,symlink,writeFile} from 'node:fs/promises';
import {createServer,get} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {accountCommand} from '../bin/api.mjs';
import {worktree} from '../bin/worktree.mjs';
import {homeApp,origin} from './fixtures/home-app.mjs';

const resource=origin+'/mcp';

function env(t,settings) {
  for(const [key,value] of Object.entries(settings)) {
    const set=v=>v===undefined?delete process.env[key]:process.env[key]=v;
    const before=process.env[key];
    t.after(()=>set(before));
    set(value);
  }
}

async function fixture(t) {
  const home=await mkdtemp(join(tmpdir(),'turnkey-login-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  env(t,{HOME:home,TURNKEY_ORIGIN:origin,TURNKEY_MCP_TOKEN:undefined,TURNKEY_MCP_URL:undefined});
  const listener=createServer();
  listener.listen(0,'127.0.0.1');
  await once(listener,'listening');
  const {port}=listener.address();
  await new Promise(resolve=>listener.close(resolve));

  const app=homeApp(t);
  app.env.MCP_LOCAL_CALLBACK_PORT=String(port);
  const cookie=await app.login('owner');
  const {project:{id:projectId}}=await app.directory.changeHome('owner','create',{
    name:'Courtyard',slug:'courtyard',requestId:'create-courtyard',
  });
  const authorize=async(token,action='read')=>{
    const grant=await app.directory.authorizeAccount('Bearer '+token,action);
    if(!grant.actor) throw Object.assign(Error(grant.message),grant);
    return grant;
  };
  let rotations=0;
  const urls=[];
  globalThis.fetch.mock.mockImplementation(async (url,init)=>{
    const request=new Request(url,init);
    assert.equal(request.redirect,'error');
    const {pathname,search,origin:destination}=new URL(request.url);
    assert.equal(destination,origin);
    if(init.body?.get?.('grant_type')==='refresh_token') rotations++;
    urls.push(pathname+search);
    if(pathname!=='/mcp') return app.request(url,init);
    // Worktree file contents are synthetic. Authenticate through the directory.
    const token=request.headers.get('authorization')?.slice(7);
    await authorize(token);
    assert.equal(request.method,'POST');
    const data=await request.json();
    const {name}=data.params;
    const result={
      list_branches:{branches:[{name:'main',headRevisionId:'r1'}]},
      open_working_copy:{workingCopyId:'copy',draftVersion:0,baseRevisionId:'r1',sourceCommit:'base'},
      list_working_files:{entries:[]},review_working_copy:{reportId:'review'}
    }[name];
    if(name==='open_working_copy') await authorize(token,'write');
    assert.ok(result);
    return Response.json({result:{structuredContent:result}});
  });

  function callback(url,host='localhost:'+port) {
    return new Promise((resolve,reject)=>{
      const req=get({hostname:'127.0.0.1',port,path:url.pathname+url.search,headers:{Host:host}},res=>{
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error',reject);
    });
  }
  async function signIn({write=false,deny=false,check=false}={}) {
    let show;
    const shown=new Promise(resolve=>{show=resolve;});
    const log=t.mock.method(console,'error',line=>show(new URL(line.split('\n').at(-1))));
    const pending=accountCommand('login',['--callback-port',String(port),...(write?['--write']:[])]);
    const url=await Promise.race([shown,pending]);
    log.mock.restore();
    assert.equal(url.origin+url.pathname,origin+'/oauth/account/authorize');
    const params=url.searchParams;
    assert.equal(params.get('resource'),resource);
    assert.equal(params.get('scope'),write?'turnkey:read turnkey:write':'turnkey:read');
    assert.equal(params.get('code_challenge_method'),'S256');
    assert.equal(params.get('redirect_uri'),'http://localhost:'+port+'/callback');
    const page=await app.request(url,{headers:{Cookie:cookie}});
    const form=new URLSearchParams();
    for(const [,name,value] of (await page.text()).matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g))
      form.append(name,value);
    form.set('decision',deny?'deny':'allow');
    const consent=await app.request(url.pathname,{method:'POST',headers:{Origin:origin,Cookie:cookie},body:form});
    const location=new URL(consent.headers.get('Location'));
    if(check) {
      for(const [key,value] of [['state','wrong'],['iss','https://wrong.invalid']]) {
        const invalid=new URL(location);
        invalid.searchParams.set(key,value);
        assert.equal(await callback(invalid),400);
      }
      assert.equal(await callback(location,'not-localhost.invalid'),400);
    }
    const result=deny?assert.rejects(pending,/cancelled/):pending;
    assert.equal(await callback(location),deny?400:200);
    return result;
  }
  const directory=join(home,'.turnkey');
  const file=async()=>join(directory,(await readdir(directory)).find(name=>name.endsWith('.json')));
  const stored=async()=>JSON.parse(await readFile(await file(),'utf8'));
  const expire=async()=>writeFile(await file(),JSON.stringify({...await stored(),expiresAt:1}));
  return {home,projectId,directory,signIn,file,stored,expire,authorize,urls,rotations:()=>rotations};
}

test('account CLI uses the Turnkey issuer, validates the callback, rotates once and revokes on logout',async t=>{
  const f=await fixture(t);
  await f.signIn({deny:true});
  await assert.rejects(accountCommand('api',['list_homes']),/turnkey login/);
  assert.deepEqual(await f.signIn({check:true}),{origin,scope:'turnkey:read'});
  const initial=await f.stored();
  await assert.rejects(f.authorize(initial.accessToken,'write'),e=>e.code==='insufficient_scope');
  assert.equal((await stat(f.directory)).mode & 0o777,0o700);
  assert.equal((await stat(await f.file())).mode & 0o777,0o600);
  await assert.rejects(accountCommand('api',['list_homes','--origin','https://other.invalid']),/turnkey login/);
  await f.expire();
  const results=await Promise.all(Array.from({length:4},()=>accountCommand('api',['list_homes'])));
  for(const result of results) assert.equal(result.homes[0].projectId,f.projectId);
  assert.equal(f.rotations(),1);
  const next=await f.stored();
  assert.notEqual(next.refreshToken,initial.refreshToken);
  assert.notEqual(next.accessToken,initial.accessToken);
  const spec=await accountCommand('api',['openapi','--project-id',f.projectId]);
  assert.equal(spec.openapi,'3.1.0');
  assert.ok(spec.paths['/api/v1/list_branches']);
  assert.equal(f.urls.at(-1),'/api/v1/openapi.json?projectId='+f.projectId);
  assert.deepEqual(await accountCommand('logout',[]),{origin,loggedOut:true});
  assert.deepEqual(await readdir(f.directory),[]);
  await assert.rejects(f.authorize(next.accessToken),e=>e.status===401);
});

test('worktree uses the account grant only for the selected endpoint and refreshes it without writing secrets to Git',async t=>{
  const f=await fixture(t);
  assert.deepEqual(await f.signIn({write:true}),{origin,scope:'turnkey:read turnkey:write'});
  const dir=join(f.home,'design');
  const args=['--directory',dir];
  assert.equal((await worktree(['open',...args,'--project-id',f.projectId])).workingCopyId,'copy');
  const meta=join(dir,'.git','turnkey.json');
  const raw=await readFile(meta,'utf8');
  assert.ok(!raw.includes((await f.stored()).accessToken));
  await f.expire();
  assert.equal((await worktree(['review',...args])).reportId,'review');
  assert.equal(f.rotations(),1);
  // Preserve legacy scripts that explicitly bind the token with --endpoint.
  process.env.TURNKEY_MCP_TOKEN=(await f.stored()).accessToken;
  delete process.env.TURNKEY_ORIGIN;
  assert.equal((await worktree(['review',...args,'--endpoint',resource])).reportId,'review');
  await writeFile(meta,raw.replace(origin,'https://wrong.invalid'));
  await assert.rejects(worktree(['review',...args]),/checkout endpoint/);
});

test('account CLI refuses invalid destinations, unsafe credential files and ambiguous input',async t=>{
  const f=await fixture(t);
  for(const value of ['http://courtyard.example','https://evil@courtyard.example',origin+'/path',origin+'?secret=bad'])
    await assert.rejects(accountCommand('api',['openapi','--origin',value]),/HTTPS origin/);
  await assert.rejects(accountCommand('api',['../unsafe']),/turnkey api/);
  await assert.rejects(accountCommand('login',['--callback-port','80']),/localhost port/);
  await f.signIn();
  const input=join(f.home,'data.json');
  await writeFile(input,JSON.stringify({projectId:f.projectId}));
  assert.equal((await accountCommand('api',['list_branches','--input',input])).projectId,f.projectId);
  await assert.rejects(accountCommand('api',['list_branches','--input',input,'--project-id','other']),/must match/);
  const file=await f.file();
  await chmod(file,0o644);
  await assert.rejects(accountCommand('api',['list_homes']),/private file/);
  await rm(file);
  await symlink(input,file);
  await assert.rejects(accountCommand('api',['list_homes']),/private file/);
});

test('CLI subprocess streams clean JSON and preserves structured HTTP errors on stderr',()=>{
  const stub=`globalThis.fetch=async (url,opts)=>{
    if(url.origin!=='${origin}'||opts.headers.Authorization!=='Bearer fixture-token'||opts.redirect!=='error') throw Error('wrong request');
    return url.pathname==='/api/v1/list_branches'?Response.json(JSON.parse(opts.body)):
      Response.json({error:{code:'stale_head',message:'Review changes.',details:{head:'r2'}}},{status:409});
  }`;
  const args=['--import','data:text/javascript,'+encodeURIComponent(stub),'bin/turnkey.mjs','api'];
  const options={encoding:'utf8',env:{...process.env,TURNKEY_ORIGIN:origin,TURNKEY_MCP_URL:resource,TURNKEY_MCP_TOKEN:'fixture-token'}};
  const json=execFileSync(process.execPath,[...args,'list_branches','--input','-'],{...options,input:'{"projectId":"fern"}'});
  assert.deepEqual(JSON.parse(json),{projectId:'fern'});
  const failed=spawnSync(process.execPath,[...args,'apply_project_edits'],options);
  assert.equal(failed.status,1);
  assert.equal(failed.stdout,'');
  assert.deepEqual(JSON.parse(failed.stderr),{error:{code:'stale_head',message:'Review changes.',details:{head:'r2'}}});
  const wrong=spawnSync(process.execPath,[...args,'list_homes','--origin','https://wrong.invalid'],options);
  assert.equal(wrong.status,1);
  assert.match(wrong.stderr,/other than TURNKEY_ORIGIN/);
  delete options.env.TURNKEY_ORIGIN;
  const mcp=spawnSync(process.execPath,[...args,'list_homes','--origin','https://wrong.invalid'],options);
  assert.equal(mcp.status,1);
  assert.match(mcp.stderr,/TURNKEY_MCP_URL/);
  const bound=spawnSync(process.execPath,[...args,'list_branches','--origin',origin],options);
  assert.equal(bound.status,0);
  delete options.env.TURNKEY_MCP_URL;
  const unbound=spawnSync(process.execPath,[...args,'list_branches','--origin',origin],options);
  assert.equal(unbound.status,1);
  assert.equal(unbound.stdout,'');
  assert.match(unbound.stderr,/--origin alone cannot bind/);
});
