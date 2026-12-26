import assert from 'node:assert/strict';
import test from 'node:test';
import {createAccountMcpService} from '../server/account-mcp.mjs';
import {catalogMetadata} from '../server/mcp-catalog.mjs';
import {createProjectService, handleProjectRequest} from '../server/project-api.mjs';
import {handleProjectMcpRequest} from '../server/project-mcp.mjs';

const projectId = 'orchard';
const internal = ['commit_changes', 'set_working_inputs', 'get_project_session', 'get_branch_snapshot',
  'get_branch_changes', 'list_project_events', 'get_event_deliveries'];
const hiddenTopics = ['webhooks', 'board_snapshots', 'branch_sync', ...internal.map(name => 'tool/'+name)];
const names = tools => tools.map(tool => tool.name);
function agent(service) {
  async function rpc(method, params) {
    const request = new Request('https://test.example/mcp', {
      method:'POST', headers:{'Content-Type':'application/json', Accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0', id:5, method, params}),
    });
    const response = await handleProjectMcpRequest(request, service);
    assert.equal(response.status, 200);
    return (await response.json()).result;
  }
  async function call(name, args = {}, error) {
    const result = await rpc('tools/call', {name, arguments:{projectId,...args}});
    assert.equal(result.isError, Boolean(error), name);
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    if (error) assert.equal(result.structuredContent.error.code, error, name);
    return result.structuredContent;
  }
  return {call, list:() => rpc('tools/list')};
}

test('project MCP distinguishes additive writes from edits that can delete or overwrite',async ()=>{
  const service=createProjectService({
    store:{projectId,updateBoards(){},deleteBranch(){},createCheckpoint(){},applyEdits(){}},
    authorize:()=>({actor:'editor'}),
    sourceAuthoring:{projectId},
    boardTools:{uploadFloorPlan(){}},
  });
  const {tools}=await agent(service).list();
  for (const tool of tools) {
    for (const key of ['readOnlyHint','destructiveHint','openWorldHint'])
      assert.equal(typeof tool.annotations[key],'boolean',tool.name+' '+key);
    if (tool.annotations.readOnlyHint) assert.equal(tool.annotations.destructiveHint,false,tool.name);
  }
  const additive=['create_branch','create_design_checkpoint','prepare_merge','resolve_merge_conflicts','comment_proposal',
    'open_working_copy','upload_floor_plan','save_pins','assign_pin_room'];
  const destructive=['delete_branch','accept_proposal','decline_proposal','revert_revision','apply_project_edits',
    'edit_working_files','edit_working_model','commit_working_copy','assign_board_pins','attach_pin_image'];
  for (const name of [...additive,...destructive]) {
    const {annotations}=tools.find(tool=>tool.name===name);
    assert.equal(annotations.readOnlyHint,false,name);
    assert.equal(annotations.destructiveHint,destructive.includes(name),name);
    assert.equal(annotations.openWorldHint,false,name);
  }
});

test('proposal and decision schemas match the MCP catalog and its examples', async () => {
  const client = agent(createProjectService({store:{projectId},authorize:()=>({actor:'editor'})}));
  const {tools} = await client.list();
  const byName = new Map(tools.map(tool=>[tool.name,tool]));
  assert.equal(byName.has('commit_merge'),false);
  for (const name of ['list_proposals','get_proposal','list_decisions','get_decision']) {
    const tool = byName.get(name);
    assert.equal(tool.annotations.readOnlyHint,true);
    const key = name === 'get_proposal' ? ['planId'] : name === 'get_decision' ? ['decisionId'] : [];
    assert.deepEqual(tool.inputSchema.required,['projectId',...key]);
  }
  const prepare = byName.get('prepare_merge').inputSchema;
  assert.equal(prepare.properties.title.maxLength,120);
  assert.equal(prepare.properties.description.maxLength,2048);
  assert.deepEqual(prepare.required,['projectId','sourceBranch','targetBranch','expectedSourceHeadRevisionId','expectedTargetHeadRevisionId','operationId']);
  for (const name of ['accept_proposal','decline_proposal']) {
    const schema = byName.get(name).inputSchema;
    const doc = await client.call('get_model_documentation',{topic:'tool/'+name});
    assert.deepEqual(doc.inputSchema,schema);
    assert.deepEqual(schema.required,['projectId','planId','operationId','summary']);
    assert.equal(schema.properties.summary.minLength,1);
    for (const field of ['summary','rationale']) {
      assert.equal(schema.properties[field].format,'source-text');
      assert.equal(schema.properties[field].maxLength,2048);
    }
    assert.equal(schema.properties.supersedesDecisionId.type,'string');
    assert.equal(Boolean(schema.properties.summaries),name==='accept_proposal');
  }
  const {examples} = await client.call('get_model_documentation',{topic:'examples'});
  assert.ok(!examples.some(row=>row.tool==='commit_merge'));
  const decisions = examples.filter(row=>row.tool==='accept_proposal');
  assert.ok(decisions.length && decisions.every(row=>row.arguments.summary && row.arguments.rationale));
  const prior=examples.find(row=>row.tool==='get_proposal').result.relatedDecisions[0];
  const choices=decisions.find(row=>row.arguments.choices).arguments.choices;
  assert.equal(choices.length,2);
  assert.deepEqual(choices[0].supersedesChoiceIds,[prior.choices[0].id]);
});

test('one initial empty account catalog exposes scoped choices and decision filters for both proposal paths',async () => {
  const client=agent(createAccountMcpService({
    authenticate:()=>({actor:{id:'owner'},canManageHomes:true,canWrite:true,supportsHomeCreation:true,supportsAgentSetup:true,homes:[]}),
    createHome:async()=>{}, publicDesign:async()=>{}, projectService:()=>assert.fail('No project exists yet.'),
  }));
  const {tools}=await client.list();
  const byName=new Map(tools.map(tool=>[tool.name,tool]));
  for (const name of ['get_room_context','prepare_merge','resolve_merge_conflicts','get_merge_plan','get_proposal','prepare_fork_merge'])
    assert.match(byName.get(name).description,/relatedDecisions/,name);
  const list=byName.get('list_decisions').inputSchema;
  assert.deepEqual(list.required,['projectId']);
  for (const key of ['roomId','objectId','branch']) assert.equal(list.properties[key].type,'string');
  assert.deepEqual(list.properties.outcome.enum,['accepted','declined']);
  const {choices}=byName.get('accept_proposal').inputSchema.properties;
  assert.equal(choices.minItems,1);
  assert.equal(choices.maxItems,50);
  assert.deepEqual(choices.items.required,['summary']);
  assert.equal(choices.items.additionalProperties,false);
  assert.match(choices.items.properties.rationale.description,/encouraged/);
  for(const key of ['objectIds','roomIds','supersedesChoiceIds']) assert.ok(choices.items.properties[key].uniqueItems);
  for(const name of ['accept_proposal','decline_proposal','accept_fork_proposal','review_fork_proposal']){
    const schema=byName.get(name).inputSchema;
    assert.deepEqual(schema.properties.choices,choices,name);
    assert.ok(!schema.required.includes('choices'));
    for(const field of ['supersedesDecisionIds','supersedesChoiceIds']) assert.ok(schema.properties[field].uniqueItems);
  }
});

test('MCP rejects invalid choices and history filters before dispatch',async () => {
  const client=agent(createProjectService({store:{projectId},authorize:()=>({actor:'editor'})}));
  const base={planId:'offer',operationId:'accept',summary:'Adjust the nook'};
  const valid={summary:'Move the chair'};
  for(const choices of [[],Array(51).fill(valid),[{}],[{summary:' '}],[{...valid,id:'forged'}],
    [{...valid,roomIds:[]}],[{...valid,objectIds:['chair','chair']}],[{...valid,supersedesChoiceIds:[2]}]])
    await client.call('accept_proposal',{...base,choices},'invalid_arguments');
  await client.call('decline_proposal',{...base,supersedesDecisionIds:['d','d']},'invalid_arguments');
  await client.call('list_decisions',{outcome:'pending'},'invalid_arguments');
});

test('internal calls are unavailable through MCP, including guessed tool names and documentation topics', async () => {
  const writes = [];
  const commit = {branch:'main',expectedHeadRevisionId:'r1',operationId:'replace',state:{}};
  const draft = {workingCopyId:'w',expectedDraftVersion:0,operationId:'update',components:{catalog:{}}};
  const service = createProjectService({
    store:{projectId, commit:args => writes.push(args.operationId), branchSnapshot(){}, branchChanges(){},
      supportedEditTypes:['resize_wall'], applyEdits:({edits}) => ({edits})},
    authorize:() => ({actor:'editor'}),
    sourceAuthoring:{projectId, replaceInputs:args => writes.push(args.operationId)},
    workflows:{projectId,subscriptionsEnabled:true},
  });
  const {call, list} = agent(service);
  const {tools,_meta} = await list();
  assert.deepEqual(_meta, await catalogMetadata(tools));
  const docs = await call('get_model_documentation');
  assert.deepEqual(names(docs.tools), names(tools));
  for (const name of ['get_operation_receipt','apply_project_edits','edit_working_model','list_branches'])
    assert.ok(names(tools).includes(name), name);
  const inputs = {commit_changes:commit, set_working_inputs:draft};
  for (const name of internal) {
    assert.ok(names(service.listTools()).includes(name), name);
    assert.ok(!names(tools).includes(name), name);
    await call(name, inputs[name], 'unsupported_tool');
  }
  for (const topic of hiddenTopics) {
    assert.ok(!docs.topics.includes(topic), topic);
    await call('get_model_documentation', {topic}, 'unknown_topic');
  }
  assert.deepEqual(writes, []);

  // The same project service still supports authorized calls from internal clients.
  const url = 'https://test.example/api/projects/'+projectId+'/';
  for (const [name,input] of Object.entries(inputs)) {
    const request = new Request(url+'tools/'+name, {method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(input)});
    assert.equal((await handleProjectRequest(request, service)).status, 200);
  }
  assert.deepEqual(writes, ['replace','update']);
  const topic = await handleProjectRequest(new Request(url+'documentation?topic=branch_sync'),service);
  assert.equal((await topic.json()).topic,'branch_sync');
  assert.ok(!names(tools).includes('resize_wall'));
  const args = {branch:'main',baseRevisionId:'r1',operationId:'edit',id:'east',heightMm:2300};
  const old = await call('resize_wall', args);
  assert.deepEqual(old.edits,[{type:'resize_wall',id:'east',heightMm:2300}]);
});

test('account filters older coordinators per home and keeps a legacy-only tool reachable', async () => {
  const homes = [{id:projectId}];
  const forwarded = [];
  const account = createAccountMcpService({
    authenticate:() => ({actor:{id:'editor'},canWrite:true,homes}),
    projectService(id) {
      const tools = [...internal,'upload_floor_plan','resize_wall','get_model_documentation','custom_tool',
        ...(id===projectId ? ['upload_project_image','apply_project_edits'] : [])]
        .map(name => ({name,inputSchema:{type:'object',properties:{}}}));
      const batch = tools.find(t => t.name === 'apply_project_edits');
      if (batch) batch.inputSchema.properties.edits = {items:{oneOf:[{properties:{type:{const:'resize_wall'}}}]}};
      return {listTools:() => tools, execute(name, args, request, id) {
        forwarded.push(name);
        const structuredContent = {tools,topics:['branch_sync','rooms','webhooks','board_snapshots']};
        return Response.json({jsonrpc:'2.0',id,result:{isError:false,structuredContent,
          content:[{type:'text',text:JSON.stringify(structuredContent)}]}});
      }};
    },
  });
  const {call,list} = agent(account);
  const {tools,_meta} = await list();
  assert.deepEqual(_meta, await catalogMetadata(tools,'account','app'));
  assert.deepEqual(names(tools), ['list_homes','get_model_documentation','custom_tool','upload_project_image','apply_project_edits']);
  for (const name of internal) await call(name,{},'unsupported_tool');
  for (const topic of hiddenTopics) await call('get_model_documentation',{topic},'unknown_topic');
  assert.deepEqual(forwarded, []);
  const docs = await call('get_model_documentation');
  assert.deepEqual(names(docs.tools), names(tools).slice(1));
  assert.deepEqual(docs.topics,['rooms']);
  homes.push({id:'watermill'});
  const combined = await list();
  const legacy = await call('get_model_documentation',{projectId:'watermill'});
  for (const name of ['upload_floor_plan','resize_wall']) {
    assert.ok(names(combined.tools).includes(name));
    assert.ok(names(legacy.tools).includes(name));
  }
});

test('account batches combine supported edits without hiding unrelated custom tools or narrowing older catalogs', async () => {
  const typed = [{id:projectId},{id:'barn'},{id:'chapel'}];
  let homes = typed;
  const authorize = () => ({actor:'owner'});
  const customDoor = {name:'add_door',description:'Custom door template.',mutates:true,
    inputSchema:{type:'object',properties:{projectId:{type:'string'},template:{type:'string'}},required:['projectId','template']},
    execute:args => ({applied:args.template})};
  const projectService = id => createProjectService({
    store:{projectId:id, supportedEditTypes:id==='legacy' ? [] : [id===projectId ? 'resize_wall' : 'add_door'],
      applyEdits:({edits}) => ({edits})},
    authorize, tools:id===projectId ? [customDoor] : [],
  });
  const {list,call} = agent(createAccountMcpService({
    authenticate:() => ({actor:'owner',canWrite:true,homes}), projectService,
  }));
  const variants = tool => tool.inputSchema.properties.edits.items.oneOf?.map(op => op.properties.type.const);
  const batch = tools => tools.find(tool => tool.name === 'apply_project_edits');
  for (const order of [typed, typed.toReversed()]) {
    homes = order;
    const {tools,_meta} = await list();
    assert.deepEqual(_meta,await catalogMetadata(tools,'account','app'));
    assert.deepEqual(variants(batch(tools)).sort(),['add_door','resize_wall']);
    assert.equal(batch(tools).inputSchema.properties.projectId.const,undefined);
    assert.deepEqual(batch(tools).securitySchemes[0].scopes,['turnkey:read','turnkey:write']);
    assert.equal(tools.find(t=>t.name==='add_door').description, customDoor.description);
    assert.ok(!names(tools).includes('resize_wall'));
    homes = [...order, {id:'legacy'}];
    assert.equal(variants(batch((await list()).tools)),undefined);
    homes = [{id:'legacy'}, ...order];
    assert.equal(variants(batch((await list()).tools)),undefined);
  }
  for (const id of [projectId,'barn']) {
    const direct = agent(projectService(id));
    const index = await call('get_model_documentation',{projectId:id});
    assert.deepEqual(names(index.tools), names((await direct.list()).tools));
    assert.equal(names(index.tools).includes('add_door'), id===projectId);
    assert.ok(!names(index.tools).includes('resize_wall'));
    const doc = await call('get_model_documentation',{projectId:id,topic:'tool/apply_project_edits'});
    assert.deepEqual(variants(doc),[id===projectId ? 'resize_wall' : 'add_door']);
  }
  assert.deepEqual(await call('add_door',{template:'double'}),{applied:'double'});
  const edits = [{type:'add_door',id:'d1',wallId:'east',offsetMm:500,widthMm:800,sillMm:0,heightMm:2100}];
  const args = {branch:'main',operationId:'fit',baseRevisionId:'before',edits};
  assert.deepEqual((await call('apply_project_edits',{projectId:'barn',...args})).edits,edits);
  await call('apply_project_edits',args,'unsupported_edit');
});
