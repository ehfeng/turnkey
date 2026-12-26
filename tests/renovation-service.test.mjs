import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {nodeDesignStorage} from '../server/design-plugin.mjs';
import {createProjectService,handleProjectRequest} from '../server/project-api.mjs';
import {createProjectStore} from '../server/project-store.mjs';
import {homeApp,origin} from './fixtures/home-app.mjs';
import {setupArguments} from './fixtures/native-home.mjs';

const projectId = 'wharf';
const path = '/api/projects/'+projectId+'/renovation';
const actor = {id:'manager'};
const tasks = [
  {id:'permit',kind:'permit',title:'Permit review',days:3,start:'2026-05-01'},
  {id:'oak',kind:'material',title:'Oak boards',days:6,start:'2026-05-01',due:'2026-05-04'},
  {id:'fit',kind:'work',title:'Install boards',owner:'Joiner',days:2,start:'2026-05-04',dependsOn:['permit','oak']},
];
const input = {expectedVersion:0,operationId:'create',tasks};

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const storage = nodeDesignStorage(db);
  let date = '2026-05-02';
  const open = id => createProjectStore({...storage,projectId:id,now:() => date+'T00:00:00Z'});
  const store = open(projectId);
  const {state} = setupArguments('pier-plan',{roomId:'tool-room',levelId:'pier'});
  store.initializeProject({actor,operationId:'model',state:{...state,boards:{},viewer:{}}});
  return {store,open,db,on:day=>{date=day;}};
}

test('site reports survive upgrades, concurrent edits and delayed retries without losing their explanation', t => {
  const {store,open,on,db} = fixture(t);
  const prior = store.saveRenovation({...input,actor});
  // A 0.51 database has the event and task snapshot but lacks save metadata.
  db.exec('DROP TABLE project_renovation_saves');
  const other = open(projectId), editor = {id:'site-lead'};
  on('2026-05-12');
  const report = {expectedVersion:1,update:{taskId:'oak',completedOn:'2026-05-11',note:'Delivered yesterday'}};
  const preview = other.previewSiteUpdate(report);
  assert.equal(preview.impact.baselineDay,'2026-05-02');
  assert.equal(preview.impact.beforeFinish,prior.schedule.finish);
  assert.equal(preview.impact.clockDays,6);
  assert.equal(store.getRenovation().version,1);
  const record = {...report,actor:editor,operationId:'site-report'};
  const receipt = other.recordSiteUpdate(record);
  assert.deepEqual(receipt.impact,preview.impact);
  assert.equal(receipt.actorId,editor.id);
  assert.equal(receipt.recordedAt,'2026-05-12T00:00:00Z');
  assert.deepEqual(store.getRenovation().latestUpdate,receipt);
  assert.equal(open('other').getRenovation().latestUpdate,undefined);
  assert.throws(()=>store.recordSiteUpdate({...record,actor}),{code:'operation_reused'});
  const stale = {...record,actor,operationId:'competing',update:{taskId:'permit',completedOn:'2026-05-02'}};
  assert.throws(()=>store.recordSiteUpdate(stale),{code:'stale_renovation_version'});
  assert.throws(()=>store.saveRenovation({...input,actor,operationId:'old-plan',expectedVersion:1}),{code:'stale_renovation_version'});
  assert.throws(()=>store.receipt(stale.operationId),{code:'not_found'});
  const change = {expectedVersion:2,operationId:'owner-edit',actor,edits:[{id:'fit',days:3}]};
  const edited = store.saveRenovation(change);
  assert.deepEqual(edited.latestUpdate,receipt);
  assert.deepEqual(edited,open(projectId).getRenovation());
  on('2026-05-16');
  const next = store.recordSiteUpdate({...stale,expectedVersion:3});
  assert.equal(next.version,4);
  assert.deepEqual(other.recordSiteUpdate(record),receipt);
  assert.deepEqual(other.saveRenovation(change),edited);
  assert.deepEqual(other.saveRenovation({...input,actor}),prior);
  assert.deepEqual(other.getRenovation().latestUpdate,next);
  assert.equal(store.events().events.filter(event => event.type === 'project.renovation_saved').length,4);
});

test('older task editors cannot silently discard labor evidence or permit dates', t => {
  const {store} = fixture(t);
  const [permit,material,work] = tasks;
  const labor = {crewId:'carpenters',trade:'carpentry',unit:'ft',quantity:24};
  const measured = {...work,labor,done:true,completedOn:'2026-05-02',activeDays:2};
  const appointment = {...permit,bookedOn:'2026-05-03',openings:['2026-05-03']};
  const first = store.saveRenovation({...input,actor,tasks:[appointment,material,measured]});
  const replace = tasks => store.saveRenovation({...input,actor,tasks,expectedVersion:1,operationId:'edit'});
  assert.throws(()=>replace([permit,material,measured]),{code:'invalid_renovation'});
  assert.throws(()=>replace([appointment,material,work]),{code:'invalid_renovation'});
  assert.deepEqual(store.getRenovation(),first);
  const reopened = store.saveRenovation({actor,expectedVersion:1,operationId:'reopen',edits:[
    {id:'fit',done:false},{id:'permit',bookedOn:null,openings:null},
  ]});
  assert.deepEqual(reopened.tasks,[permit,material,{...work,labor,done:false}]);
});

test('a home-wide schedule survives reopen, forecasts daily and replays its original receipt independently of design', t => {
  const {store,open,on} = fixture(t);
  const before = store.listBranches();
  const plan = store.saveRenovation({...input,actor});
  assert.deepEqual(plan.tasks,tasks);
  assert.equal(plan.schedule.finish,'2026-05-08');
  assert.equal(plan.schedule.tasks[1].lateDays,2);
  assert.deepEqual(open(projectId).getRenovation(),plan);
  assert.equal(open('other').getRenovation().version,0);
  on('2026-05-12');
  assert.equal(store.getRenovation().schedule.finish,'2026-05-14');
  const checked = store.saveRenovation({actor,operationId:'confirm',expectedVersion:1,
    edits:[{id:'permit',done:true,completedOn:'2026-05-02'},{id:'oak',done:true,due:null}]});
  assert.deepEqual(checked.tasks[1],{id:'oak',kind:'material',title:'Oak boards',days:6,start:'2026-05-01',
    done:true,completedOn:'2026-05-12'});
  assert.deepEqual(checked.schedule.tasks[2].blockedBy,[]);
  assert.equal(checked.schedule.tasks[2].scheduledStart,'2026-05-13');
  assert.deepEqual(store.saveRenovation({...input,actor}),plan);
  assert.throws(()=>store.saveRenovation({...input,actor:{id:'another'}}),{code:'operation_reused'});
  assert.throws(()=>store.saveRenovation({...input,actor,operationId:'stale'}),{code:'stale_renovation_version'});
  assert.deepEqual(store.getRenovation(),checked);
  assert.deepEqual(store.listBranches(),before);
  assert.equal(store.events().events.filter(e=>e.type==='project.renovation_saved').length,2);
});

test('incremental changes validate the complete graph once per transaction and leave no partial edits on failure', t => {
  const {store} = fixture(t);
  const initial = store.saveRenovation({expectedVersion:0,actor,operationId:'seed',edits:[...tasks].reverse()});
  const edit = edits => store.saveRenovation({actor,operationId:'retry',expectedVersion:1,edits});
  for (const changes of [
    [{id:'fit',done:true},{id:'permit',dependsOn:['fit']}],
    [{id:'oak',remove:true}],
    [{id:'fit',remove:true,days:1}],
    [{id:'fit',done:true},{id:'fit',days:1}],
    [{id:'fit'}],
    [{id:'unknown',remove:true}],
    [{id:'fit',done:true,completedOn:'2026-05-03'}],
  ]) {
    assert.throws(()=>edit(changes),{code:'invalid_renovation'});
    assert.deepEqual(store.getRenovation(),initial);
  }
  const updated = edit([{id:'oak',remove:true},{id:'fit',dependsOn:['permit']},{id:'permit',done:true}]);
  assert.equal(updated.tasks.length,2);
  assert.deepEqual(updated.schedule.tasks[0].blockedBy,[]);
  const reopened = store.saveRenovation({actor,operationId:'reopen',expectedVersion:2,edits:[{id:'permit',done:false}]});
  assert.equal(Object.hasOwn(reopened.tasks[1],'completedOn'),false);
  assert.deepEqual(reopened.schedule.tasks[0].blockedBy,['permit']);
});

test('project targets persist by version across site reports, edits, reopen and replay', t => {
  const {store,open,on} = fixture(t);
  const targetFinish = '2026-05-08';
  const seed = {...input,actor,targetFinish,tasks:tasks.map(task=>task.id==='oak'
    ? {...task,uncertainty:{earlyDays:1,lateDays:2}} : task)};
  const original = store.saveRenovation(seed);
  assert.deepEqual(open(projectId).getRenovation(),original);
  assert.equal(original.schedule.finishRange.onTime,0.8);
  const next = {actor,operationId:'set',expectedVersion:1};
  assert.throws(()=>store.saveRenovation({...next,tasks}),{code:'invalid_renovation'});
  for (const bad of ['',false,0,'2026-04-31']) {
    assert.throws(()=>store.saveRenovation({...next,targetFinish:bad}),{code:'invalid_renovation'});
  }
  const report = {...next,update:{taskId:'oak',expectedDelivery:'2026-05-07'}};
  const receipt = store.recordSiteUpdate(report);
  assert.equal(receipt.impact.targetFinish,targetFinish);
  assert.equal(receipt.impact.afterRange.onTime,0.2);
  assert.equal(open(projectId).getRenovation().targetFinish,targetFinish);
  const edited = store.saveRenovation({actor,operationId:'edit',expectedVersion:2,edits:[{id:'fit',days:3}]});
  assert.equal(edited.schedule.targetFinish,targetFinish);
  const change = {actor,operationId:'clear',expectedVersion:2,targetFinish:null};
  assert.throws(()=>store.saveRenovation(change),{code:'stale_renovation_version'});
  const cleared = store.saveRenovation({...change,expectedVersion:3});
  assert.equal(cleared.targetFinish,undefined);
  assert.equal(cleared.schedule.finishRange.onTime,undefined);
  assert.equal(cleared.latestUpdate.impact.targetFinish,targetFinish);
  on('2026-05-20');
  assert.deepEqual(store.saveRenovation(seed),original);
  assert.deepEqual(store.recordSiteUpdate(report),receipt);
  assert.equal(open(projectId).getRenovation().targetFinish,undefined);
});

test('local project route uses project authorization and rejects malformed or stale replacements', async t => {
  const {store} = fixture(t);
  const service = createProjectService({store,authorize:()=>({actor})});
  const send = (payload, headers={}) => handleProjectRequest(new Request(origin+path,payload && {
    method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(payload),
  }),service);
  const empty = await (await send()).json();
  assert.equal(empty.canEdit,true);
  assert.equal(empty.version,0);
  assert.equal((await send(input,{Origin:'https://other.example'})).status,403);
  assert.equal((await send({...input,actor})).status,400);
  assert.equal((await send({...input,tasks:[tasks[2]]})).status,400);
  assert.equal((await send(input,{'X-Turnkey-Editor':'wrong'})).status,409);
  const saved = await (await send(input)).json();
  assert.equal(saved.canEdit,true);
  assert.equal(saved.version,1);
  const stale = await send({...input,operationId:'later'});
  assert.equal(stale.status,409);
  assert.equal((await stale.json()).error.details.version,1);
  assert.deepEqual(await (await send()).json(),saved);
  const targetFinish = '2026-05-08';
  const withRange = uncertainty => tasks.map(task=>task.id==='fit' ? {...task,uncertainty} : task);
  const ranged = await (await send({expectedVersion:1,operationId:'range',targetFinish,
    tasks:withRange({earlyDays:0,lateDays:2})})).json();
  assert.equal(ranged.schedule.targetFinish,targetFinish);
  assert.equal(ranged.schedule.finishRange.onTime,0.8);
  const cleared = await (await send({expectedVersion:2,operationId:'clear',tasks:withRange(null)})).json();
  assert.equal(cleared.schedule.targetFinish,targetFinish);
  assert.deepEqual(cleared.tasks,tasks);
  assert.equal(cleared.schedule.finishRange,undefined);
  const untargeted = await (await send({expectedVersion:3,operationId:'untarget',targetFinish:null,tasks})).json();
  assert.equal(untargeted.schedule.targetFinish,undefined);
});

test('the private browser route checks live member roles, origin and project even for a public design', async t => {
  const {directory,env,request,login,restart} = homeApp(t);
  const project = {id:projectId,slug:'wharf',name:'Wharf',publicBranches:['main']};
  directory.registerHome({...project,members:[{subject:'pat',role:'owner'},{subject:'jules',role:'admin'},
    {subject:'robin',role:'reviewer'}]});
  const coordinator = env.PROJECTS.get(env.PROJECTS.idFromName(projectId));
  coordinator.provisionProject(project);
  const owner = await login('pat'), editor = await login('jules'), reviewer = await login('robin');
  const read = Cookie => request(path,{headers:{Cookie}});
  const write = (Cookie,Origin=origin) => request(path,{method:'POST',
    headers:{Cookie,Origin,'Content-Type':'application/json'},body:JSON.stringify(input)});
  assert.equal((await request(path)).status,403);
  assert.equal((await read(await login('other'))).status,403);
  assert.equal((await write(reviewer)).status,403);
  assert.equal((await write(editor,'https://elsewhere.example')).status,403);
  const direct = (subject,Origin=origin) => coordinator.productionRenovation(new Request(origin+path,{
    method:'POST',headers:{Origin,'Content-Type':'application/json'},body:JSON.stringify(input),
  }),subject);
  assert.equal((await direct('robin')).status,403);
  assert.equal((await direct('pat','https://elsewhere.example')).status,404);
  assert.equal((await coordinator.productionBrowserRead(path)).status,404);
  assert.equal((await coordinator.productionRenovation(new Request(origin+path.replace(projectId,'other')),'pat')).status,404);
  assert.equal((await coordinator.productionRenovation(new Request(origin+path.replace('renovation','branches')),'pat')).status,404);
  const saved = await write(editor);
  assert.equal(saved.status,200);
  const plan = await saved.json();
  assert.deepEqual(plan.tasks,tasks);
  assert.equal(plan.canEdit,true);
  restart(projectId);
  const reviewed = await read(reviewer);
  assert.match(reviewed.headers.get('Cache-Control'),/no-store/);
  assert.deepEqual(await reviewed.json(),{...plan,canEdit:false});
  assert.deepEqual(await (await read(owner)).json(),plan);
  directory.revoke('jules',projectId);
  assert.equal((await write(editor)).status,403);
  assert.equal((await coordinator.productionRenovation(new Request(origin+path),'jules')).status,404);
});
