import test from 'node:test';
import assert from 'node:assert/strict';
import {Module} from 'node:module';
import {DatabaseSync} from 'node:sqlite';
import {homeApp} from './fixtures/home-app.mjs';

// Supply only the Worker base class. Exercise the packaged entry point,
// coordinator and membership checks with a local SQLite Durable Object.
function resolve(name, context, next) {
  if (name === 'cloudflare:workers')
    return {shortCircuit:true, url:'data:text/javascript,export class DurableObject {}'};
  return next(name, context);
}
const hooks=Module.registerHooks ? Module.registerHooks({resolve})
  : Module.register('data:text/javascript,'+encodeURIComponent('export '+resolve)); // Node 22.12–22.14
const {default:worker, ProjectCoordinator}=await import('../templates/hosted-source/project-worker.mjs');
hooks?.deregister();

function sourceApp(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const id={name:'loft',equals(other){return other.name===this.name;}};
  const ctx={id,storage:{sql:{exec:(query,...args)=>db.prepare(query).all(...args)},transactionSync:fn=>fn()}};
  const grants=[],challenge='Bearer resource_metadata="https://loft.example/.well-known/oauth-protected-resource/mcp"';
  const env={
    SOURCE_PROJECT_ID:id.name,
    PROJECT_ASSETS:{},
    PROJECTS:{idFromName:name=>({...id,name}),get:()=>coordinator},
    PROJECT_IDENTITY:{fetch(url,{headers,body}) {
      grants.push(JSON.parse(body));
      if(headers.get('Authorization')==='Bearer member') return Response.json({actor:{id:'member'}});
      return new Response(null,{status:headers.has('Authorization')?403:401,headers:{'WWW-Authenticate':challenge,'X-Private':'hidden'}});
    }},
    SITE:{fetch:req=>new Response('site '+new URL(req.url).pathname)}
  };
  const coordinator=new ProjectCoordinator(ctx,env);
  const ping=(path,headers={})=>worker.fetch(new Request('https://loft.example'+path,{
    method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream',...headers},
    body:JSON.stringify({jsonrpc:'2.0',id:8,method:'ping'}),
  }),env);
  const member={Authorization:'Bearer member'};
  return {env,grants,challenge,ping,member};
}

test('the source Worker serves /mcp for its fixed project through the same membership checks',async t=>{
  const {env,grants,challenge,ping,member}=sourceApp(t);
  for(const [headers,status] of [[{},401],[{Authorization:'Bearer outsider'},403]]) {
    const denied=await ping('/mcp',headers);
    assert.equal(denied.status,status);
    assert.equal(denied.headers.get('WWW-Authenticate'),challenge);
    assert.equal(denied.headers.get('X-Private'),null);
  }
  assert.equal((await ping('/mcp',{...member,Origin:'https://other.example'})).status,403);
  for(const path of ['/mcp?projectId=other','/api/projects/loft/mcp']) {
    assert.deepEqual(await (await ping(path,member)).json(),{jsonrpc:'2.0',id:8,result:{}});
    assert.deepEqual(grants.at(-1),{projectId:'loft',action:'read',tool:'mcp'});
  }
  for(const path of ['/api/mcp','/api/projects/other/mcp','/mcp/other'])
    assert.equal(await (await ping(path)).text(),'site '+path);
  env.HOME_DIRECTORY={};
  assert.equal(await (await ping('/mcp')).text(),'site /mcp');
});

test('the direct source API closes while the home is archived even if its identity service still grants access',async t=>{
  const {env,grants,ping,member}=sourceApp(t);
  const {directory,env:{HOME_DIRECTORY,HOME_OBJECT}}=homeApp(t);
  Object.assign(env,{HOME_DIRECTORY,HOME_OBJECT});
  const projectId=env.SOURCE_PROJECT_ID;
  directory.registerHome({id:projectId,name:'Loft',slug:'loft',members:[{subject:'member',role:'owner'}]});
  const branches=(method='GET')=>worker.fetch(new Request('https://loft.example/api/projects/loft/branches',{
    method,headers:{...member,'Content-Type':'application/json'},body:method==='POST'?'{}':undefined,
  }),env);
  assert.equal((await branches()).status,200);
  assert.equal(grants.length,1);
  await directory.changeHome('member','archive_home',{projectId});
  assert.equal(directory.projectById(projectId),null);
  assert.equal((await branches()).status,404);
  assert.equal((await branches('POST')).status,404);
  assert.equal((await ping('/api/projects/loft/mcp',member)).status,404);
  assert.equal(grants.length,1);
  await directory.changeHome('member','restore_home',{projectId});
  assert.equal((await branches()).status,200);
  assert.equal(grants.length,2);
});

test('the standalone source Worker denies siblings before selecting a project or asking for membership',async t=>{
  const {env,member,grants}=sourceApp(t);
  const calls=[];
  env.PROJECTS.idFromName=id=>calls.push(id);
  for(const path of ['/mcp','/api/projects/loft/mcp','/api/projects/loft/session','/api/projects/loft/branches/main/subscribe']) {
    for(const headers of [{'Sec-Fetch-Site':'same-site'},{Origin:'https://fork.loft.example'},
        {Referer:'https://fork.loft.example/'},{Upgrade:'websocket',Origin:'null'}]) {
      const request=new Request('https://loft.example'+path,{headers:{...member,...headers}});
      assert.equal((await worker.fetch(request,env)).status,403);
    }
  }
  assert.deepEqual(calls,[]);
  assert.deepEqual(grants,[]);
});
