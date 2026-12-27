import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {sampleApartment} from '../hosted/public-model.mjs';
import {nodeDesignStorage} from '../server/design-plugin.mjs';
import {createProjectAppCoordinator} from '../server/project-app-coordinator.mjs';
import {createProjectService, handleProjectRequest} from '../server/project-api.mjs';
import {handleProjectMcpRequest} from '../server/project-mcp.mjs';
import {createProjectStore} from '../server/project-store.mjs';
import {createGitSourceRepository} from '../server/source-git-node.mjs';
import {setupArguments} from './fixtures/native-home.mjs';
import {homeApp} from './fixtures/home-app.mjs';

const editorsOnly = {status:403,value:{error:'Only an owner, admin or contributor can edit this layout.'}};
const signIn = {status:403,value:{error:'Sign in with a project editor account.'}};
const uuid = () => crypto.randomUUID();

// Exercise the private binding that the app Worker calls. The app and the
// coordinators deploy separately, so its arguments and replies are a contract.
async function nativeHome(t, roles = {owner:'owner'}) {
  const app = homeApp(t), project = {id:'woodland',slug:'woodland',publicBranches:[]};
  const coordinator = app.env.PROJECTS.get(app.env.PROJECTS.idFromName(project.id));
  const directory = {membership:async subject => roles[subject] ? {role:roles[subject]} : null,
    projectById:async () => project};
  app.env.HOME_DIRECTORY = {idFromName:name => name, get:() => directory};
  const {revisionId} = await coordinator.provisionMallornProject(project,{subject:'owner',bundle:sampleApartment()});
  await app.settle();
  const layout = (subject, action, input) => coordinator.productionLayout(subject, action, input);
  const edit = (changes = {}) => ({revisionId,branch:'main',alternative:'',operationId:uuid(),imports:[],
    edits:[{type:'move_furniture',id:'sofa',pose:{xMm:2200}}],...changes});
  const history = () => coordinator.productionBrowserRead('/api/projects/woodland/branches').then(r => r.json());
  return {...app,coordinator,roles,revisionId,layout,edit,history};
}

async function sourceHome(t, roles, mainOwner) {
  const directory = await mkdtemp(join(tmpdir(),'turnkey-layout-test-'));
  t.after(() => rm(directory,{recursive:true,force:true}));
  const git = args => execFileSync('git',args,{cwd:directory,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  git(['init','-b','main']);
  await writeFile(join(directory,'bench.mjs'),'export const slats = 5;\n');
  git(['add','bench.mjs']);
  git(['-c','user.name=fixture','-c','user.email=fixture@example.test','commit','-m','fixture']);
  const commit = git(['rev-parse','HEAD']);
  const repository = createGitSourceRepository({directory:join(directory,'.git'),id:'moss',initialCommit:commit,entrypoints:['bench.mjs']});
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const {sql, transaction} = nodeDesignStorage(db);
  const {state} = setupArguments('plan',{roomId:'alcove',levelId:'attic'});
  state.design.instances = [{id:'seat',roomId:'alcove',assetRevision:'stool',xMm:1200,yMm:1000,zMm:0,yawDeg:0}];
  state.catalog = {schemaVersion:1,assets:[{id:'stool',name:'Stool',widthMm:300,depthMm:300,heightMm:450,notes:'private',
    placementEnvelope:{support:'floor',minMm:[-150,0,0],maxMm:[150,300,450]}}]};
  Object.assign(state,{viewer:{},boards:{},source:{repositoryId:'moss',commit,entrypoints:['bench.mjs'],
    build:{outputId:'first',viewerUrl:'/source-previews/first'}}});
  const store = createProjectStore({sql,transaction,projectId:'moss',validateState:() => true});
  const {revisionId} = store.initializeProject({state,actor:{id:'owner'},operationId:'start'});
  const idFromName = name => ({name, equals:other => other.name === name});
  const env = {SOURCE_PROJECT_ID:'moss',PROJECT_ASSETS:{},PROJECTS:{idFromName},
    ...(mainOwner && {DESIGN_REQUEST_OWNERS:{moss:mainOwner}}),
    ...(roles && {HOME_DIRECTORY:{idFromName, get:() => ({membership:async subject => roles[subject] ? {role:roles[subject]} : null})}})};
  let alarm = null;
  const ctx = {id:idFromName('moss'),waitUntil() {},storage:{sql,transactionSync:transaction,
    getAlarm:async () => alarm,setAlarm:async at => {alarm = at;}}};
  const Coordinator = createProjectAppCoordinator(class {},{authorize:() => null,createSourceAuthoring:() => ({repository,
    async build({state:candidate}) {
      const outputId = createHash('sha256').update(JSON.stringify(candidate.design)).digest('hex');
      return {status:'ready',outputId,viewerUrl:'/source-previews/'+outputId,roomFingerprints:{alcove:outputId}};
    }})});
  const coordinator = new Coordinator(ctx,env);
  const layout = (subject, action, input) => coordinator.productionLayout(subject, action, input);
  const edit = (changes = {}) => ({revisionId,branch:'main',alternative:'',operationId:uuid(),imports:[],
    edits:[{type:'move_furniture',id:'seat',pose:{xMm:1500}}],...changes});
  return {store,revisionId,layout,edit,coordinator};
}

test('only current project editors reach a native layout, whatever the app already checked', async t => {
  const {layout,edit,history,roles,revisionId,coordinator,settle} = await nativeHome(t,
    {owner:'owner',colleague:'admin',veteran:'editor',guest:'reviewer',builder:'contributor'});
  const before = await history();
  for (const subject of ['guest','stranger','turnkey:reviewer:one','']) {
    for (const [action,input] of [['catalog',{revisionId}],['save',edit()],['save',{}],['unknown',{}]])
      assert.deepEqual(await layout(subject,action,input),editorsOnly,subject+' '+action);
  }
  assert.deepEqual(await history(),before);
  for (const subject of ['owner','colleague','veteran','builder'])
    assert.equal((await layout(subject,'catalog',{revisionId})).status,200);
  const saved = await layout('colleague','save',edit());
  assert.equal(saved.status,200);
  assert.deepEqual(Object.keys(saved.value).sort(),['branch','revisionId']);
  const read = await coordinator.productionBrowserRead('/api/projects/woodland/revisions/'+saved.value.revisionId);
  const revision = await read.json();
  assert.deepEqual(revision.actor,{id:'colleague'});
  assert.deepEqual(revision.parentRevisionIds,[revisionId]);
  // Access is resolved again for every request, including an exact retry.
  const next = edit({revisionId:saved.value.revisionId});
  roles.colleague = 'reviewer';
  assert.deepEqual(await layout('colleague','save',next),editorsOnly);
  roles.colleague = undefined;
  assert.deepEqual(await layout('colleague','save',next),editorsOnly);
  await settle();
});

test('a session-bound layout grant must still identify the same project and editor', async t => {
  const {env,coordinator,edit,history} = await nativeHome(t);
  const digest = '9'.repeat(64);
  const before = await history();
  const member = {subject:'owner',role:'owner'};
  for (const project of [null, {id:'woodland'}, {id:'woodland',member:null},
    {id:'woodland',member:{...member,subject:'other'}}, {id:'other',member}]) {
    env.HOME_DIRECTORY.get = () => ({
      projectById(id,options) {
        assert.equal(id,'woodland');
        assert.deepEqual(options,{sessionDigest:digest});
        return project;
      },
      membership:() => assert.fail('A rejected session must not fall back to the subject.'),
    });
    assert.deepEqual(await coordinator.productionLayout('owner','save',edit(),digest),editorsOnly);
  }
  assert.deepEqual(await history(),before);
});

test('native layout replies keep their status and message for browsers with an open draft', async t => {
  const {layout,edit,revisionId,settle} = await nativeHome(t);
  const events = [];
  t.mock.method(console,'info',entry=>{if(entry.event==='project_edit') events.push(entry);});
  const input = edit();
  const saved = await layout('owner','save',input);
  assert.equal(saved.status,200);
  assert.deepEqual(await layout('owner','save',input),saved);
  assert.deepEqual(await layout('owner','save',edit()),{status:409,value:{
    error:'The branch has advanced. Your draft is preserved. Save it as a new alternative or reopen the branch.'}});
  assert.equal((await layout('owner','save',edit({alternative:'Reading corner'}))).value.branch,'Reading corner');
  assert.deepEqual(await layout('owner','save',edit({alternative:'Reading corner'})),
    {status:409,value:{error:'Choose a new alternative name.'}});
  assert.deepEqual(await layout('owner','save',{...edit(),actor:{id:'someone-else'}}),
    {status:400,value:{error:'Save furniture changes using items from this project.'}});
  assert.deepEqual(await layout('owner','save',null),{status:400,value:{error:'Invalid layout request.'}});
  assert.deepEqual(await layout('owner','catalog',{}),{status:400,value:{error:'Choose a revision.'}});
  assert.equal((await layout('owner','catalog',{revisionId:'missing'})).status,404);
  assert.deepEqual(await layout('owner','review',input),{status:404,value:{error:'Unknown layout action.'}});
  const catalog = await layout('owner','catalog',{revisionId});
  assert.deepEqual(Object.keys(catalog.value).sort(),['catalog','design']);
  await settle();
  assert.deepEqual(events.map(({operation,outcome,editCount})=>[operation,outcome,editCount]),[
    ['layout_save','success',1],['layout_save','success',1],['layout_save','conflict',1],
    ['layout_save','success',1],['layout_save','conflict',1],['layout_save','rejected',1],
    ['layout_save','rejected',null],
  ]);
  assert.doesNotMatch(JSON.stringify(events),/Reading corner|someone-else|woodland|sofa/);
});

test('a source-backed layout saves exactly what its editor reviewed, on main or a new alternative', async t => {
  const {store,layout,edit,revisionId} = await sourceHome(t);
  const catalog = await layout('ada','catalog',{revisionId});
  assert.equal(catalog.status,200);
  assert.equal(catalog.value.catalog.assets[0].notes,undefined);
  const review = async input => {
    const result = await layout('ada','review',input);
    assert.equal(result.status,200,JSON.stringify(result.value));
    assert.match(result.value.previewUrl,/^\/source-previews\//);
    assert.ok(result.value.summary);
    return result.value.commit;
  };
  const alternative = await review(edit({alternative:'Window seat',edits:[{type:'move_furniture',id:'seat',pose:{xMm:1800}}]}));
  const direct = await review(edit());
  assert.deepEqual(store.listBranches(),[{name:'main',headRevisionId:revisionId}]);

  assert.equal((await layout('grace','save',direct)).status,404);
  assert.deepEqual(await layout('ada','save',{...direct,reportId:'other'}),
    {status:409,value:{error:'Review the current version of this layout.'}});
  assert.deepEqual(await layout('ada','save',{}),{status:400,value:{error:'Review the layout first.'}});
  const forked = await layout('ada','save',alternative);
  assert.equal(forked.status,200,JSON.stringify(forked.value));
  assert.equal(forked.value.branch,'Window seat');
  assert.equal(store.branchSnapshot({branch:'main'}).revisionId,revisionId);
  const saved = await layout('ada','save',direct);
  assert.equal(saved.status,200,JSON.stringify(saved.value));
  assert.equal(saved.value.branch,'main');
  assert.deepEqual(await layout('ada','save',direct),saved);
  for (const [receipt,xMm] of [[forked,1800],[saved,1500]]) {
    const revision = store.getRevision(receipt.value.revisionId);
    assert.deepEqual(revision.actor,{id:'ada'});
    assert.equal(revision.state.design.instances[0].xMm,xMm);
  }
  assert.equal((await layout('ada','review',edit())).status,409);
});

test('a source layout checks current ownership again when saving an already reviewed change', async t => {
  const roles = {primary:'owner',ada:'owner'};
  const {store,layout,edit,revisionId} = await sourceHome(t,roles,'primary');
  const review = await layout('ada','review',edit());
  assert.equal(review.status,200);
  for (const role of ['editor','contributor']) {
    roles.ada = role;
    assert.equal((await layout('ada','save',review.value.commit)).status,403);
  }
  assert.equal(store.branchSnapshot({branch:'main'}).revisionId,revisionId);
  roles.ada = 'owner';
  const saved = await layout('ada','save',review.value.commit);
  assert.equal(saved.status,200,JSON.stringify(saved.value));
  assert.deepEqual(store.getRevision(saved.value.revisionId).actor,{id:'ada'});
});

test('a source coordinator without a directory trusts the app but refuses invalid and reviewer identities', async t => {
  const fixed = await sourceHome(t);
  for (const subject of ['',undefined,'turnkey:reviewer:one'])
    assert.deepEqual(await fixed.layout(subject,'review',fixed.edit()),signIn);
  assert.equal((await fixed.layout('ada','review',fixed.edit())).status,200);
  assert.deepEqual(await fixed.coordinator.productionLayout('ada','review',fixed.edit(),'9'.repeat(64)),editorsOnly);
  const shared = await sourceHome(t,{ada:'admin',guest:'reviewer'});
  for (const action of ['catalog','review','save'])
    assert.deepEqual(await shared.layout('guest',action,shared.edit()),editorsOnly);
  assert.equal((await shared.layout('ada','review',shared.edit())).status,200);
  assert.deepEqual(shared.store.listBranches(),[{name:'main',headRevisionId:shared.revisionId}]);
});

test('the project service authorizes each layout action before its editor runs and never lists it as a tool', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const log = t.mock.method(console,'info',()=>{});
  const checks = [], edits = [];
  let actor = null;
  const service = createProjectService({
    store:createProjectStore({...nodeDesignStorage(db),projectId:'willow'}),
    authorize(_request,{projectId,action,tool}) { checks.push([projectId,action,tool]); return actor && {actor}; },
    layoutEditor(action,input,context) { edits.push([action,input,context.actor]); return {saved:true}; },
  });
  const request = path => new Request('https://willow.example/api/projects/willow/'+path,{method:'POST',
    headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
    body:JSON.stringify(path==='mcp' ? {jsonrpc:'2.0',id:1,method:'tools/call',
      params:{name:'edit_layout',arguments:{projectId:'willow'}}} : {})});
  for (const action of ['catalog','review','save'])
    await assert.rejects(service.editLayout(request(''),action,{}),{status:401});
  assert.deepEqual(checks,Array(3).fill(['willow','write','edit_layout']));
  assert.deepEqual(edits,[]);

  actor = {id:'ada'};
  const input = {actor:{id:'grace'}};
  assert.deepEqual(await service.editLayout(request(''),'save',input),{saved:true});
  assert.deepEqual(edits,[['save',input,actor]]);
  assert.equal(log.mock.callCount(),0,'Local services leave stdout available to the transport.');
  const visible = service.listTools().filter(tool => tool.name.includes('layout'));
  assert.deepEqual(visible.map(tool => tool.name),['evaluate_layouts']);
  assert.equal(visible[0].annotations.readOnlyHint,true);
  assert.equal((await handleProjectRequest(request('tools/edit_layout'),service)).status,404);
  const {result} = await (await handleProjectMcpRequest(request('mcp'),service)).json();
  assert.equal(result.structuredContent.error.code,'unsupported_tool');
  assert.equal(edits.length,1);
});
