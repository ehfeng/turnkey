import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {nodeDesignStorage} from '../server/design-plugin.mjs';
import {createProjectDirectory} from '../server/project-directory.mjs';

const owner = 'owner-1';
const group = {jurisdiction:'maple-county',permitType:'residential',pathway:'standard'};
const insufficient = {activity:'first_response',status:'insufficient_data',elapsedDays:0};
const outcome = (days,observed=true) => ({...group,days,observed});
const contribution = (outcome,version=1) => ({contributionId:crypto.randomUUID(),consentVersion:1,version,outcome});
const setting = (enabled=true,expectedVersion=0,operationId='enable') => ({subject:owner,enabled,expectedVersion,operationId});

function fixture(t, options={}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let date = '2026-05-06';
  const storage = nodeDesignStorage(db);
  const open = () => createProjectDirectory({...storage,provision:async()=>{},now:()=>Date.parse(date),...options});
  const directory = open();
  const {workHistory} = directory;
  const register = id => directory.registerHome({id,slug:id,name:'Test '+id,members:[{subject:owner,role:'owner'}]});
  const publish = (id,input) => workHistory(id,'publish',input);
  const share = (id, value) => {
    register(id);
    assert.deepEqual(workHistory(id,'configure',setting()), {enabled:true,version:1});
    const input = contribution(value);
    assert.deepEqual(publish(id,input), {accepted:true});
    return input;
  };
  register('reader');
  const estimate = (fields={}) => workHistory('reader','estimate',{subject:owner,...group,...fields});
  const rows = query => storage.sql.exec(query).map(row=>({...row}));
  return {directory,workHistory,publish,open,db,share,estimate,rows,setDate:d=>{date=d;}};
}

test('only current home members can read, only owners can opt in and consent changes are versioned and idempotent', t => {
  const {directory,workHistory,open,estimate} = fixture(t);
  const call = (action,input) => workHistory('reader',action,input);
  directory.addMember('helper','reader','admin');
  assert.deepEqual(call('status',{subject:owner}), {enabled:false,version:0,canManage:true});
  assert.deepEqual(call('status',{subject:'helper'}), {enabled:false,version:0,canManage:false});
  assert.equal(call('configure',{...setting(),subject:'helper'}).error.status,403);
  assert.deepEqual(estimate({subject:'helper'}),insufficient);
  directory.revoke('helper','reader');
  assert.equal(call('status',{subject:'helper'}).error.status,404);
  assert.equal(estimate({subject:'helper'}).error.status,404);
  for (const changes of [{enabled:1},{operationId:''},{expectedVersion:null}])
    assert.equal(call('configure',{...setting(),...changes}).error.status,400);
  for (const changes of [{jurisdiction:'1 Test Street'},{pathway:''},{elapsedDays:-1},{elapsedDays:null}])
    assert.equal(estimate(changes).error.status,400);
  const configure = input => call('configure',input);
  assert.deepEqual(configure(setting(false,0,'off')), {enabled:false,version:0});
  assert.deepEqual(configure(setting()), {enabled:true,version:1});
  assert.deepEqual(configure(setting(true,1,'again')), {enabled:true,version:1});
  assert.equal(configure(setting(false,1,'enable')).error.code,'operation_reused');
  assert.equal(configure(setting(false,0,'lost')).error.code,'stale_consent_version');
  const disable = setting(false,1,'disable');
  assert.deepEqual(configure(disable), {enabled:false,version:2});
  assert.deepEqual(open().workHistory('reader','configure',disable), {enabled:false,version:2});
  assert.deepEqual(configure(setting()), {enabled:true,version:1});
  assert.deepEqual(call('status',{subject:owner}), {enabled:false,version:2,canManage:true});
});

test('an opted-in source accepts only fixed projections and rejects stale, altered and retracted deliveries', t => {
  const {workHistory,publish,rows} = fixture(t);
  const input = contribution(outcome(4,false));
  const deliver = (changes={}) => publish('reader',{...input,...changes});
  assert.deepEqual(deliver(), {accepted:false});
  workHistory('reader','configure',setting());
  for (const changes of [{contributionId:'permit-22'}, {version:0}, {consentVersion:0}, {home:'reader'},
    {outcome:{...outcome(2),notes:'private'}}, {outcome:outcome(0,1)}, {outcome:outcome(36501)},
    {outcome:{...outcome(3),permitType:'permit 22'}}, {outcome:undefined}])
    assert.deepEqual(deliver(changes), {accepted:false});
  assert.deepEqual(rows('SELECT * FROM work_history'), []);
  assert.deepEqual(deliver(), {accepted:true});
  assert.deepEqual(deliver(), {accepted:true});
  assert.deepEqual(deliver({outcome:outcome(8)}), {accepted:false});
  const [{source}] = rows('SELECT source FROM home_work_consent');
  assert.match(source,/^[a-f0-9-]{36}$/);
  assert.deepEqual(rows('SELECT * FROM work_history'), [{source,contribution:input.contributionId,sequence:1,
    version:1,jurisdiction:group.jurisdiction,permit_type:group.permitType,pathway:group.pathway,days:4,observed:0}]);
  assert.deepEqual(deliver({version:3,outcome:null}), {accepted:true});
  assert.deepEqual(deliver({version:2,outcome:outcome(12)}), {accepted:false});
  assert.deepEqual(deliver({version:3,outcome:null}), {accepted:true});
  assert.deepEqual(rows('SELECT * FROM permit_benchmarks'), []);
  assert.deepEqual(rows('SELECT * FROM permit_duration_bins'), []);
  assert.deepEqual(deliver({version:4,outcome:outcome(0)}), {accepted:true});
  workHistory('reader','configure',setting(false,1,'disable'));
  assert.deepEqual(rows('SELECT * FROM work_history'), []);
  assert.deepEqual(deliver({version:5}), {accepted:false});
  workHistory('reader','configure',setting(true,2,'reenable'));
  assert.notEqual(rows('SELECT source FROM home_work_consent')[0].source,source);
  assert.deepEqual(deliver({version:5}), {accepted:false});
  assert.deepEqual(deliver({consentVersion:3}), {accepted:true});
});

test('one latest eligible case per home feeds persisted group-specific estimates, including confirmed waits', t => {
  const {share,publish,open,estimate,workHistory,setDate,rows} = fixture(t);
  for (let n=1; n<=4; n++) share('fixture-'+n,outcome(n*10));
  const newer = contribution(outcome(15));
  assert.deepEqual(publish('fixture-1',newer), {accepted:true});
  assert.deepEqual(estimate(),insufficient);
  share('waiting',outcome(60,false));
  assert.deepEqual(estimate(),insufficient);
  const fifth = share('fixture-5',outcome(50));
  const expected = {activity:'first_response',status:'estimated',elapsedDays:0,asOf:'2026-05-06',
    method:'kaplan_meier',sampleCount:6,completed:5,pending:1,remainingDays:{p10:15,p50:30,p90:null}};
  assert.deepEqual(estimate(),expected);
  setDate('2026-05-09');
  assert.deepEqual(open().workHistory('reader','estimate',{subject:owner,...group}),expected);
  assert.deepEqual(estimate({elapsedDays:15}),{...insufficient,elapsedDays:15});
  assert.deepEqual(estimate({jurisdiction:'maple-city'}),insufficient);
  assert.deepEqual(estimate({permitType:'plumbing'}),insufficient);
  assert.deepEqual(estimate({pathway:'expedited'}),insufficient);

  publish('fixture-1',{...newer,version:2,outcome:null});
  assert.deepEqual(estimate(),{...expected,asOf:'2026-05-09',remainingDays:{p10:10,p50:30,p90:null}});
  publish('fixture-5',{...fifth,version:2,outcome:{...outcome(50),pathway:'expedited'}});
  assert.deepEqual(estimate(),insufficient);
  publish('fixture-5',{...fifth,version:3,outcome:outcome(10)});
  assert.deepEqual(rows('SELECT days,completed,pending FROM permit_duration_bins ORDER BY days'),
    [{days:10,completed:2,pending:0},{days:20,completed:1,pending:0},{days:30,completed:1,pending:0},
      {days:40,completed:1,pending:0},{days:60,completed:0,pending:1}]);
  assert.equal(estimate().remainingDays.p50,20);
  workHistory('fixture-5','configure',setting(false,1,'withdraw'));
  assert.deepEqual(estimate(),insufficient);
});

test('archive and loss of the consenting owner withdraw all groups, including older cases, atomically', t => {
  const {directory,workHistory,share,publish,rows} = fixture(t);
  const id = 'cabin';
  const first = share(id,outcome(3));
  publish(id,contribution(outcome(9)));
  publish(id,contribution({...outcome(6),pathway:'expedited'}));
  directory.archiveHome(owner,{projectId:id});
  assert.equal(workHistory(id,'status',{subject:owner}).error.status,404);
  assert.deepEqual(publish(id,first),{accepted:false});
  for (const table of ['work_history','permit_duration_bins','permit_benchmarks'])
    assert.deepEqual(rows('SELECT * FROM '+table),[]);
  directory.restoreHome(owner,{projectId:id});
  assert.deepEqual(workHistory(id,'status',{subject:owner}),{enabled:false,version:2,canManage:true});
  workHistory(id,'configure',setting(true,2,'after-restore'));
  assert.deepEqual(publish(id,first),{accepted:false});
  assert.deepEqual(publish(id,{...first,consentVersion:3}),{accepted:true});
  directory.addMember('co-owner',id,'owner');
  directory.revoke(owner,id);
  assert.deepEqual(workHistory(id,'status',{subject:'co-owner'}),{enabled:false,version:4,canManage:true});
  assert.deepEqual(rows('SELECT * FROM work_history'),[]);
});

test('deletion clears consent, receipts and contributions even before an interrupted remote purge resumes', async t => {
  const {directory,workHistory,publish,rows} = fixture(t,{purge:async()=>{throw Error('offline');}});
  const {id} = await directory.createHome(owner,{name:'Other',slug:'other',requestId:'claim'});
  workHistory(id,'configure',setting());
  const input = contribution(outcome(12));
  assert.deepEqual(publish(id,input),{accepted:true});
  const {requestId,confirmationToken} = directory.prepareHomeDeletion(owner,{projectId:id});
  directory.reviewHomeDeletion(owner,{projectId:id,requestId},'approve','DELETE /other');
  await assert.rejects(directory.deleteHome(owner,{projectId:id,confirmationToken}), {code:'purge_failed'});
  assert.deepEqual(publish(id,input),{accepted:false});
  for (const table of ['home_work_consent','home_work_operations','work_history','permit_duration_bins','permit_benchmarks'])
    assert.deepEqual(rows('SELECT * FROM '+table),[]);
});

test('deleting the granting account leaves a co-owner with sharing off and removes private receipts', t => {
  const {directory,share,rows,db,workHistory} = fixture(t);
  share('guest-house',outcome(17));
  for (const id of ['reader','guest-house']) directory.addMember('co-owner',id,'owner');
  const impact = nodeDesignStorage(db).transaction(()=>directory.forgetAccount(owner));
  assert.deepEqual(impact.blockers,[]);
  assert.deepEqual(workHistory('guest-house','status',{subject:'co-owner'}),
    {enabled:false,version:2,canManage:true});
  assert.deepEqual(rows('SELECT * FROM home_work_operations'),[]);
  assert.deepEqual(rows('SELECT * FROM work_history'),[]);
  assert.deepEqual(rows('SELECT * FROM permit_benchmarks'),[]);
});

test('a failed aggregate update rolls back the contribution and can be retried', t => {
  const {share,publish,rows,db} = fixture(t);
  const input = share('orchard',outcome(8,false));
  const update = {...input,version:2,outcome:outcome(13)};
  db.exec(`CREATE TRIGGER fail_bin BEFORE INSERT ON permit_duration_bins
    WHEN NEW.completed>0 BEGIN SELECT RAISE(ABORT,'interrupted'); END`);
  assert.throws(()=>publish('orchard',update),/interrupted/);
  assert.deepEqual(rows('SELECT version FROM work_history'),[{version:1}]);
  assert.deepEqual(rows('SELECT days,pending FROM permit_duration_bins'),[{days:8,pending:1}]);
  db.exec('DROP TRIGGER fail_bin');
  assert.deepEqual(publish('orchard',update),{accepted:true});
  assert.deepEqual(rows('SELECT days,completed FROM permit_duration_bins'),[{days:13,completed:1}]);
});
