import assert from 'node:assert/strict';
import test from 'node:test';
import {serveProjectRenderMcp} from '../hosted/worker-render-mcp.mjs';
import {createAccountMcpService} from '../server/account-mcp.mjs';
import {designRequestTools} from '../server/design-request-tools.mjs';
import {createProjectService} from '../server/project-api.mjs';
import {handleProjectMcpRequest} from '../server/project-mcp.mjs';

const projectId = 'greenhouse';
const model = {
  levels:[{id:'mezzanine',name:'Mezzanine',elevationMm:2400}],
  rooms:[{id:'winter-garden',name:'Winter Garden',levelId:'mezzanine',polygonMm:[[0,0],[3000,0],[3000,2400],[0,2400]]}],
};
const revisions = new Map([
  ['native-head',{id:'native-head',state:{model}}],
  ['source-head',{id:'source-head',state:{model,source:{repositoryId:'greenhouse-repo'}}}],
  ['imported-head',{id:'imported-head',state:{model},completeness:'source-only'}],
]);

function fixture({id = projectId, source = false, tools = []} = {}) {
  return createProjectService({
    store:{projectId:id, supportedEditTypes:['add_window'], applyEdits(){}, updateBoards(){},
      branchTree(){}, revisionNeighbors(){}, compare(){}, deleteBranch(){}, createCheckpoint(){}, listCheckpoints(){}, getCheckpoint(){},
      getRevision:revisionId => revisions.get(revisionId)},
    authorize:() => ({actor:'editor'}),
    sourceAuthoring:source ? {projectId:id,search(){},readBatch(){}} : undefined,
    workflows:{projectId:id,runnerEnabled:true},
    boardTools:{uploadFloorPlan(){}},
    tools,
  });
}

function request(method, params) {
  return new Request('https://fixture.example/mcp', {
    method:'POST', headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),
  });
}

async function docs(fetch, args = {}) {
  const response = await fetch(request('tools/call', {name:'get_model_documentation',arguments:{projectId,...args}}));
  const {result} = await response.json();
  assert.equal(result.isError,false,JSON.stringify(result));
  assert.deepEqual(JSON.parse(result.content[0].text),result.structuredContent);
  return result.structuredContent;
}

function workflow(index, id) {
  return index.workflows.find(group => group.id === id);
}

function checkWorkflowTools(index) {
  const available = new Set([...index.tools,...(index.accountTools ?? [])].map(tool => tool.name));
  for (const group of index.workflows) {
    for (const name of group.tools) assert.ok(available.has(name),group.id+' contains unavailable tool '+name);
  }
}

test('project documentation preserves the tool list and routes each exact revision to its edit workflow', async () => {
  const imageTool = {name:'upload_project_image',description:'Upload a verified image.',inputSchema:{type:'object',properties:{}}};
  const service = fixture({source:true,tools:[imageTool]});
  const fetch = req => handleProjectMcpRequest(req,service);
  const {result:{tools}} = await (await fetch(request('tools/list',{}))).json();
  const index = await docs(fetch);
  assert.deepEqual(index.tools,tools.map(({name,description}) => ({name,description})));
  assert.deepEqual(workflow(index,'setup').tools,['upload_project_image','initialize_project']);
  assert.ok(!workflow(index,'find_home'));
  assert.ok(!index.tools.some(tool => tool.name === 'add_window' || tool.name === 'commit_changes'));
  checkWorkflowTools(index);
  const proposalTools = workflow(index,'merge_alternatives').tools;
  assert.deepEqual(proposalTools, ['list_branches','prepare_merge','get_merge_plan','resolve_merge_conflicts',
    'list_proposals','get_proposal','comment_proposal','accept_proposal','decline_proposal']);
  assert.deepEqual(workflow(index,'decision_history').tools,['list_decisions','get_decision']);
  assert.ok(index.topics.includes('proposals') && index.topics.includes('decisions'));
  const proposals = await docs(fetch,{topic:'proposals'});
  for (const name of proposalTools) assert.ok(proposals.text.includes(name),name);
  assert.doesNotMatch(proposals.text,/commit_merge|submit_fork_proposal/);
  const decisions = await docs(fetch,{topic:'decisions'});
  for (const key of ['relatedDecisions','supersedesChoiceIds','supersedesDecisionIds','roomId','objectId','branch','outcome'])
    assert.ok(decisions.text.includes(key),key);
  for (const id of ['inspect_design','merge_alternatives']) assert.match(workflow(index,id).guide,/relatedDecisions/);
  assert.match(proposals.text,/relatedDecisions/);
  const grouped = new Set(index.workflows.flatMap(group => group.tools));
  assert.deepEqual(index.tools.filter(tool => !grouped.has(tool.name)),[]);

  assert.ok(workflow(index,'edit_model') && workflow(index,'edit_source'));
  const typed = await docs(fetch,{revisionId:'native-head'});
  assert.equal(typed.editPath,'typed');
  assert.deepEqual(workflow(typed,'edit_model').tools,['apply_project_edits']);
  assert.ok(!workflow(typed,'edit_source'));
  const source = await docs(fetch,{revisionId:'source-head'});
  assert.equal(source.editPath,'working_copy');
  assert.deepEqual(workflow(source,'edit_source').tools.slice(-4),
    ['preview_working_copy','review_working_copy','commit_working_copy','reconcile_working_copy']);
  assert.ok(!workflow(source,'edit_model'));
  const imported = await docs(fetch,{revisionId:'imported-head'});
  assert.equal(imported.editPath,'unavailable');
  assert.ok(!workflow(imported,'edit_model') && !workflow(imported,'edit_source'));
});

test('account documentation uses the selected home and scopes shared design workflows', async () => {
  const services = new Map([
    [projectId,fixture({tools:designRequestTools})],
    ['orangery',fixture({id:'orangery',source:true})],
    ['solarium',fixture({id:'solarium',tools:designRequestTools})],
  ]);
  const account = createAccountMcpService({
    authenticate:() => ({actor:{id:'editor'},canWrite:true,homes:[...services.keys()].map(id => ({id}))}),
    projectService(id) {
      const service = services.get(id);
      return {
        listTools:service.listTools,
        execute:(name,args) => handleProjectMcpRequest(request('tools/call',{name,arguments:args}),service),
      };
    },
    publicDesignEnabled:id => ['shared-orchard','solarium'].includes(id),
    publicDesign:async name => {
      assert.equal(name,'get_public_design');
      return {status:200,value:{publicationId:'orchard-publication'}};
    },
  });
  const fetch = req => handleProjectMcpRequest(req,account);
  const {result:{tools}} = await (await fetch(request('tools/list',{}))).json();
  assert.ok(tools.some(tool => tool.name === 'open_working_copy'));
  assert.ok(tools.some(tool => tool.name === 'fork_design'));

  const home = await docs(fetch);
  assert.deepEqual(workflow(home,'find_home').tools,['list_homes']);
  assert.ok(workflow(home,'edit_model') && !workflow(home,'edit_source'));
  assert.ok(!workflow(home,'contribute_to_shared_design') && !workflow(home,'review_fork_proposals'));
  checkWorkflowTools(home);

  const member = await docs(fetch,{projectId:'solarium',topic:'fork_proposals'});
  assert.deepEqual(workflow(member,'publish_design').tools,['get_public_design','publish_design','unpublish_design']);
  assert.deepEqual(workflow(member,'accept_fork_proposal').tools,['get_fork_proposal','prepare_fork_merge','accept_fork_proposal']);
  assert.ok(!member.tools.some(tool => tool.name==='list_decisions' || tool.name==='get_proposal'));
  assert.match(member.text,/private summary/);
  checkWorkflowTools(member);

  const shared = await docs(fetch,{projectId:'shared-orchard'});
  assert.deepEqual(shared.workflows.map(group => group.id),['contribute_to_shared_design','review_fork_proposals']);
  assert.ok(shared.tools.some(tool => tool.name === 'publish_design'));
  assert.deepEqual(shared.tools.map(tool=>tool.name),designRequestTools.map(tool=>tool.name));
  assert.doesNotMatch(shared.text,/list_proposals|list_decisions|accept_proposal/);
  assert.deepEqual(workflow(shared,'review_fork_proposals').tools,['list_fork_proposals','get_fork_proposal','review_fork_proposal']);
  checkWorkflowTools(shared);
  for (const topic of ['proposals','decisions','tool/get_decision','tool/list_proposals']) {
    const response = await fetch(request('tools/call',{name:'get_model_documentation',arguments:{projectId:'shared-orchard',topic}}));
    const {result} = await response.json();
    assert.equal(result.structuredContent.error.code,'project_not_found',topic);
  }
});

test('the hosted project overlay adds the saved 3D view to the inspection workflow', async () => {
  const service = fixture();
  const forward = req => handleProjectMcpRequest(req,service);
  const local = await docs(forward);
  assert.ok(!workflow(local,'inspect_design').tools.includes('render_view'));
  const hosted = await docs(req => serveProjectRenderMcp(req,{BROWSER:{}},projectId,{},forward));
  assert.ok(workflow(hosted,'inspect_design').tools.includes('render_view'));
  checkWorkflowTools(hosted);
});
