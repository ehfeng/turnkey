import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {nodeDesignStorage} from '../server/design-plugin.mjs';
import {createDesignEventLog} from '../server/design-request-events.mjs';
import {createDesignRequests} from '../server/design-requests.mjs';
import {createProjectStore} from '../server/project-store.mjs';
import {createSourceWorkingCopies, guardSourcePublication} from '../server/source-working-copies.mjs';
import {setupArguments} from './fixtures/native-home.mjs';

const projectId = 'courtyard';
const owner = {subject:'owner', owner:true};
const author = {subject:'author'};
const other = {subject:'other'};
const submitted = 'design_request.submitted';
const reviewed = 'design_request.reviewed';
const merged = 'design_request.merged';
const start = Date.UTC(2026, 1, 10);

async function fixture(t, withSource = false) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const storage = nodeDesignStorage(db);
  let time = start, sourceAuthoring;
  const now = () => time;
  const store = createProjectStore({...storage, projectId,
    validateState:(...args) => guardSourcePublication(sourceAuthoring, ...args)});
  const {state} = setupArguments('plan', {roomId:'arcade', levelId:'terrace'});
  const ctx = {actor:{id:owner.subject}, owner:true};
  store.initializeProject({branch:'main', operationId:'initial', actor:ctx.actor, state:{...state, boards:{}, viewer:{}}});
  const head = () => store.listBranches()[0].headRevisionId;
  if (withSource) {
    sourceAuthoring = createSourceWorkingCopies({...storage, store,
      repository:{id:'synthetic', initialCommit:'a'.repeat(40), entrypoints:['arcade.mjs']},
      async build({state}) {
        const outputId = String(state.model.walls[0].heightMm);
        return {status:'ready', outputId, viewerUrl:'/private/'+outputId, roomFingerprints:{arcade:outputId}, sharedFingerprint:'shared'};
      }});
    const draft = await sourceAuthoring.open({branch:'main', fromRevisionId:head(), operationId:'open'}, ctx);
    const report = await sourceAuthoring.review({workingCopyId:draft.workingCopyId, draftVersion:draft.draftVersion}, ctx);
    await sourceAuthoring.commit({workingCopyId:draft.workingCopyId, expectedDraftVersion:draft.draftVersion,
      expectedHeadRevisionId:head(), operationId:'attach', reportId:report.reportId, intent:'Publish arcade',
      summaries:[...report.roomIds, ...(report.shared ? [null] : [])].map(roomId => ({roomId, text:'Initial survey'}))}, ctx);
  }
  const service = () => createDesignRequests({...storage, store, sourceAuthoring, now});
  const {eventLog:log, execute} = service();
  const call = (name, args, {subject, owner} = author) => execute(name, args, {actor:{id:subject}, owner});
  const {publicationId} = await call('publish_design', {expectedHeadRevisionId:head(), operationId:'publish'}, owner);
  async function draft(who = author) {
    const {forkId} = await call('fork_design', {publicationId, operationId:'fork-'+who.subject}, who);
    const {version} = await call('edit_design_fork', {forkId, expectedVersion:1, operationId:'edit-'+who.subject,
      edits:[{type:'resize_wall', id:'arcade-wall-0', heightMm:2800}]}, who);
    return {forkId, expectedVersion:version, title:'Private title', description:'Private description',
      changeIds:['walls:arcade-wall-0'], operationId:'submit-'+who.subject};
  }
  return {log, service, storage, db, store, head, call, draft, advance(ms) {time += ms;}};
}

test('only successful request operations append private, immutable event summaries', async t => {
  const {log, service, store, call, draft} = await fixture(t);
  const before = store.events();
  const input = await draft();
  assert.equal(log.latest(), 0);
  await assert.rejects(call('submit_design_request', {...input, changeIds:[]}), {status:400});
  const request = await call('submit_design_request', input);
  const {requestId} = request;
  const first = {requestId, expectedRequestVersion:1};
  const review = {...first, action:'request_changes', message:'Private feedback', operationId:'revise'};
  await assert.rejects(call('review_design_request', review), {status:403});
  await call('review_design_request', review, owner);
  await call('review_design_request', {...first, action:'comment', message:'Private reply', operationId:'reply'});
  await call('submit_design_request', {...input, ...first, operationId:'resubmit'});
  await assert.rejects(call('review_design_request', {...review, operationId:'stale'}, owner), {code:'stale_design_version'});
  await call('review_design_request', {requestId, expectedRequestVersion:2, action:'decline', summary:'Private decision', operationId:'close'}, owner);
  await call('review_design_request', review, owner);
  assert.deepEqual(await call('submit_design_request', input), request);
  assert.deepEqual(store.events(), before);
  assert.equal(log.latest(), 5);
  const events = [submitted, reviewed].flatMap(name => log.read({...author, name})).sort((a,b) => a.ordinal-b.ordinal);
  assert.equal(new Set(events.map(event => event.eventId)).size, 5);
  const expected = [
    [submitted, 'submit', 1, 'open'], [reviewed, 'request_changes', 1, 'changes_requested'],
    [reviewed, 'comment', 1, 'changes_requested'], [submitted, 'resubmit', 2, 'open'], [reviewed, 'close', 2, 'closed'],
  ];
  assert.deepEqual(events, expected.map(([name, action, version, status], index) => ({
    ordinal:index+1, eventId:events[index].eventId, name, timestamp:new Date(start).toISOString(),
    data:{projectId, requestId, version, status, action},
  })));
  assert.deepEqual(service().eventLog.read({...owner, name:reviewed, after:2, limit:1}), [events[2]]);
});

test('access, pagination and bounded replay use only matching requests visible to the current user', async t => {
  const {log, storage, service, advance, call, draft} = await fixture(t);
  const empty = log.cursor(0);
  const {requestId} = await call('submit_design_request', await draft());
  advance(1000);
  const second = await call('submit_design_request', await draft(other), other);
  advance(1000);
  const feed = {...owner, name:submitted, after:0};
  const [first, last] = log.read(feed);
  assert.equal(first.data.requestId, requestId);
  assert.equal(last.data.requestId, second.requestId);
  assert.equal(log.latest(feed), last.ordinal);
  assert.equal(log.latest({...author, name:submitted}), first.ordinal);
  assert.equal(log.latest({...owner, name:reviewed}), 0);
  assert.equal(log.latest({...feed, requestId}), first.ordinal);
  assert.deepEqual(log.read({...feed, requestId}), [first]);
  assert.deepEqual(log.read({...other, name:submitted, limit:1}), [last]);
  assert.deepEqual(log.read({...feed, owner:false}), []);
  assert.throws(() => log.read({...feed, subject:null}), {status:401});
  assert.throws(() => log.checkAccess({...other, requestId}), {code:'design_request_not_found'});
  assert.throws(() => log.read({...feed, owner:false, requestId}), {code:'design_request_not_found'});
  assert.throws(() => log.checkAccess({...owner, requestId:'absent'}), {code:'design_request_not_found'});
  assert.deepEqual(log.resolve({...feed, maxAgeMs:1000}), {after:first.ordinal, truncated:true});
  assert.deepEqual(log.resolve({...other, name:submitted, maxAgeMs:1000}), {after:0, truncated:false});
  assert.deepEqual(log.resolve({...feed, after:first.ordinal, maxAgeMs:1000}), {after:first.ordinal, truncated:false});
  assert.deepEqual(log.resolve({...feed, requestId, maxAgeMs:0}), {after:first.ordinal, truncated:true});
  assert.deepEqual(log.read({...feed, maxAgeMs:1000}), [last]);
  const token = log.cursor(log.latest());
  assert.notEqual(token, last.eventId);
  assert.equal(log.ordinal(last.eventId), undefined);
  assert.equal(log.ordinal('2'), undefined);
  const reopened = service().eventLog;
  assert.equal(reopened.ordinal(empty), 0);
  assert.equal(reopened.ordinal(token), last.ordinal);
  const unrelated = createDesignEventLog({...storage, projectId:'garden'});
  assert.equal(unrelated.latest(), 0);
  assert.equal(unrelated.ordinal(token), undefined);
  assert.deepEqual(unrelated.read(feed), []);
});

for (const source of [false, true]) test(`merge and its event commit together (source: ${source})`, async t => {
  const {log, db, head, call, draft, store} = await fixture(t, source);
  const {requestId} = await call('submit_design_request', await draft());
  const target = {requestId, expectedRequestVersion:1};
  const {reviewId, headRevisionId} = await call('prepare_design_merge', target, owner);
  const accept = () => call('merge_design_request', {...target, reviewId, expectedHeadRevisionId:headRevisionId, summary:'Raise the arcade wall.', rationale:'', operationId:'merge'}, owner);
  db.exec(`CREATE TRIGGER reject_event AFTER INSERT ON design_request_events BEGIN SELECT RAISE(ABORT, 'Event failed'); END`);
  await assert.rejects(accept(), /Event failed/);
  assert.equal(head(), headRevisionId);
  assert.deepEqual(store.listDecisions(), []);
  assert.equal((await call('get_design_request', {requestId})).status, 'open');
  assert.equal(log.latest(), 1);
  db.exec('DROP TRIGGER reject_event');
  const result = await accept();
  assert.deepEqual(await accept(), result);
  assert.equal(head(), result.mergedRevisionId);
  const decisions = store.listDecisions();
  assert.equal(decisions.length, 1);
  const [accepted] = decisions;
  assert.equal(accepted.outcome, 'accepted');
  assert.equal(accepted.mergedRevisionId, head());
  assert.equal(accepted.reviewId, reviewId);
  assert.equal(accepted.targetHeadRevisionId, headRevisionId);
  assert.equal(accepted.rationale, undefined);
  assert.equal(log.latest(), 2);
  const events = log.read({...author, name:merged});
  assert.deepEqual(events.map(event => event.data), [{projectId, requestId, version:1, status:'merged', action:'merge'}]);
  assert.deepEqual(log.read({...other, name:merged}), []);
  assert.ok(!JSON.stringify(store.events()).includes(requestId));
});
