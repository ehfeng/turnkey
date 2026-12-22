import assert from 'node:assert/strict';
import test from 'node:test';
import {connectRpc,homeApp,origin} from './fixtures/home-app.mjs';
import {pngBase64,setupArguments} from './fixtures/native-home.mjs';

const projectId='loft-pilot';
const page='/design-requests?projectId='+projectId;
const scoped='/api/projects/'+projectId+'/mcp';
const home={id:projectId,slug:'loft-pilot',name:'Loft'};
const edit={type:'resize_wall',id:'library-wall-0',heightMm:3150};

async function fixture(t) {
  const {env,directory,request,login,settle}=homeApp(t);
  env.DESIGN_REQUEST_PROJECTS=[projectId];
  env.DESIGN_REQUEST_OWNERS=JSON.stringify({[projectId]:'primary'});
  directory.registerHome({...home,members:[{subject:'primary',role:'owner'},{subject:'collaborator',role:'editor'}]});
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
  return {owner,connect,published,revisionId,request,settle,directory,env};
}

test('account MCP signs in an outsider, selects a subset, requests revisions and accepts exactly what was reviewed',async t=>{
  const {owner,connect,published,revisionId,settle}=await fixture(t);
  const visitor=await connect('visitor');
  const catalog=(await (await visitor.rpc('tools/list')).json()).result.tools;
  assert.ok(catalog.some(tool=>tool.name==='fork_design'));
  assert.ok(!catalog.some(tool=>tool.name==='get_project_revision'));
  assert.equal((await visitor.call('get_model_documentation',{topic:'design_requests'})).topic,'design_requests');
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
  const preview=await visitor.call('preview_design_request',selection);
  assert.equal(preview.changes.length,1);
  const submit={...selection,title:'Taller shelves',description:'Make room for books.'};
  const first=await visitor.call('submit_design_request',{...submit,operationId:'submit'});
  const {requestId}=first;
  assert.equal((await owner.call('list_design_requests')).requests[0].requestId,requestId);
  const review={requestId,expectedRequestVersion:first.version};
  const denied=await visitor.send('prepare_design_merge',review);
  assert.equal(denied.status,403);
  await owner.call('review_design_request',{...review,action:'request_changes',message:'Explain the height.',operationId:'discuss'});
  const next=await visitor.call('submit_design_request',{...submit,...review,description:'Leave space for the top shelf.',operationId:'resubmit'});
  assert.equal(next.comments.length,1);
  const proposal=await owner.call('get_design_request',{requestId});
  assert.deepEqual(proposal.changes,preview.changes);
  const target={requestId,expectedRequestVersion:next.version};
  const plan=await owner.call('prepare_design_merge',target);
  assert.equal(plan.headRevisionId,revisionId);
  const accept={...target,reviewId:plan.reviewId,expectedHeadRevisionId:plan.headRevisionId,operationId:'merge'};
  const editor=await connect('collaborator',scoped);
  assert.equal((await editor.send('merge_design_request',accept)).status,403);
  const merged=await owner.call('merge_design_request',accept);
  assert.equal(merged.status,'merged');
  assert.deepEqual(await owner.call('merge_design_request',accept),merged);
  const revision=await owner.call('get_project_revision',{revisionId:merged.mergedRevisionId});
  assert.deepEqual(revision.state.model.walls.map(w=>w.heightMm),[3150,2600,2600,2600]);
  assert.equal(revision.state.boards.floorPlans.length,1);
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
  assert.equal((await project.send('commit_merge',{planId:plan.id,operationId:'promote'})).status,403);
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
    assert.ok(!doc.topics.includes('design_requests'));
    assert.ok(!doc.capabilities.designRequests);
    await denied(owner,'get_model_documentation',{projectId:id,topic:'tool/fork_design'});
    await denied(owner,'get_model_documentation',{projectId:id,topic:'design_requests'});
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
