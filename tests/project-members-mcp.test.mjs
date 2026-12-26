import assert from 'node:assert/strict';
import test from 'node:test';
import {accountSessionDigest} from '../server/account-google.mjs';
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
  await call(owner,'update_home_member',{projectId,subject:'ivy',role:'contributor'});
  assert.equal(directory.membership('ivy',projectId).role,'contributor');
  assert.equal((await call(member,'create_branch',branch('edited'))).branch,'edited');
  assert.equal((await invoke(member,'list_home_members',{projectId})).status,403);
  assert.equal((await invoke(member,'invite_home_member',{projectId,email:'aster@example.com',role:'reviewer'})).status,403);
  assert.equal((await invoke(member,'list_home_sharing',{projectId})).status,403);
  assert.equal((await request('/settings/project-members?projectId='+projectId,{headers:{Cookie:cookie}})).status,404);
  await call(owner,'update_home_member',{projectId,subject:'ivy',role:'admin'});
  assert.equal((await call(member,'create_branch',branch('account'))).branch,'account');
  assert.equal((await invoke(scoped,'create_branch',branch('requires-consent'))).status,403);
  const scopedAdmin = await connectRpc(request,cookie,'/api/projects/'+projectId+'/mcp');
  assert.equal((await call(scopedAdmin,'create_branch',branch('scoped'))).branch,'scoped');
  assert.equal((await invoke(member,'invite_home_member',{projectId,email:'aster@example.com',role:'admin'})).status,403);
  assert.equal((await invoke(member,'invite_home_member',{projectId,email:'aster@example.com',role:'contributor'})).status,403);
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

test('private MCP view links pin the camera and require current project membership and consent',async t=>{
  const {directory,request,owner,ownerCookie,projectId,settle} = await fixture(t);
  const image = await call(owner,'upload_project_image',{projectId,imageBase64:pngBase64});
  const setup = {projectId,...setupArguments(image.id,{roomId:'meadow',levelId:'terrace'})};
  const {revisionId} = await call(owner,'initialize_project',setup);
  await settle();
  const pose = {position:[7,2,-4],target:[1,1,0],zoom:1.3};
  const view = {revisionId,scope:'room/meadow',view:'3d',pose};
  const args = {projectId,view};
  const {tools} = (await (await owner('tools/list')).json()).result;
  const doc = await call(owner,'get_model_documentation',{projectId});
  const group = doc.workflows.find(flow=>flow.id==='share_home_view');
  assert.deepEqual(group.tools,['create_view_link','list_home_sharing','cancel_home_invitation','revoke_public_view']);
  assert.ok(!tools.some(tool=>tool.name==='send_view_invitation'));
  for (const name of group.tools) {
    const tool = tools.find(tool=>tool.name===name);
    const schema = await call(owner,'get_model_documentation',{projectId,topic:'tool/'+name});
    assert.deepEqual(schema.inputSchema,tool.inputSchema);
    assert.deepEqual(tool.securitySchemes[0].scopes,['turnkey:read','turnkey:write']);
  }
  const reader = await connectRpc(request,ownerCookie,'/mcp','turnkey:read');
  assert.equal((await invoke(reader,'list_home_sharing',{projectId})).status,403);
  assert.equal((await invoke(reader,'create_view_link',args)).status,403);
  for (const invalid of [{revisionId:'missing'},{scope:'javascript:alert(1)'},{pose:{...pose,zoom:0}},
    {pose:{...pose,target:pose.position}},{redirectUrl:'/untrusted'}]) {
    assert.ok((await call(owner,'create_view_link',{projectId,view:{...view,...invalid}})).error);
  }
  assert.deepEqual((await call(owner,'list_home_sharing',{projectId})).shares,[]);
  const link = await call(owner,'create_view_link',args);
  assert.ok(link.shareId);
  assert.equal(link.url,origin+'/s/'+link.shareId);
  assert.deepEqual(await call(owner,'create_view_link',args),link);
  assert.deepEqual((await call(owner,'list_home_sharing',{projectId})).shares,[{shareId:link.shareId,view}]);
  const authorize = directory.authorizeAccount.bind(directory);
  t.mock.method(directory,'authorizeAccount',async (...args)=>({...await authorize(...args),supportsProjectSharing:false}));
  const older = (await (await owner('tools/list')).json()).result.tools;
  assert.ok(!older.some(tool=>tool.name==='create_view_link'));
  assert.deepEqual(older.find(tool=>tool.name==='invite_home_member').inputSchema.properties.role.enum,['admin','reviewer']);
  assert.equal((await call(owner,'create_view_link',args)).error.code,'unsupported_tool');
});

test('account sharing routes exact email invitations and request decisions through the directory',async t=>{
  const {directory,env,request,login,projectId,owner,settle} = await fixture(t);
  env.EMAIL = {send:async () => ({messageId:'fixture'})};
  env.SHARE_EMAIL_FROM = 'share@example.org';
  const verified = await login('owner');
  const {tools} = (await (await owner('tools/list')).json()).result;
  for (const name of ['send_view_invitation','resend_view_invitation','decide_access_request']) {
    const tool = tools.find(tool=>tool.name===name);
    const doc = await call(owner,'get_model_documentation',{projectId,topic:'tool/'+name});
    assert.deepEqual(doc.inputSchema,tool.inputSchema);
    assert.equal(tool.annotations.openWorldHint,true);
  }
  const image = await call(owner,'upload_project_image',{projectId,imageBase64:pngBase64});
  const setup = {projectId,...setupArguments(image.id,{roomId:'gallery',levelId:'upper'})};
  const {revisionId} = await call(owner,'initialize_project',setup);
  await settle();
  const {shareId} = await call(owner,'create_view_link',{projectId,view:{revisionId,scope:'house',view:'3d'}});
  const session = cookie=>accountSessionDigest(new Request(origin,{headers:{Cookie:cookie}}));
  const email = 'fern@example.com';
  const args = {projectId,email,shareId,role:'contributor'};
  assert.equal((await call(owner,'send_view_invitation',{...args,role:'admin'})).error.code,'invalid_arguments');
  assert.ok((await call(owner,'send_view_invitation',args)).ok);
  assert.ok((await call(owner,'resend_view_invitation',{projectId,email})).ok);
  assert.equal((await call(owner,'list_home_sharing',{projectId})).invitations[0].shareId,shareId);
  // A form opened before sharing launched grants only the membership operations
  // it described. Exercise both the app's grant check and the private RPC.
  let oldToken;
  const legacy = await connectRpc(async (url,init)=>{
    if (init?.body instanceof URLSearchParams && init.body.has('consent_version'))
      init.body.set('consent_version','homes-v2');
    const response = await request(url,init);
    if (init?.body instanceof URLSearchParams && init.body.has('grant_type'))
      oldToken = (await response.clone().json()).access_token;
    return response;
  },verified);
  const denied = await invoke(legacy,'list_home_sharing',{projectId});
  assert.equal(denied.status,403);
  assert.equal((await denied.json()).error.data.code,'reauthorization_required');
  assert.equal((await directory.sharing('owner','list',{projectId},{authorization:'Bearer '+oldToken})).status,403);
  assert.deepEqual((await call(legacy,'list_home_members',{projectId})).invitations,[]);
  assert.equal((await invoke(legacy,'cancel_home_invitation',{projectId,email})).status,403);
  assert.ok((await call(legacy,'invite_home_member',{projectId,email:'manual@example.com',role:'reviewer'})).invitationUrl);
  await call(legacy,'cancel_home_invitation',{projectId,email:'manual@example.com'});
  await call(owner,'cancel_home_invitation',{projectId,email});
  assert.deepEqual((await call(owner,'list_home_sharing',{projectId})).invitations,[]);
  const guest = await login('fern');
  assert.equal(directory.membership('fern',projectId),null);
  assert.ok((await directory.sharing('fern','request',{shareId,note:'Review the plans'},await session(guest))).ok);
  const [pending] = (await call(owner,'list_home_sharing',{projectId})).requests;
  assert.equal(pending.email,email);
  const decision = {projectId,requestId:pending.requestId,decision:'approve'};
  assert.equal((await call(owner,'decide_access_request',decision)).error.code,'invalid_arguments');
  assert.ok((await call(owner,'decide_access_request',{...decision,role:'contributor'})).ok);
  assert.equal(directory.membership('fern',projectId).role,'contributor');
  const {publicId} = await directory.sharing('owner','publish',{projectId,shareId,image:'data:image/jpeg;base64,/9j/2Q=='},await session(verified));
  assert.ok(publicId);
  assert.equal((await call(owner,'revoke_public_view',{projectId,shareId})).shareId,shareId);
  assert.equal((await directory.sharing(null,'resolve',{shareId:publicId})).status,404);
  delete env.EMAIL;
  assert.equal((await call(owner,'resend_view_invitation',{projectId,email})).error.code,'unsupported_tool');
});

test('renovation plan access follows home membership and write scope on both MCP endpoints',async t=>{
  const {login,owner,ownerCookie,projectId,request} = await fixture(t);
  const {tools} = (await (await owner('tools/list')).json()).result;
  for (const name of ['get_renovation','save_renovation','preview_site_update','record_site_update']) {
    const tool = tools.find(tool=>tool.name===name);
    const read = name==='get_renovation' || name==='preview_site_update';
    assert.deepEqual(tool.securitySchemes[0].scopes,read?['turnkey:read']:['turnkey:read','turnkey:write']);
    const doc = await call(owner,'get_model_documentation',{projectId,topic:'tool/'+name});
    assert.deepEqual(doc.inputSchema,tool.inputSchema);
  }
  const plan = await call(owner,'save_renovation',{projectId,expectedVersion:0,operationId:'plan',
    edits:[{id:'rough',title:'Rough inspection',kind:'permit',start:'2028-06-04',days:1}]});
  assert.equal(plan.version,1);
  assert.equal(plan.canEdit,true);
  await call(owner,'invite_home_member',{projectId,email:'ivy@example.com',role:'reviewer'});
  const cookie = await login('ivy');
  const member = await connectRpc(request,cookie);
  const scoped = await connectRpc(request,cookie,'/api/projects/'+projectId+'/mcp');
  const readOnly = await connectRpc(request,ownerCookie,'/mcp','turnkey:read');
  const check = {projectId,expectedVersion:1,operationId:'check',edits:[{id:'rough',done:true}]};
  const site = {projectId,expectedVersion:1,update:{taskId:'rough',completedOn:plan.schedule.today}};
  for (const rpc of [member,scoped,readOnly]) {
    const current = await call(rpc,'get_renovation',{projectId});
    assert.equal(current.canEdit,false);
    assert.deepEqual(current.schedule,plan.schedule);
    assert.equal((await invoke(rpc,'save_renovation',check)).status,403);
    assert.equal((await call(rpc,'preview_site_update',site)).preview,true);
    assert.equal((await invoke(rpc,'record_site_update',{...site,operationId:'report'})).status,403);
  }
  await call(owner,'update_home_member',{projectId,subject:'ivy',role:'admin'});
  assert.equal((await call(member,'save_renovation',check)).version,2);
  assert.equal((await call(owner,'get_renovation',{projectId})).schedule.tasks[0].done,true);
  const sitePlan = await call(owner,'save_renovation',{projectId,expectedVersion:2,operationId:'delivery',
    edits:[{id:'crate',title:'Fixture shipment',kind:'material',start:site.update.completedOn,days:3}]});
  const recorded = await call(member,'record_site_update',{projectId,expectedVersion:sitePlan.version,operationId:'report',
    update:{taskId:'crate',completedOn:site.update.completedOn}});
  assert.equal(recorded.version,4);
  const current = await call(owner,'get_renovation',{projectId});
  assert.equal(current.schedule.tasks[1].done,true);
  assert.deepEqual(current.latestUpdate,recorded);
  await call(owner,'remove_home_member',{projectId,subject:'ivy'});
  assert.equal((await call(member,'get_renovation',{projectId})).error.code,'project_not_found');
  assert.equal((await invoke(scoped,'get_renovation',{projectId})).status,401);
});
