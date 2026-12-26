import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createHostedWorker} from '../hosted/worker.mjs';
import {nodeDesignStorage} from '../server/design-plugin.mjs';
import {createProjectService,handleProjectRequest} from '../server/project-api.mjs';
import {handleProjectMcpRequest} from '../server/project-mcp.mjs';
import {createProjectStore} from '../server/project-store.mjs';
import {extensionComponents,extensionLimit,extensionNamespacePattern} from '../shared/project-extensions.mjs';
import {DesignError} from '../shared/design.mjs';
import {connectRpc,homeApp,origin} from './fixtures/home-app.mjs';
import {setupArguments} from './fixtures/native-home.mjs';

const projectId='linden-workshop', actor={id:'editor'}, branch='main';
const namespace='studio.lights', schemaVersion=1, dependsOn=['model'];
const description='The roomId must name a room on this plan.';
const registry={[namespace]:{schemaVersion,dependsOn,description,
  validate(data,state) {return state.model.rooms.some(room=>room.id===data.roomId);},
}};
const data={roomId:'workroom',notes:'private-lamp-notes'};
const set={type:'set_extension',namespace,schemaVersion,data};
const remove={type:'remove_extension',namespace,schemaVersion};
const upgrade={type:'upgrade_extension',namespace,fromVersion:1};
const types=[set.type,remove.type,upgrade.type].sort();
const headers={'Content-Type':'application/json',Accept:'application/json, text/event-stream'};

function database(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  return nodeDesignStorage(db);
}

function fixture(t,projectExtensions) {
  const storage=database(t);
  const store=createProjectStore({projectId,...storage,projectExtensions});
  const {state}=setupArguments('plan',{roomId:'workroom',levelId:'upper'});
  const {revisionId}=store.initializeProject({actor,operationId:'initial',state:{...state,boards:{},viewer:{}}});
  const reopen=next=>client(createProjectStore({projectId,...storage,projectExtensions:next}));
  return {store,base:{branch,baseRevisionId:revisionId},reopen,...client(store)};
}

function client(store) {
  return transport(createProjectService({store,authorize:()=>({actor}),sourceAuthoring:{projectId}}));
}

function transport(service) {
  async function rpc(method,params={}) {
    const request=new Request('https://example.org/mcp',{method:'POST',headers,
      body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
    const response=await handleProjectMcpRequest(request,service);
    assert.equal(response.status,200);
    return (await response.json()).result;
  }
  async function call(name,args={},code) {
    const result=await rpc('tools/call',{name,arguments:{projectId,...args}});
    assert.equal(result.isError,Boolean(code),JSON.stringify(result.structuredContent.error));
    if (code) assert.equal(result.structuredContent.error.code,code);
    return result.structuredContent;
  }
  async function http(path,body,status=200) {
    const request=new Request('https://example.org/api/projects/'+projectId+'/'+path,
      {headers,...(body && {method:'POST',body:JSON.stringify(body)})});
    const response=await handleProjectRequest(request,service);
    assert.equal(response.status,status);
    return response.json();
  }
  return {call,http,list:async()=>(await rpc('tools/list')).tools};
}
const variants=(tools,name)=>tools.find(tool=>tool.name===name).inputSchema.properties.edits.items.oneOf
  .filter(op=>types.includes(op.properties.type.const));

test('a default host describes extension preservation without offering arbitrary writes',async t=>{
  const {list,call,base}=fixture(t);
  const tools=await list();
  for (const name of ['apply_project_edits','evaluate_project_edits','edit_working_model'])
    assert.deepEqual(variants(tools,name),[]);
  const doc=await call('get_model_documentation',{topic:'extensions'});
  assert.deepEqual(doc.definitions,[]);
  assert.deepEqual(doc.editTypes,[]);
  assert.doesNotMatch(doc.text,/set_extension/);
  await call('apply_project_edits',{...base,operationId:'unauthorized',edits:[set]},'unsupported_edit');
});

test('project schema, tools/list and per-project documentation agree on installed native edits',async t=>{
  const {list,call,http,base}=fixture(t,registry);
  const tools=await list();
  assert.deepEqual(variants(tools,'edit_working_model'),[]);
  assert.ok(!tools.some(tool=>types.includes(tool.name)));
  const edits=variants(tools,'apply_project_edits');
  assert.deepEqual(edits,variants(tools,'evaluate_project_edits'));
  assert.deepEqual(edits.map(op=>op.properties.type.const).sort(),types);
  for (const op of edits) {
    assert.equal(op.additionalProperties,false);
    assert.deepEqual(op.required.slice().sort(),Object.keys(op.properties).sort());
    assert.equal(op.properties.namespace.pattern,extensionNamespacePattern);
    assert.doesNotMatch(JSON.stringify(op),/"\$ref"/);
    assert.ok(op.description);
  }
  const {$defs}=await http('schemas/project-v1.json');
  assert.equal($defs.ProjectState.properties.extensions.$ref,'#/$defs/ProjectExtensions');
  const {revisionId}=await call('apply_project_edits',{...base,operationId:'add',edits:[set]});
  const overview=await call('get_model_documentation',{revisionId});
  assert.ok(overview.topics.includes('extensions'));
  assert.deepEqual(overview.capabilities.extensionDefinitions,[{namespace,schemaVersion,dependsOn,description}]);
  const doc=await call('get_model_documentation',{topic:'extensions',revisionId});
  assert.deepEqual(doc,await http('documentation?topic=extensions&revisionId='+revisionId));
  assert.deepEqual(doc.definitions,overview.capabilities.extensionDefinitions);
  assert.equal(doc.editPath,'typed');
  assert.deepEqual(doc.editTypes.sort(),types);
  assert.equal(doc.extensionsSchema.maxProperties,extensionLimit);
  assert.equal(doc.extensionsSchema.propertyNames.pattern,extensionNamespacePattern);
  const envelope=doc.extensionsSchema.additionalProperties;
  assert.equal(envelope.additionalProperties,false);
  assert.deepEqual(envelope.required,['schemaVersion','dependsOn','data']);
  assert.deepEqual(envelope.properties.dependsOn.items.enum,extensionComponents);
  assert.doesNotMatch(JSON.stringify([overview,doc,tools]),/private-lamp-notes/);
});

test('extension arguments reject malformed batches and client-supplied policies before publication',async t=>{
  const {call,store,base}=fixture(t,registry);
  for (const [edit,field] of [
    [{...set,data:[]},'data'],[{...set,namespace:1},'namespace'],[{...set,dependsOn:[]},'dependsOn'],
    [{...remove,schemaVersion:0},'schemaVersion'],[{...remove,data},'data'],
    [{...upgrade,fromVersion:1.5},'fromVersion'],[{...upgrade,schemaVersion:2},'schemaVersion'],
  ]) {
    const {error}=await call('apply_project_edits',{...base,operationId:'invalid',edits:[set,edit]},'invalid_arguments');
    assert.equal(error.details.path,'/edits/1/'+field);
  }
  await call('evaluate_project_edits',{...base,edits:[{...set,data:null}]},'invalid_arguments');
  await call('edit_working_model',{workingCopyId:'draft',expectedDraftVersion:1,operationId:'source',edits:[set]},'unsupported_edit');
  for (const [edit,code] of [
    [{...set,namespace:'other.lights'},'unsupported_extension'],
    [{...set,schemaVersion:2},'extension_version_conflict'],
    [{...set,data:{roomId:'missing'}},'extension_validation_failed'],
  ]) {
    const {error}=await call('apply_project_edits',{...base,operationId:code,edits:[edit]},code);
    assert.equal(error.documentationTopic,'extensions');
  }
  assert.equal(store.listBranches()[0].headRevisionId,base.baseRevisionId);
});

test('native extensions evaluate without saving and share a receipt over HTTP and MCP',async t=>{
  const {call,http,store,base}=fixture(t,registry);
  const batch={...base,edits:[set]};
  const evaluation=await call('evaluate_project_edits',batch);
  assert.deepEqual(evaluation.issues,[]);
  assert.equal(store.listBranches()[0].headRevisionId,base.baseRevisionId);
  const request={...batch,operationId:'add'};
  const receipt=await http('edits',request);
  assert.deepEqual(await call('apply_project_edits',request),receipt);
  const revision=await call('get_project_revision',{revisionId:receipt.revisionId});
  assert.deepEqual(revision.state.extensions,{[namespace]:{schemaVersion,dependsOn,data}});
  const result=await call('apply_project_edits',{branch,baseRevisionId:receipt.revisionId,operationId:'remove',edits:[remove]});
  assert.equal(store.getRevision(result.revisionId).state.extensions?.[namespace],undefined);
});

test('MCP requires an explicit upgrade from the stored version after a handler update',async t=>{
  const {call,reopen,base}=fixture(t,registry);
  const {revisionId}=await call('apply_project_edits',{...base,operationId:'add',edits:[set]});
  const {call:next}=reopen({[namespace]:{...registry[namespace],schemaVersion:2,
    migrations:{1:value=>({...value,watts:8})},
  }});
  const args={branch,baseRevisionId:revisionId};
  await next('apply_project_edits',{...args,operationId:'skip',edits:[{...set,schemaVersion:2}]},'extension_version_conflict');
  const result=await next('apply_project_edits',{...args,operationId:'upgrade',edits:[upgrade]});
  const revision=await next('get_project_revision',{revisionId:result.revisionId});
  assert.deepEqual(revision.state.extensions[namespace],{schemaVersion:2,dependsOn,data:{...data,watts:8}});
  const prior=await next('get_project_revision',{revisionId});
  assert.deepEqual(prior.state.extensions[namespace],{schemaVersion:1,dependsOn,data});
});

test('setup and full-state HTTP writes cannot bypass authorization, validation or size limits',async t=>{
  const store=createProjectStore({projectId,...database(t),projectExtensions:registry});
  const {state}=setupArguments('plan',{roomId:'workroom',levelId:'upper'});
  state.viewer={};
  const setup={branch,operationId:'initial',state};
  const {call,http}=client(store);
  const reader=transport(createProjectService({store,authorize(_request,{action}) {
    if (action==='write') throw new DesignError(403,'insufficient_scope','This grant allows reads only.');
    return {actor};
  }}));
  const entry={schemaVersion,dependsOn,data};
  await call('initialize_project',{...setup,state:{...state,[namespace]:entry}},'unsupported_component');
  state.extensions={[namespace]:entry};
  await reader.http('setup',setup,403);
  state.extensions={'other.lights':entry};
  await call('initialize_project',setup,'unsupported_extension');
  state.extensions={[namespace]:{...entry,dependsOn:[]}};
  assert.equal((await http('setup',setup,409)).error.code,'unsupported_extension');
  const oversized={...data,notes:'💡'.repeat(65536)};
  state.extensions={[namespace]:{...entry,data:oversized}};
  assert.equal((await http('setup',setup,400)).error.code,'invalid_extension');
  assert.deepEqual(store.listBranches(),[]);
  delete state.extensions;
  const {revisionId}=await call('initialize_project',setup);
  const base={branch,baseRevisionId:revisionId,operationId:'set',edits:[set]};
  await reader.http('edits',base,403);
  await call('apply_project_edits',{...base,edits:[{...set,data:oversized}]},'invalid_extension');
  const {revisionId:head}=await http('edits',base);
  const saved=store.getRevision(head).state;
  await call('commit_changes',{branch,expectedHeadRevisionId:head,state:saved,operationId:'replace'},'unsupported_tool');
  const commit={branch,expectedHeadRevisionId:head,operationId:'replace',state:{...saved,extensions:{}}};
  await reader.http('commits',commit,403);
  assert.equal((await http('commits',commit,409)).error.code,'extension_edit_required');
  commit.state.extensions={[namespace]:{...entry,data:{...data,notes:'replacement'}}};
  assert.equal((await http('tools/commit_changes',commit,409)).error.code,'extension_edit_required');
  assert.equal(store.listBranches()[0].headRevisionId,head);
  delete commit.state.extensions;
  commit.state.viewer.title='Legacy client';
  const result=await http('commits',commit);
  assert.deepEqual(store.getRevision(result.revisionId).state.extensions,saved.extensions);
});

test('hosted discovery queries one home per catalog and enforces the selected home’s registry',async t=>{
  let enabled;
  const {env,directory,login}=homeApp(t,undefined,{createProjectExtensions:({projectId})=>projectId===enabled?registry:undefined});
  const cookie=await login('inez');
  const create=async slug=>(await directory.changeHome('inez','create',{name:slug,slug,requestId:slug})).project.id;
  const other=await create('alder');
  const similar=await create('brook');
  enabled=await create('linden');
  const calls=[other,similar,enabled].map(id=>t.mock.method(env.PROJECTS.get(env.PROJECTS.idFromName(id)),'productionMcp'));
  let worker=createHostedWorker();
  const request=(path,init)=>worker.fetch(new Request(new URL(path,origin),init),env);
  const rpc=await connectRpc(request,cookie);
  const list=async()=>(await (await rpc('tools/list')).json()).result.tools;
  const call=async(name,args)=>(await (await rpc('tools/call',{name,arguments:args})).json()).result.structuredContent;
  await list();
  assert.equal(calls.reduce((count,fn)=>count+fn.mock.callCount(),0),1);
  for (const fn of calls) fn.mock.resetCalls();
  worker=createHostedWorker(undefined,undefined,{homeToolGroup:id=>id===enabled?'lights':'default'});
  const tools=await list();
  assert.equal(calls[0].mock.callCount()+calls[1].mock.callCount(),1);
  assert.equal(calls[2].mock.callCount(),1);
  assert.equal(variants(tools,'apply_project_edits').length,3);
  assert.ok(!JSON.stringify(tools).includes(enabled));
  assert.ok(!JSON.stringify(tools).includes(namespace));
  const installed=await call('get_model_documentation',{projectId:enabled,topic:'extensions'});
  assert.equal(installed.definitions[0].namespace,namespace);
  const absent=await call('get_model_documentation',{projectId:other,topic:'extensions'});
  assert.deepEqual(absent.definitions,[]);
  const denied=await call('apply_project_edits',{projectId:other,branch,baseRevisionId:'base',operationId:'add',edits:[set]});
  assert.equal(denied.error.code,'unsupported_edit');
});
