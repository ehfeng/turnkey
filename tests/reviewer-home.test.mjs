import assert from 'node:assert/strict';
import test from 'node:test';
import {ensureReviewerHome} from '../server/reviewer-home.mjs';
import {isReviewerHomeId} from '../shared/reviewer.mjs';
import {homeApp,origin} from './fixtures/home-app.mjs';

const unavailable = {message:'Reviewer home unavailable.'};

function fixture(t) {
  const app = homeApp(t);
  const {env,directoryStorage:{sql}} = app;
  const native = env.PROJECTS;
  const ids = new Set(), calls = [];
  const faults = {};
  env.PROJECTS = {...native,get(key) {
    ids.add(key.name);
    const coordinator = native.get(key);
    return {
      provisionProject(project) {
        const receipt = coordinator.provisionProject(project);
        if (faults.after === 'provision') throw Error('Private registration details');
        return receipt;
      },
      async productionMcp(request,grant) {
        const {params} = await request.clone().json();
        const step = params.arguments.operationId || params.name;
        calls.push({step,url:request.url,grant,projectId:params.arguments.projectId});
        const response = await coordinator.productionMcp(request,grant);
        if (step === faults.after) throw Error('An acknowledgement was lost.');
        if (faults.replace) {
          const body = await response.json();
          faults.replace(step,body.result.structuredContent);
          return Response.json(body);
        }
        return response;
      },
    };
  }};
  const seed = () => ensureReviewerHome({sql,env});
  const allocation = () => sql.exec('SELECT id,head FROM reviewer_home');
  return {...app,sql,ids,calls,faults,seed,allocation,native};
}

test('concurrent starts seed one private Maple House and preserve existing homes and memberships',async t=>{
  const {seed,directory,sql,storage,settle,ids,calls,allocation,native} = fixture(t);
  const original = directory.registerHome({id:'original',name:'Unrelated',slug:'review-maple-house',
    members:[{subject:'owner',role:'owner'}]});
  const homes = await Promise.all([seed(),seed(),seed()]);
  await settle();
  const [{id,head}] = allocation();
  assert.ok(isReviewerHomeId(id));
  assert.deepEqual([...ids],[id]);
  for (const home of homes) assert.deepEqual(home,{id,name:'Maple House',slug:'review-maple-house',publicBranches:[]});
  assert.equal(allocation().length,1);
  assert.deepEqual(directory.projectBySlug('review-maple-house'),original);
  assert.deepEqual(directory.homes('owner'),[{id:original.id,name:original.name,slug:original.slug}]);
  assert.equal(directory.projectById(id),null);
  assert.throws(()=>directory.registerHome({id,name:'Other',slug:'other'}),{code:'registration_conflict'});
  for (const table of ['home_claims','home_invitations','account_sessions','account_profiles'])
    assert.equal(sql.exec('SELECT * FROM '+table).length,0,table);
  assert.equal(sql.exec('SELECT * FROM home_members').length,1);
  for (const call of calls) {
    assert.equal(call.projectId,id);
    assert.equal(call.url,origin+'/api/projects/'+id+'/mcp');
    assert.equal(call.grant.canWrite,['upload_project_image','survey-setup','add-nook','add-window'].includes(call.step));
  }
  assert.ok(calls.some(row=>row.step==='measure_geometry'));
  const coordinator = native.get(native.idFromName(id));
  assert.equal(coordinator.browserSelection({branch:'main'},true),null);
  const revisions = storage(id).sql.exec('SELECT document FROM project_revisions ORDER BY ordinal')
    .map(row=>JSON.parse(row.document));
  assert.deepEqual(revisions.map(row=>row.message),['','Add a reading nook','Add a study window']);
  assert.equal(revisions.at(-1).id,head);
  const count = calls.length;
  assert.deepEqual(await seed(),homes[0]);
  assert.equal(calls.length,count,'fully seeded projects never repeat writes');
});

for (const after of ['provision','upload_project_image','survey-setup','add-nook','add-window','measure_geometry']) {
  test('reviewer setup resumes after a lost '+after+' response without duplicating history',async t=>{
    const {seed,settle,storage,restart,allocation,ids,faults} = fixture(t);
    faults.after = after;
    await assert.rejects(seed(),unavailable);
    await settle();
    const [{id,head}] = allocation();
    assert.equal(head,null);
    restart(id);
    delete faults.after;
    assert.equal((await seed()).id,id);
    await settle();
    assert.deepEqual([...ids],[id]);
    assert.ok(allocation()[0].head);
    const project = storage(id).sql;
    assert.equal(project.exec('SELECT id FROM project_revisions').length,3);
    assert.equal(project.exec("SELECT id FROM project_uploads WHERE status='ready'").length,1);
  });
}

test('wrong history and mismatched area fail closed, including after a cold restart',async t=>{
  const {seed,settle,allocation,faults,calls,restart} = fixture(t);
  faults.replace = (step,output)=>{
    if (step==='measure_geometry') output.items[0].surfaces[0].area = 9;
  };
  await assert.rejects(seed(),unavailable);
  await settle();
  const [{id,head}] = allocation();
  assert.equal(head,null);
  restart(id);
  calls.length = 0;
  faults.replace = (step,output)=>{
    if (step==='list_project_history') output.revisions[0].actor.id = 'another-editor';
  };
  await assert.rejects(seed(),unavailable);
  assert.ok(calls.every(call=>!call.grant.canWrite));
  assert.equal(allocation()[0].head,null);
  delete faults.replace;
  assert.equal((await seed()).id,id);
  await settle();
});

test('a persisted pointer cannot redirect seeding to a normal, original or retired project',async t=>{
  const {seed,directory,env,sql,ids,allocation,faults} = fixture(t);
  faults.after = 'provision';
  await assert.rejects(seed(),unavailable);
  const [{id}] = allocation();
  ids.clear();
  for (const invalid of ['original','turnkey-reviewer-',id+'-copy',id.toUpperCase(),null,{}])
    assert.equal(isReviewerHomeId(invalid),false);
  sql.exec("UPDATE reviewer_home SET id='original'");
  await assert.rejects(seed(),unavailable);
  sql.exec('UPDATE reviewer_home SET id=?',id);
  env.SOURCE_PROJECT_ID = id;
  await assert.rejects(seed(),unavailable);
  delete env.SOURCE_PROJECT_ID;
  sql.exec('INSERT INTO deleted_homes VALUES (?)',id);
  await assert.rejects(seed(),unavailable);
  sql.exec('DELETE FROM deleted_homes WHERE id=?',id);
  // An operator-supplied ID from before this format was reserved stays usable.
  sql.exec("INSERT INTO homes VALUES (?,'Existing','existing','[]',1)",id);
  const original = directory.registerHome({id,name:'Existing',slug:'existing'});
  await assert.rejects(seed(),unavailable);
  assert.equal(ids.size,0);
  assert.deepEqual(directory.projectById(id),original);
});
