import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash,randomBytes} from 'node:crypto';
import {connectRpc,homeApp,origin} from './fixtures/home-app.mjs';
import {verifyMapleHouse} from './fixtures/maple-house.mjs';
import {pngBase64} from '../server/maple-house.mjs';

async function signIn({env,request}) {
  const password = randomBytes(32).toString('base64url');
  env.REVIEWER_PASSWORD_SHA256 = createHash('sha256').update(password).digest('hex');
  const response = await request('/auth/reviewer',{method:'POST',headers:{Origin:origin},
    body:new URLSearchParams({username:'reviewer',password})});
  assert.equal(response.status,303);
  assert.equal(response.headers.get('Location'),'/auth/reviewer/home');
  return response.headers.get('Set-Cookie').split(';')[0];
}

test('reviewer OAuth exposes one sample, including the five read workflows, with no access to account operations or public designs', async t => {
  const app = homeApp(t);
  const {request,env,login} = app;
  const owner = await connectRpc(request,await login('owner'));
  const call = async (rpc,name,args={}) => {
    const res = await rpc('tools/call',{name,arguments:args});
    assert.equal(res.status,200,name);
    return (await res.json()).result.structuredContent;
  };
  const other = await call(owner,'create_home',{name:'Spruce',slug:'spruce',requestId:'first'});
  assert.ok(other.projectId);
  env.DESIGN_REQUEST_PROJECTS = [other.projectId];
  env.MCP_EVENT_WEBHOOK_ORIGINS = ['https://example.test'];
  const cookie = await signIn(app);
  const rpc = await connectRpc(request,cookie);
  const {catalog,projectId,head} = await verifyMapleHouse(rpc,origin,'review-maple-house',{reviewer:true});
  const docs = await call(rpc,'get_model_documentation',{projectId,revisionId:head});
  assert.ok(docs.tools.some(tool=>tool.name==='measure_geometry'));
  assert.deepEqual(docs.accountTools.map(tool=>tool.name),['list_homes']);
  assert.equal(docs.capabilities?.designRequests,undefined);
  for (const name of ['create_home','archive_home','delete_home','update_home','get_public_design','publish_design']) {
    assert.ok(!catalog.has(name),name);
    assert.ok((await call(rpc,name,{projectId:other.projectId})).error,name);
  }
  assert.equal((await rpc('events/list')).status,200);
  assert.equal((await (await rpc('events/list')).json()).error.code,-32601);
  for (const name of ['list_branches','get_model_documentation'])
    assert.equal((await call(rpc,name,{projectId:other.projectId})).error.code,'project_not_found');
  assert.equal((await call(owner,'list_branches',{projectId})).error.code,'project_not_found');
  const denied = await rpc('tools/call',{name:'upload_project_image',arguments:{projectId,imageBase64:pngBase64}},
    '/mcp',{'X-Turnkey-Editor':'owner'});
  assert.equal(denied.status,403);
  assert.equal(denied.headers.has('WWW-Authenticate'),false);
  assert.deepEqual((await call(owner,'list_homes')).homes,[other]);
  assert.equal((await request('/api/homes',{method:'POST',headers:{Cookie:cookie,Origin:origin},body:'{}'})).status,403);
  assert.equal((await request('/api/projects/'+projectId+'/branches',{headers:{Cookie:cookie}})).status,404);
  await app.settle();
});

test('the sample page uses the private session and live measurements, fails closed on older directories and never follows a query ID',async t=>{
  const app = homeApp(t);
  const {request,directory} = app;
  const page = '/auth/reviewer/home';
  const cookie = await signIn(app);
  const options = {headers:{Cookie:cookie}};
  assert.equal((await request(page)).headers.get('Location'),'/auth/reviewer');
  const result = await request(page+'?projectId=original',options);
  assert.equal(result.status,200);
  assert.match(result.headers.get('Cache-Control'),/no-store/);
  assert.match(result.headers.get('Content-Security-Policy'),/frame-ancestors 'none'/);
  const html = await result.text();
  assert.match(html,/Maple House/);
  assert.match(html,/12 m²/);
  assert.match(html,/6 m²/);
  assert.match(html,/18 m²/);
  assert.ok(!html.includes('original') && !html.includes(cookie));
  assert.equal((await request(page,{method:'POST',...options})).status,405);
  assert.equal(await (await request(page,{method:'HEAD',...options})).text(),'');
  const rpc = await connectRpc(request,cookie);
  const authorize = directory.authorizeAccount.bind(directory);
  directory.authorizeAccount = async (...args)=>({...await authorize(...args),canWrite:true});
  assert.equal((await rpc('tools/list')).status,403);
  directory.reviewerSession = async ()=>({subject:'owner',reviewer:true,project:{id:'original'}});
  assert.equal((await request(page,options)).status,403);
  directory.reviewerSession = undefined;
  assert.equal((await request(page,options)).status,503);
  await app.settle();
});
