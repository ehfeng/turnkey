import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {nodeDesignStorage} from '../server/design-plugin.mjs';
import {createProjectStore} from '../server/project-store.mjs';
import {createProjectService,validateToolArguments} from '../server/project-api.mjs';
import {createAccountMcpService} from '../server/account-mcp.mjs';
import {handleProjectMcpRequest} from '../server/project-mcp.mjs';
import {handlePublicApi} from '../server/public-api.mjs';
import {publicOpenApi} from '../server/public-openapi.mjs';

const origin = 'https://design.example';
const projectId = 'winter-garden';
const roomId = 'library';
const branch = 'survey';
const state = {
  viewer:{},
  model:{schemaVersion:1,levels:[{id:'court',name:'Court',elevationMm:0}],
    rooms:[{id:roomId,name:'Library',levelId:'court',polygonMm:[[0,0],[6000,0],[6000,4000],[0,4000]]}],
    walls:[{id:'south',roomIds:[roomId],startMm:[0,-50],endMm:[6000,-50],heightMm:2900,thicknessMm:100}],
    openings:[]},
  catalog:{assets:[{id:'bench',widthMm:500,depthMm:500,heightMm:500,
    placementEnvelope:{support:'floor',minMm:[-250,-250,0],maxMm:[250,250,500]}}]},
  design:{schemaVersion:1,geometryRevision:'survey',
    instances:['chair','desk'].map((id,i)=>({id,assetRevision:'bench',roomId,xMm:1000+2000*i,yMm:1000,zMm:0,yawDeg:0}))},
};

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const store = createProjectStore({projectId,...nodeDesignStorage(db)});
  const actor = {id:'writer'};
  const project = createProjectService({store,authorize:()=>({actor})});
  const account = createAccountMcpService({
    authenticate:()=>({actor,canWrite:true,homes:[{id:projectId,name:'Winter garden',slug:'winter-garden'}]}),
    projectService:()=>project,
  });
  async function api(name,args) {
    const request = new Request(origin+'/api/v1/'+name,args && {
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(args),
    });
    const response = await handlePublicApi(request,account);
    const body = await response.json();
    assert.equal(response.status,200,name+' '+JSON.stringify(body.error));
    return body;
  }
  return {api,account,store};
}

test('OpenAPI preserves the installed descriptor for each authenticated operation',async t=>{
  const {api,account} = fixture(t);
  const spec = await api('openapi.json?projectId='+projectId);
  assert.equal(spec.openapi,'3.1.0');
  assert.equal(spec.servers[0].url,origin);
  assert.deepEqual(spec.security,[{bearerAuth:[]}]);
  assert.equal(spec.components.securitySchemes.bearerAuth.scheme,'bearer');
  const discovery = spec.paths['/api/v1/openapi.json'].get;
  assert.equal(discovery.parameters[0].name,'projectId');
  assert.equal(discovery.parameters[0].in,'query');
  const request = new Request(origin+'/mcp',{method:'POST',
    headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})});
  const {result:{tools}} = await (await handleProjectMcpRequest(request,account)).json();
  for (const [path,{post}] of Object.entries(spec.paths)) {
    if (!post) continue;
    const name = post.operationId;
    assert.equal(path,'/api/v1/'+name);
    const tool = tools.find(entry=>entry.name===name);
    const doc = await api('get_model_documentation',{projectId,topic:'tool/'+name});
    const input = post.requestBody.content['application/json'];
    assert.deepEqual(input.schema,tool.inputSchema,name);
    assert.deepEqual(input.schema,doc.inputSchema,name);
    if (input.example) validateToolArguments(input.example,input.schema);
    const output = post.responses[200].content['application/json'].schema;
    assert.equal(output.type,'object',name);
    assert.deepEqual(output,tool.outputSchema,name);
    assert.deepEqual(output,doc.outputSchema,name);
    for (const status of [400,401,403,404,409,413,415,'default']) {
      const ref = post.responses[status].$ref;
      assert.ok(spec.components.responses[ref.split('/').at(-1)],name+' '+status);
    }
  }
  assert.equal(spec.paths['/api/v1/evaluate_layouts'].post['x-turnkey-read-only'],true);
  assert.equal(spec.paths['/api/v1/apply_project_edits'].post['x-turnkey-read-only'],false);
  assert.ok(!spec.paths['/api/v1/commit_changes']);
});

test('native operations return the documented fields through account HTTP',async t=>{
  const {api} = fixture(t);
  const {paths} = await api('openapi.json');
  const checked = new Set();
  async function call(name,args={}) {
    const operation = paths['/api/v1/'+name].post;
    const input = name==='list_homes' ? {} : {projectId,...args};
    validateToolArguments(input,operation.requestBody.content['application/json'].schema);
    const result = await api(name,input);
    const schema = operation.responses[200].content['application/json'].schema;
    validateToolArguments(result,schema);
    checked.add(name);
    return result;
  }
  assert.equal((await call('list_homes')).homes[0].projectId,projectId);
  assert.equal((await call('evaluate_project_edits',{state})).baseRevisionId,null);
  const {revisionId} = await call('initialize_project',{branch,state,operationId:'first'});
  const {branches} = await call('list_branches',{includeAccess:true,includeComparison:true});
  assert.equal(branches[0].headRevisionId,revisionId);
  assert.equal((await call('get_model_documentation',{revisionId})).editPath,'typed');
  await call('get_project_revision',{revisionId});
  await call('get_room_context',{revisionId,roomId});
  await call('find_model_objects',{revisionId,type:'furniture',limit:1});
  await call('measure_geometry',{revisionId,targets:[{type:'room',id:roomId}]});
  await call('render_room',{revisionId,roomId});
  const queries = [{type:'clearance',instanceIds:['chair','desk']}];
  await call('query_geometry',{revisionId,queries});
  const edits = [{type:'move_furniture',id:'chair',pose:{xMm:1300}}];
  const base = {branch,baseRevisionId:revisionId};
  const report = await call('evaluate_project_edits',{...base,edits,queries});
  assert.equal(report.results[0].distanceMm,1200);
  // Reuse the advertised example with the fixture's branch and room.
  const example = paths['/api/v1/evaluate_layouts'].post.requestBody.content['application/json'].example;
  const layouts = await call('evaluate_layouts',{...example,projectId,...base,roomId,
    candidates:[...example.candidates,{id:'missing',edits:[{...edits[0],id:'unknown'}]}]});
  assert.deepEqual(layouts.candidates.map(c=>c.status),['pass','pass','blocked']);
  assert.deepEqual(layouts.candidates.slice(0,2).map(c=>c.results[0].distanceMm),[1100,700]);
  const operationId = 'move-chair';
  const saved = await call('apply_project_edits',{...base,edits,operationId,expectedHeadRevisionId:revisionId});
  assert.equal((await call('get_operation_receipt',{operationId})).revisionId,saved.revisionId);
  const compared = await call('compare_revisions',{from:revisionId,to:saved.revisionId});
  assert.equal(new URL(compared.viewerUrl).searchParams.get('compareTo'),saved.revisionId);
  assert.ok(!Object.hasOwn(compared,'comparisonImages'));
  assert.ok(!Object.hasOwn(compared,'comparisonScene'));
  await call('list_project_history',{head:saved.revisionId,limit:1});
  await call('create_branch',{fromRevisionId:revisionId,name:'alternative',operationId:'fork'});
  assert.deepEqual(checked,new Set(Object.values(paths).flatMap(({post})=>post ? [post.operationId] : [])));
});

test('source-only history can retain explicit nulls for missing model and records',async t=>{
  const {api,store} = fixture(t);
  const revisionId = 'archive';
  const archived = {repository:{commit:'a'.repeat(40)},model:null,records:null,design:null,boards:null,viewer:null};
  store.importHistory({actor:'importer',operationId:'archive-import',branches:[],revisions:[{
    id:revisionId,parentRevisionIds:[],createdAt:'2025-01-01T00:00:00Z',actor:null,completeness:'source-only',state:archived,
  }]});
  const {paths} = await api('openapi.json');
  const schema = paths['/api/v1/get_project_revision'].post.responses[200].content['application/json'].schema;
  const revision = await api('get_project_revision',{projectId,revisionId});
  assert.deepEqual(revision.state,archived);
  validateToolArguments(revision,schema);
  for (const key of ['model','records']) {
    assert.deepEqual(schema.properties.state.properties[key].anyOf.map(option=>option.type),['object','null']);
  }
});

test('discovery on a narrower coordinator omits unsupported examples and output promises',()=>{
  const inputSchema = {type:'object',properties:{projectId:{const:projectId},edits:{type:'array'}}};
  const {paths} = publicOpenApi([{name:'apply_project_edits',inputSchema}],origin);
  assert.deepEqual(Object.keys(paths),['/api/v1/openapi.json','/api/v1/apply_project_edits']);
  const {post} = paths['/api/v1/apply_project_edits'];
  assert.equal(post.requestBody.content['application/json'].example,undefined);
  assert.deepEqual(post.responses[200].content['application/json'].schema,{type:'object'});
});
