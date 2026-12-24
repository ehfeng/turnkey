import assert from 'node:assert/strict';
import test from 'node:test';
import {connectRpc,homeApp,origin} from './fixtures/home-app.mjs';
import {pngBase64,setupArguments} from './fixtures/native-home.mjs';

const memberTools = ['list_home_members','invite_home_member','update_home_member',
  'remove_home_member','cancel_home_invitation'];
const invoke = (rpc,name,args) => rpc('tools/call',{name,arguments:args});

async function call(rpc,name,args={}) {
  const response = await invoke(rpc,name,args);
  assert.equal(response.status,200,name);
  return (await response.json()).result.structuredContent;
}

async function fixture(t) {
  const app = homeApp(t,subject=>({sub:subject,email:subject.replace('unverified-','')+'@example.com',
    email_verified:!subject.startsWith('unverified-')}));
  const ownerCookie = await app.login('owner');
  const owner = await connectRpc(app.request,ownerCookie);
  const {projectId} = await call(owner,'create_home',{name:'Juniper',slug:'juniper',requestId:'juniper'});
  return {...app,owner,ownerCookie,projectId};
}

test('account MCP discovers private membership tools and verifies invitation access on each call',async t=>{
  const {directory,login,owner,ownerCookie,projectId,request} = await fixture(t);
  const {tools} = (await (await owner('tools/list')).json()).result;
  const scoped = await connectRpc(request,ownerCookie,'/api/projects/'+projectId+'/mcp');
  const scopedTools = (await (await scoped('tools/list')).json()).result.tools;
  for (const name of memberTools) {
    const tool = tools.find(tool=>tool.name===name);
    assert.ok(tool);
    assert.ok(!scopedTools.some(tool=>tool.name===name));
    const doc = await call(owner,'get_model_documentation',{projectId,topic:'tool/'+name});
    assert.deepEqual(doc.inputSchema,tool.inputSchema);
    assert.deepEqual(tool.securitySchemes[0].scopes,['turnkey:read','turnkey:write']);
    assert.equal(tool.annotations.readOnlyHint,name==='list_home_members');
  }
  const doc = await call(owner,'get_model_documentation',{projectId});
  assert.deepEqual(doc.workflows.find(flow=>flow.id==='manage_home_members').tools,['list_homes',...memberTools]);
  const invite = {projectId,email:'Casey@Example.com',role:'reviewer'};
  const readOnly = await connectRpc(request,ownerCookie,'/mcp','turnkey:read');
  for (const [tool,args] of [['invite_home_member',invite],['list_home_members',{projectId}]]) {
    const denied = await invoke(readOnly,tool,args);
    assert.equal(denied.status,403);
    assert.match(denied.headers.get('WWW-Authenticate'),/insufficient_scope/);
  }
  const outsider = await connectRpc(request,await login('outsider'));
  assert.equal((await call(outsider,'invite_home_member',invite)).error.code,'unavailable');
  assert.equal((await call(owner,'invite_home_member',{...invite,role:'owner'})).error.code,'invalid_arguments');
  const result = await call(owner,'invite_home_member',invite);
  assert.deepEqual(result.invitation,{email:'casey@example.com',role:'reviewer'});
  assert.equal(result.url,origin+'/juniper');
  const invitationUrl = new URL(result.invitationUrl);
  assert.equal(invitationUrl.origin,origin);
  assert.equal(invitationUrl.pathname,'/auth/google');
  const returnTo = invitationUrl.searchParams.get('returnTo');
  assert.equal(returnTo,'/?projectId='+projectId);
  assert.deepEqual(await call(owner,'invite_home_member',invite),result);
  const members = await call(owner,'list_home_members',{projectId});
  assert.deepEqual(members.invitations,[result.invitation]);
  assert.equal(members.members[0].role,'owner');
  const wrongCookie = await login('unverified-casey',returnTo);
  assert.equal((await request(result.url,{headers:{Cookie:wrongCookie}})).status,404);
  assert.equal(directory.membership('unverified-casey',projectId),null);
  const reviewerCookie = await login('casey',returnTo);
  assert.equal((await request(result.url,{headers:{Cookie:reviewerCookie}})).status,200);
  assert.deepEqual((await call(owner,'list_home_members',{projectId})).invitations,[]);
  assert.equal(directory.membership('casey',projectId).role,'reviewer');
  const reviewer = await connectRpc(request,reviewerCookie);
  assert.equal((await invoke(reviewer,'invite_home_member',invite)).status,403);
  assert.equal((await call(reviewer,'list_homes',{includeArchived:true})).homes[0].role,'reviewer');
  const allowed = directory.authorizeAccount.bind(directory);
  const capability = t.mock.method(directory,'authorizeAccount',async (...args)=>({...await allowed(...args),canManageProjectMembers:false}));
  const cached = await invoke(owner,'invite_home_member',invite);
  assert.equal(cached.status,403);
  assert.equal((await cached.json()).error.data.code,'reauthorization_required');
  capability.mock.restore();
  t.mock.method(directory,'authorizeAccount',async (...args)=>({...await allowed(...args),supportsProjectMembers:undefined}));
  const oldTools = (await (await owner('tools/list')).json()).result.tools;
  assert.ok(oldTools.every(tool=>!memberTools.includes(tool.name)));
  assert.equal((await call(owner,'invite_home_member',invite)).error.code,'unsupported_tool');
});

test('private member roles apply to account and project MCP grants before and after changes',async t=>{
  const {directory,login,owner,projectId,request} = await fixture(t);
  const image = await call(owner,'upload_project_image',{projectId,imageBase64:pngBase64});
  const setup = {projectId,...setupArguments(image.id,{roomId:'lookout',levelId:'upper-deck'})};
  const {revisionId} = await call(owner,'initialize_project',setup);
  await call(owner,'invite_home_member',{projectId,email:'ivy@example.com',role:'reviewer'});
  const cookie = await login('ivy');
  const member = await connectRpc(request,cookie);
  const scoped = await connectRpc(request,cookie,'/api/projects/'+projectId+'/mcp');
  const branch = name=>({projectId,name,fromRevisionId:revisionId,operationId:'branch-'+name});
  for (const rpc of [member,scoped]) {
    assert.equal((await call(rpc,'list_branches',{projectId,includeAccess:true})).canEditDefault,false);
    assert.equal((await invoke(rpc,'create_branch',branch('denied'))).status,403);
    assert.equal((await call(rpc,'get_project_revision',{projectId,revisionId})).id,revisionId);
  }
  // A prior app version forwards account write scope for every listed home.
  const authorize = directory.authorizeAccount.bind(directory);
  const legacyApp = t.mock.method(directory,'authorizeAccount',(authorization,action)=>authorize(authorization,action));
  assert.deepEqual(await call(member,'list_homes'),{homes:[]});
  assert.equal((await call(member,'create_branch',branch('old-app'))).error.code,'project_not_found');
  legacyApp.mock.restore();
  await call(owner,'update_home_member',{projectId,subject:'ivy',role:'admin'});
  assert.equal((await call(member,'create_branch',branch('account'))).branch,'account');
  assert.equal((await invoke(scoped,'create_branch',branch('requires-consent'))).status,403);
  const scopedAdmin = await connectRpc(request,cookie,'/api/projects/'+projectId+'/mcp');
  assert.equal((await call(scopedAdmin,'create_branch',branch('scoped'))).branch,'scoped');
  assert.equal((await invoke(member,'invite_home_member',{projectId,email:'aster@example.com',role:'admin'})).status,403);
  await call(member,'invite_home_member',{projectId,email:'aster@example.com',role:'reviewer'});
  await call(member,'cancel_home_invitation',{projectId,email:'Aster@example.com'});
  assert.deepEqual((await call(member,'list_home_members',{projectId})).invitations,[]);
  const uninvited = await connectRpc(request,await login('aster'));
  assert.deepEqual((await call(uninvited,'list_homes')).homes,[]);
  await call(owner,'update_home_member',{projectId,subject:'ivy',role:'reviewer'});
  for (const rpc of [member,scopedAdmin]) assert.equal((await invoke(rpc,'create_branch',branch('downgraded'))).status,403);
  await call(owner,'remove_home_member',{projectId,subject:'ivy'});
  assert.equal((await call(member,'list_branches',{projectId})).error.code,'project_not_found');
  assert.equal((await invoke(scopedAdmin,'list_branches',{projectId})).status,401);
});
