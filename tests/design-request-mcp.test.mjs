import assert from 'node:assert/strict';
import test from 'node:test';
import {connectRpc,homeApp,origin} from './fixtures/home-app.mjs';
import {pngBase64,setupArguments} from './fixtures/native-home.mjs';

const projectId='loft-pilot';
const page='/design-requests?projectId='+projectId;
const scoped='/api/projects/'+projectId+'/mcp';
const home={id:projectId,slug:'loft-pilot',name:'Loft'};
const edit={type:'resize_wall',id:'library-wall-0',heightMm:3150};

async function fixture(t,sendEventWebhook) {
  const {env,directory,directoryStorage,request,login,settle}=homeApp(t,undefined,{sendEventWebhook});
  if (sendEventWebhook) env.MCP_EVENT_WEBHOOK_ORIGINS=['https://receiver.example'];
  env.DESIGN_REQUEST_PROJECTS=[projectId];
  env.DESIGN_REQUEST_OWNERS=JSON.stringify({[projectId]:'primary'});
  directory.registerHome({...home,members:[
    {subject:'primary',role:'owner'},{subject:'co-owner',role:'owner'},
    {subject:'collaborator',role:'editor'},{subject:'reader',role:'reviewer'},
  ]});
  env.PROJECTS.get(env.PROJECTS.idFromName(projectId)).provisionProject(home);
  async function connect(subject,path='/mcp',scope) {
    const cookie=await login(subject,page);
    const rpc=await connectRpc(request,cookie,path,scope);
    const send=(name,params={})=>rpc('tools/call',{name,arguments:{projectId,...params}});
    async function call(name,params) {
      const response=await send(name,params);
      const json=await response.json();
      assert.equal(response.status,200,JSON.stringify(json.error));
      assert.equal(json.result.isError,false,JSON.stringify(json.result.structuredContent.error));
      return json.result.structuredContent;
    }
    return {rpc,send,call,cookie};
  }
  const owner=await connect('primary');
  const {id}=await owner.call('upload_floor_plan',{pngBase64});
  const setup=setupArguments(id,{roomId:'library',levelId:'terrace'});
  const {revisionId}=await owner.call('initialize_project',setup);
  await settle();
  const published=await owner.call('publish_design',{expectedHeadRevisionId:revisionId,operationId:'publish'});
  return {owner,connect,published,revisionId,request,settle,directory,directoryStorage,env};
}

test('MCP distinguishes public snapshots and contributor messages from private fork edits', async t=>{
  const {owner,connect}=await fixture(t);
  for (const client of [owner,await connect('collaborator',scoped)]) {
    const {tools}=(await (await client.rpc('tools/list')).json()).result;
    assert.ok(!tools.some(tool=>tool.name==='merge_design_request'));
    const accept=tools.find(tool=>tool.name==='accept_fork_proposal').inputSchema;
    assert.ok(accept.required.includes('summary') && !accept.required.includes('rationale'));
    assert.equal(accept.properties.summary.format,'source-text');
    assert.equal(accept.properties.rationale.minLength,0);
    const review=tools.find(tool=>tool.name==='review_fork_proposal').inputSchema;
    assert.ok(review.properties.action.enum.includes('decline'));
    assert.ok(!review.required.includes('message'));
    for (const [name,readOnlyHint,destructiveHint,openWorldHint] of [
      ['get_public_design',true,false,true],
      ['publish_design',false,true,true],
      ['unpublish_design',false,true,true],
      ['fork_design',false,false,true],
      ['get_design_fork',true,false,false],
      ['edit_design_fork',false,true,false],
      ['preview_fork_proposal',true,false,false],
      ['submit_fork_proposal',false,true,true],
      ['review_fork_proposal',false,true,true],
      ['prepare_fork_merge',false,false,false],
      ['accept_fork_proposal',false,true,false],
    ]) {
      const {annotations}=tools.find(tool=>tool.name===name);
      assert.equal(annotations.readOnlyHint,readOnlyHint,name);
      assert.equal(annotations.destructiveHint,destructiveHint,name);
      assert.equal(annotations.openWorldHint,openWorldHint,name);
    }
  }
});

test('account MCP signs in an outsider, selects a subset, requests revisions and accepts exactly what was reviewed',async t=>{
  const {owner,connect,published,revisionId,settle,env}=await fixture(t);
  const visitor=await connect('visitor');
  const catalog=(await (await visitor.rpc('tools/list')).json()).result.tools;
  assert.ok(catalog.some(tool=>tool.name==='fork_design'));
  // A visitor can start their own home. Access to a public snapshot does
  // not let them use those tools on the publisher's private revision.
  assert.ok(catalog.some(tool=>tool.name==='get_project_revision'));
  for (const [name,args] of [
    ['get_project_revision',{revisionId}],
    ['apply_project_edits',{branch:'main',baseRevisionId:revisionId,operationId:'outsider',edits:[edit]}],
  ]) {
    const {result}=await (await visitor.send(name,args)).json();
    assert.equal(result.structuredContent.error.code,'project_not_found');
  }
  env.ALLOW_CREATION=false;
  const publicOnly=(await (await visitor.rpc('tools/list')).json()).result.tools;
  assert.ok(!publicOnly.some(tool=>tool.name==='get_project_revision'));
  env.ALLOW_CREATION=true;
  for (const topic of ['fork_proposals','design_requests'])
    assert.equal((await visitor.call('get_model_documentation',{topic})).topic,topic);
  assert.equal((await visitor.call('get_public_design')).headRevisionId,undefined);
  assert.equal(published.url,origin+page);
  const reader=await connect('visitor','/mcp','turnkey:read');
  const forkArgs={publicationId:published.publicationId,operationId:'fork'};
  assert.equal((await reader.send('fork_design',forkArgs)).status,403);
  const {forkId,version}=await visitor.call('fork_design',forkArgs);
  const draft=await visitor.call('edit_design_fork',{forkId,expectedVersion:version,operationId:'edit',
    edits:[edit,{...edit,id:'library-wall-1'}]});
  assert.equal(draft.changes.length,2);
  assert.ok((await visitor.call('get_design_fork',{forkId,roomId:'library'})).state.walls.length);
  const selection={forkId,expectedVersion:draft.version,changeIds:['walls:library-wall-0']};
  const preview=await visitor.call('preview_fork_proposal',selection);
  assert.equal(preview.changes.length,1);
  const submit={...selection,title:'Taller shelves',description:'Make room for books.'};
  const first=await visitor.call('submit_fork_proposal',{...submit,operationId:'submit'});
  const {requestId}=first;
  assert.equal((await owner.call('list_fork_proposals')).requests[0].requestId,requestId);
  const review={requestId,expectedRequestVersion:first.version};
  const denied=await visitor.send('prepare_fork_merge',review);
  assert.equal(denied.status,403);
  await owner.call('review_fork_proposal',{...review,action:'request_changes',message:'Explain the height.',operationId:'discuss'});
  const next=await visitor.call('submit_fork_proposal',{...submit,...review,description:'Leave space for the top shelf.',operationId:'resubmit'});
  assert.equal(next.comments.length,1);
  const proposal=await owner.call('get_fork_proposal',{requestId});
  assert.deepEqual(proposal.changes,preview.changes);
  const target={requestId,expectedRequestVersion:next.version};
  const plan=await owner.call('prepare_fork_merge',target);
  assert.equal(plan.headRevisionId,revisionId);
  const accept={...target,reviewId:plan.reviewId,expectedHeadRevisionId:plan.headRevisionId,summary:'Raise the wall.',rationale:'Private reason.',operationId:'merge'};
  const editor=await connect('collaborator',scoped);
  assert.equal((await editor.send('accept_fork_proposal',accept)).status,403);
  const merged=await owner.call('accept_fork_proposal',accept);
  assert.equal(merged.status,'merged');
  assert.deepEqual(await owner.call('merge_design_request',accept),merged);
  const shared=await visitor.call('get_fork_proposal',{requestId});
  assert.equal(shared.decision.outcome,'accepted');
  assert.equal(shared.submissions.length,2);
  assert.equal(shared.comments[0].version,1);
  assert.doesNotMatch(JSON.stringify(shared),/Private reason|Raise the wall/);
  assert.equal(shared.mergedRevisionId,undefined);
  assert.equal((await visitor.call('list_fork_proposals')).requests[0].mergedRevisionId,undefined);
  const {decisions}=await editor.call('list_decisions');
  assert.equal(decisions.length,1);
  assert.equal(decisions[0].rationale,'Private reason.');
  assert.doesNotMatch(JSON.stringify(decisions),/Explain the height|top shelf|visitor/);
  assert.deepEqual((await editor.call('list_fork_proposals')).requests,[]);
  const outside=await (await visitor.send('get_decision',{decisionId:decisions[0].id})).json();
  assert.equal(outside.result.structuredContent.error.code,'project_not_found');
  const revision=await owner.call('get_project_revision',{revisionId:merged.mergedRevisionId});
  assert.deepEqual(revision.state.model.walls.map(w=>w.heightMm),[3150,2600,2600,2600]);
  assert.equal(revision.state.boards.floorPlans.length,1);
  await settle();
});

for (const path of ['/mcp',scoped]) test('protected main uses current project ownership on '+path,async t=>{
  const {connect,revisionId,settle,directoryStorage}=await fixture(t);
  const second=await connect('co-owner',path);
  const primary=await connect('primary',path);
  const editor=await connect('collaborator',path);
  const reviewer=await connect('reader',path);
  const readOnly=await connect('co-owner',path,'turnkey:read');
  const access=async(client,expected)=>{
    const {branches,canEditDefault}=await client.call('list_branches',{includeAccess:true});
    assert.equal(canEditDefault,expected);
    assert.equal(branches.find(row=>row.name==='main').canEdit,expected);
  };
  for (const client of [primary,second]) await access(client,true);
  for (const client of [editor,reviewer,readOnly]) await access(client,false);
  // Main access does not grant control over the public design snapshot.
  assert.equal((await second.send('publish_design',{expectedHeadRevisionId:revisionId,operationId:'republish'})).status,403);
  const write={branch:'main',baseRevisionId:revisionId,edits:[edit],operationId:'edit-main'};
  for (const spoof of [{actor:{id:'co-owner'}},{role:'owner'},{canWriteMain:true}]) {
    const denied=await (await editor.send('apply_project_edits',{...write,...spoof})).json();
    assert.equal(denied.result.structuredContent.error.code,'invalid_arguments');
  }
  for (const client of [reviewer,readOnly]) assert.equal((await client.send('apply_project_edits',write)).status,403);
  const edited=await second.call('apply_project_edits',write);
  const restored=await second.call('revert_revision',{branch:'main',revisionId,
    expectedHeadRevisionId:edited.revisionId,operationId:'restore-main'});
  await editor.call('create_branch',{name:'study',fromRevisionId:restored.revisionId,operationId:'branch'});
  const option=await editor.call('apply_project_edits',{...write,branch:'study',
    baseRevisionId:restored.revisionId,operationId:'alternative-edit'});
  const plan=await second.call('prepare_merge',{sourceBranch:'study',targetBranch:'main',
    expectedSourceHeadRevisionId:option.revisionId,expectedTargetHeadRevisionId:restored.revisionId,operationId:'plan'});
  const merge={planId:plan.id,operationId:'merge',summary:'Use the taller wall.'};
  for (const client of [editor,reviewer,readOnly]) assert.equal((await client.send('accept_proposal',merge)).status,403);
  const merged=await second.call('accept_proposal',merge);
  const saved=await primary.call('get_project_revision',{revisionId:merged.revisionId});
  assert.deepEqual(saved.actor,{id:'co-owner'});
  assert.equal(saved.state.model.walls[0].heightMm,edit.heightMm);
  // Simulate an operator changing ownership without replacing either OAuth grant.
  for (const [subject,client] of [['primary',primary],['co-owner',second]]) {
    directoryStorage.sql.exec("UPDATE home_members SET role='admin' WHERE subject=? AND home=?",subject,projectId);
    await access(client,false);
    const denied=await client.send('revert_revision',{branch:'main',revisionId,
      expectedHeadRevisionId:merged.revisionId,operationId:'restore-'+subject});
    assert.equal(denied.status,403);
    assert.equal((await denied.json()).error.data.code,'protected_branch');
  }
  await settle();
});

test('protected main rejects direct edits, merge and restore from editors on both connectors',async t=>{
  const {connect,revisionId,settle}=await fixture(t);
  const editor=await connect('collaborator');
  const project=await connect('collaborator',scoped);
  const args={branch:'main',baseRevisionId:revisionId,edits:[edit],operationId:'write'};
  for (const client of [editor,project]) {
    assert.equal((await client.send('apply_project_edits',args)).status,403);
    assert.equal((await client.send('revert_revision',{branch:'main',revisionId,expectedHeadRevisionId:revisionId,operationId:'restore'})).status,403);
  }
  await editor.call('create_branch',{fromRevisionId:revisionId,name:'option',operationId:'alternative'});
  const option=await editor.call('apply_project_edits',{...args,branch:'option',operationId:'option-edit'});
  const plan=await editor.call('prepare_merge',{sourceBranch:'option',targetBranch:'main',
    expectedSourceHeadRevisionId:option.revisionId,expectedTargetHeadRevisionId:revisionId,operationId:'plan'});
  assert.equal((await project.send('accept_proposal',{planId:plan.id,operationId:'promote',summary:'Promote the taller wall.'})).status,403);
  const {branches,canEditDefault}=await editor.call('list_branches',{includeAccess:true});
  assert.equal(canEditDefault,false);
  assert.equal(branches.find(row=>row.name==='main').headRevisionId,revisionId);
  assert.equal(branches.find(row=>row.name==='main').canEdit,false);
  assert.equal(branches.find(row=>row.name==='option').canEdit,true);
  await settle();
});

test('web access and MCP share publications and forks, including authorization and withdrawal', async t=>{
  const {owner,connect,published,request}=await fixture(t);
  const visitor=await connect('visitor');
  const post=(name,args,cookie,from=origin)=>request(page,{method:'POST',body:JSON.stringify({name,args}),
    headers:{'Content-Type':'application/json',Origin:from,...(cookie?{Cookie:cookie}:{})}});
  const entry=await request(page);
  assert.match(await entry.text(),/data-owner="false"/);
  assert.match(await (await request(page,{headers:{Cookie:owner.cookie}})).text(),/data-owner="true"/);
  const view=await (await post('get_public_design',{})).json();
  assert.equal(view.publicationId,published.publicationId);
  assert.equal(view.state.boards,undefined);
  const args={publicationId:view.publicationId,operationId:'fork'};
  assert.equal((await post('fork_design',args)).status,401);
  assert.equal((await post('fork_design',args,visitor.cookie,'https://other.example')).status,403);
  const {forkId}=await (await post('fork_design',args,visitor.cookie)).json();
  assert.equal((await visitor.call('get_design_fork',{forkId})).forkId,forkId);
  assert.equal((await post('get_design_fork',{forkId},owner.cookie)).status,404);
  assert.equal((await post('publish_design',{expectedHeadRevisionId:'x',operationId:'spoof',owner:true},visitor.cookie)).status,400);
  assert.equal((await post('unpublish_design',{...args,operationId:'withdraw'},owner.cookie)).status,200);
  assert.equal((await request(page)).status,404);
  assert.equal((await post('fork_design',{...args,operationId:'again'},visitor.cookie)).status,404);
});

test('account documentation and calls respect both app and selected home design bindings',async t=>{
  const {owner,connect,directory,env}=await fixture(t);
  const visitor=await connect('visitor');
  const other=(await directory.changeHome('primary','create',{name:'Annex',slug:'annex',requestId:'new'})).project.id;
  const catalog=async()=> (await (await owner.rpc('tools/list')).json()).result.tools;
  const forkSchema=(await catalog()).find(tool=>tool.name==='fork_design').inputSchema;
  const denied=async(client,name,args)=>{
    const rpc=await (await client.send(name,args)).json();
    assert.equal(rpc.result.isError,true);
    assert.deepEqual(JSON.parse(rpc.result.content[0].text),rpc.result.structuredContent);
  };
  for (const client of [owner,visitor]) {
    const schema=await client.call('get_model_documentation',{topic:'tool/fork_design'});
    assert.deepEqual(schema.inputSchema,forkSchema);
    await denied(client,'get_model_documentation',{projectId:other,topic:'design_requests'});
    await denied(client,'get_public_design',{projectId:other});
  }
  await denied(visitor,'get_model_documentation',{topic:'tool/get_project_revision'});
  const checkHidden=async id=>{
    const response=await (await owner.send('get_model_documentation',{projectId:id})).json();
    const doc=response.result.structuredContent;
    assert.deepEqual(JSON.parse(response.result.content[0].text),doc);
    assert.ok(!doc.tools.some(tool=>tool.name==='fork_design'));
    assert.ok(!doc.topics.some(t=>['fork_proposals','design_requests'].includes(t)));
    assert.ok(!doc.capabilities.designRequests);
    await denied(owner,'get_model_documentation',{projectId:id,topic:'tool/fork_design'});
    for (const topic of ['fork_proposals','design_requests']) await denied(owner,'get_model_documentation',{projectId:id,topic});
  };
  await checkHidden(other);
  env.DESIGN_REQUEST_PROJECTS=[other];
  await checkHidden(other);
  await checkHidden(projectId);
  env.DESIGN_REQUEST_PROJECTS=[];
  assert.ok(!(await catalog()).some(t=>t.name==='fork_design'));
  await denied(owner,'get_public_design',{projectId});
  const project=await connect('primary',scoped);
  assert.ok((await project.call('get_model_documentation')).capabilities.designRequests);
});

// https://github.com/modelcontextprotocol/ext-events/blob/main/specification/beta/events/events.mdx
const submitted='design_request.submitted', reviewed='design_request.reviewed', merged='design_request.merged';
const protocol='2026-07-28';
function modern(client,method,params={},endpoint='/mcp') {
  const headers={'Mcp-Method':method,'MCP-Protocol-Version':protocol};
  if (params.name) headers['Mcp-Name']=params.name;
  const _meta={'io.modelcontextprotocol/protocolVersion':protocol,
    'io.modelcontextprotocol/clientCapabilities':{extensions:{'io.modelcontextprotocol/events':{}}}};
  return client.rpc(method,{_meta,...params},endpoint,headers);
}
async function stream(t,client,params,endpoint) {
  const response=await modern(client,'events/stream',params,endpoint);
  if (response.headers.get('Content-Type')!=='text/event-stream') assert.fail(await response.text());
  const reader=response.body.getReader();
  t.after(()=>reader.cancel());
  return async kind=>{
    const {value}=await reader.read();
    const message=JSON.parse(new TextDecoder().decode(value).replace(/^data: /,''));
    assert.equal(message.method,'notifications/events/'+kind);
    assert.equal(message.params._meta['io.modelcontextprotocol/subscriptionId'],1);
    return message.params;
  };
}
async function submission(client,published,key) {
  const {forkId,version}=await client.call('fork_design',{publicationId:published.publicationId,operationId:'fork-'+key});
  const draft=await client.call('edit_design_fork',{forkId,expectedVersion:version,operationId:'edit-'+key,edits:[edit]});
  return {forkId,expectedVersion:draft.version,changeIds:['walls:library-wall-0'],title:'Private title',description:'Private description',operationId:key};
}

test('account and scoped streams receive authorized browser and MCP activity and resume at the saved cursor',{timeout:6000},async t=>{
  const {owner,connect,published,request,directory,settle,env}=await fixture(t);
  const reader=await connect('primary',scoped,'turnkey:read');
  const author=await connect('author'), other=await connect('other');
  const params={name:submitted,arguments:{projectId},cursor:null};
  const catalog=await (await modern(author,'events/list')).json();
  assert.deepEqual(catalog.result.events.map(e=>e.name),[submitted,reviewed,merged]);
  assert.deepEqual(catalog.result.events[0].delivery,['push']);
  assert.deepEqual((await owner.call('get_model_documentation')).capabilities.designRequestEvents,[submitted,reviewed,merged]);
  assert.match((await author.call('get_model_documentation',{topic:'design_requests'})).events,/design_request\.reviewed/);
  assert.ok(!JSON.stringify(catalog).includes(projectId));
  const discovery=await (await modern(reader,'server/discover',{},scoped)).json();
  assert.ok(discovery.result.capabilities.extensions['io.modelcontextprotocol/events']);
  const streamA=await stream(t,reader,params,scoped);
  const streamB=await stream(t,author,params);
  const opening=await streamA('active');
  assert.equal(opening.truncated,false);
  await streamB('active');
  const waiting=streamA('event');
  const otherRequest=await other.call('submit_design_request',await submission(other,published,'other'));
  const notification=await waiting;
  assert.equal(notification.data.requestId,otherRequest.requestId);
  assert.equal((await (await modern(author,'events/stream',{...params,arguments:{projectId,requestId:otherRequest.requestId}})).json()).error.code,-32024);
  const args=await submission(author,published,'author');
  const post=()=>request(page,{method:'POST',body:JSON.stringify({name:'submit_design_request',args}),
    headers:{'Content-Type':'application/json',Origin:origin,Cookie:author.cookie}});
  const {requestId}=await (await post()).json();
  assert.equal((await post()).status,200);
  const own=await streamB('event');
  assert.deepEqual(own.data,{projectId,requestId,version:1,status:'open',action:'submit'});
  assert.equal((await streamA('event')).eventId,own.eventId);
  const resume=await stream(t,owner,{...params,cursor:notification.cursor});
  assert.equal((await resume('active')).truncated,false);
  assert.equal((await resume('event')).eventId,own.eventId);
  const reviewFeed=await stream(t,author,{name:reviewed,arguments:{projectId,requestId}});
  await reviewFeed('active');
  const review={requestId,expectedRequestVersion:1};
  await owner.call('review_design_request',{...review,action:'comment',message:'Private message',operationId:'comment'});
  const comment=await reviewFeed('event');
  assert.equal(comment.data.action,'comment');
  assert.ok(!JSON.stringify(comment).includes('Private'));
  const mergeFeed=await stream(t,author,{name:merged,arguments:{projectId,requestId}});
  await mergeFeed('active');
  const plan=await owner.call('prepare_design_merge',review);
  await owner.call('merge_design_request',{...review,expectedHeadRevisionId:plan.headRevisionId,reviewId:plan.reviewId,summary:'Accept the reviewed dimensions.',operationId:'merge'});
  assert.equal((await mergeFeed('event')).data.status,'merged');
  directory.revoke('primary',projectId);
  assert.equal((await streamA('terminated')).error.code,-32024);
  assert.equal((await resume('terminated')).error.code,-32024);
  env.DESIGN_REQUEST_PROJECTS=[];
  assert.equal((await streamB('terminated')).error.code,-32024);
  await settle();
});

// https://developers.openai.com/plugins/build/mcp-events#test-in-chatgpt
test('account webhooks and push share occurrences, enforce filters and stop on OAuth revocation',async t=>{
  const calls=[];
  const {owner,connect,published,env}=await fixture(t,async req=>{
    const payload=await req.json();
    calls.push({payload,url:req.url,message:req.headers.get('webhook-id')});
    return payload.type==='verification' ? Response.json({challenge:payload.challenge}) : new Response(null,{status:204});
  });
  const project=env.PROJECTS.get(env.PROJECTS.idFromName(projectId));
  const author=await connect('visitor');
  const reader=await connect('primary','/mcp','turnkey:read');
  const listen={name:submitted,arguments:{projectId}};
  const subscription={...listen,delivery:{mode:'webhook',url:'https://receiver.example/notify',secret:'whsec_'+btoa('s'.repeat(32))}};
  const rpc=async (method,params)=>(await reader.rpc(method,params)).json();
  assert.ok((await rpc('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'test',version:'1'}})).result.capabilities.events);
  assert.deepEqual((await rpc('events/list',{})).result.events[0].delivery,['webhook']);
  const denied=async (params,code)=>assert.equal((await rpc('events/subscribe',params)).error.code,code);
  await denied({...subscription,arguments:{projectId,owner:true}},-32602);
  await denied({...subscription,arguments:{projectId,toString:true}},-32602);
  await denied({...subscription,arguments:{projectId:'missing'}},-32024);
  await denied({...subscription,name:'toString'},-32023);
  await denied({...subscription,delivery:{...subscription.delivery,url:'https://untrusted.example'}} ,-32602);
  env.MCP_EVENT_WEBHOOK_ORIGINS=['https://another.example'];
  await denied(subscription,-32602);
  env.MCP_EVENT_WEBHOOK_ORIGINS=['https://receiver.example'];
  assert.equal(calls.length,0);
  const {result}=await rpc('events/subscribe',subscription);
  assert.ok(result.id);
  assert.equal((await rpc('events/subscribe',subscription)).result.id,result.id);
  assert.equal(calls.length,1);
  const receive=await stream(t,reader,listen);
  await receive('active');
  const input=await submission(author,published,'request');
  await author.call('submit_design_request',input);
  await author.call('submit_design_request',input);
  await project.alarm();
  await project.alarm();
  const event=await receive('event');
  assert.equal(calls.length,2);
  assert.equal(calls[1].payload.eventId,event.eventId);
  assert.equal(calls[1].message,event.eventId);
  assert.equal(calls[1].payload.cursor,event.cursor);
  assert.deepEqual(calls[1].payload.data,event.data);
  assert.equal((await reader.rpc.revoke()).status,200);
  await author.call('submit_design_request',{...input,operationId:'second'});
  await project.alarm();
  assert.equal(calls.length,2);
  assert.equal((await receive('terminated')).error.code,-32024);
  assert.equal((await reader.rpc('events/list',{})).status,401);
  assert.equal((await owner.call('list_design_requests')).requests.length,2);
});

test('a fork decline requires a private summary, with optional public feedback and private rationale',async t=>{
  const {owner,connect,published,revisionId}=await fixture(t);
  const author=await connect('outsider');
  const scopedOwner=await connect('primary',scoped);
  const {requestId}=await author.call('submit_fork_proposal',await submission(author,published,'declined'));
  const input={requestId,expectedRequestVersion:1,action:'decline',operationId:'decline'};
  const invalid=await (await owner.send('review_fork_proposal',input)).json();
  assert.equal(invalid.result.isError,true);
  const decision={...input,summary:' Keep the wall. ',rationale:''};
  assert.equal((await author.send('review_fork_proposal',decision)).status,403);
  const closed=await scopedOwner.call('review_design_request',decision);
  assert.deepEqual(await owner.call('review_fork_proposal',decision),closed);
  assert.equal(closed.decision.outcome,'declined');
  assert.deepEqual(closed.comments,[]);
  const view=await author.call('get_fork_proposal',{requestId});
  assert.doesNotMatch(JSON.stringify(view),/Keep the wall|primary/);
  assert.ok(!JSON.stringify(view).includes(revisionId));
  const {decisions}=await owner.call('list_decisions');
  assert.equal(decisions.length,1);
  assert.equal(decisions[0].summary,'Keep the wall.');
  assert.equal(decisions[0].rationale,undefined);
  assert.equal(decisions[0].mergedRevisionId,undefined);
});

test('one empty-account catalog covers private choices on declined and accepted public forks',async t=>{
  const {env,directory,request,login,settle}=homeApp(t);
  env.DESIGN_REQUEST_PROJECTS=[projectId];
  env.DESIGN_REQUEST_OWNERS=JSON.stringify({[projectId]:'primary'});
  const owner=await connectRpc(request,await login('primary'));
  const contributor=await connectRpc(request,await login('visitor'));
  const tools=new Map((await (await owner('tools/list')).json()).result.tools.map(tool=>[tool.name,tool]));
  const call=async(client,name,args={},denied=false)=>{
    const schema=tools.get(name)?.inputSchema;
    assert.ok(schema,name);
    const input=name==='list_homes'?args:{projectId,...args};
    for (const key of schema.required) assert.ok(Object.hasOwn(input,key),name+' requires '+key);
    for (const key of Object.keys(input)) assert.ok(schema.properties[key],name+'.'+key);
    const {result}=await (await client('tools/call',{name,arguments:input})).json();
    assert.equal(result.isError,denied,name+' '+JSON.stringify(result.structuredContent.error));
    if (denied) assert.equal(result.structuredContent.error.code,'project_not_found');
    return result.structuredContent;
  };
  for (const client of [owner,contributor])
    assert.deepEqual((await call(client,'list_homes',{includeArchived:true})).homes,[]);

  // Publication is opt-in. Provision the designated fixture after discovery.
  directory.registerHome({...home,members:[{subject:'primary',role:'owner'}]});
  env.PROJECTS.get(env.PROJECTS.idFromName(projectId)).provisionProject(home);
  const {state}=setupArguments(null,{roomId:'library',levelId:'terrace'});
  const {revisionId}=await call(owner,'initialize_project',{state,branch:'main',operationId:'init'});
  const published=await call(owner,'publish_design',{expectedHeadRevisionId:revisionId,operationId:'publish'});
  for (const name of ['review_fork_proposal','accept_fork_proposal']) {
    const schema=tools.get(name).inputSchema;
    const doc=await call(contributor,'get_model_documentation',{topic:'tool/'+name});
    assert.deepEqual(doc.inputSchema,schema);
    assert.deepEqual(schema.properties.choices.items.required,['summary']);
    assert.ok(!schema.required.includes('choices'));
    for (const key of ['choices','supersedesDecisionIds','supersedesChoiceIds'])
      assert.deepEqual(schema.properties[key],tools.get('accept_proposal').inputSchema.properties[key]);
  }
  const author={call:(name,args)=>call(contributor,name,args)};
  async function offer(key) {
    const input=await submission(author,published,key);
    const {forkId,expectedVersion,changeIds}=input;
    await author.call('preview_fork_proposal',{forkId,expectedVersion,changeIds});
    const proposal=await author.call('submit_fork_proposal',input);
    return {requestId:proposal.requestId,expectedRequestVersion:proposal.version};
  }
  const first=await offer('initial');
  const closed=await call(owner,'review_fork_proposal',{...first,action:'decline',operationId:'decline',
    summary:'Retain the existing wall',choices:[{summary:'Keep the current height',objectIds:[edit.id],rationale:'Private budget'}]});
  assert.equal(closed.decision.outcome,'declined');
  const filters={roomId:'library',objectId:edit.id,branch:'main'};
  const [prior]=(await call(owner,'list_decisions',{...filters,outcome:'declined'})).decisions;
  assert.equal(prior.choices[0].rationale,'Private budget');
  const next=await offer('funded');
  const plan=await call(owner,'prepare_fork_merge',next);
  assert.deepEqual(plan.relatedDecisions.map(d=>d.id),[prior.id]);
  const accepted=await call(owner,'accept_fork_proposal',{...next,operationId:'merge',reviewId:plan.reviewId,
    expectedHeadRevisionId:revisionId,summary:'Approve the taller wall',choices:[{
      summary:'Allow full-height shelves',objectIds:[edit.id],supersedesChoiceIds:[prior.choices[0].id],
    }]});
  const context=await call(owner,'get_room_context',{revisionId:accepted.mergedRevisionId,roomId:'library'});
  assert.deepEqual(context.relatedDecisions.map(d=>d.outcome),['accepted']);
  const [current]=context.relatedDecisions;
  assert.equal(current.choices[0].summary,'Allow full-height shelves');
  assert.equal((await call(owner,'get_decision',{decisionId:prior.id})).choices[0].supersededById,current.id);
  const shared=[await author.call('list_fork_proposals'),await author.call('get_public_design')];
  for (const {requestId} of [first,next]) shared.push(await author.call('get_fork_proposal',{requestId}));
  for (const decision of [prior,current]) {
    for (const value of [decision.id,decision.summary,decision.choices[0].id,decision.choices[0].summary,'Private budget'])
      assert.ok(!JSON.stringify(shared).includes(value));
  }
  await call(contributor,'list_decisions',filters,true);
  await call(contributor,'get_decision',{decisionId:current.id},true);
  await settle();
});
