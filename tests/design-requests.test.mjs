import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {createDesignRequests} from '../server/design-requests.mjs';
import {createProjectStore} from '../server/project-store.mjs';
import {createSourceWorkingCopies, guardSourcePublication} from '../server/source-working-copies.mjs';

const owner = {actor:{id:'owner-subject'}, owner:true};
const contributor = {actor:{id:'designer-subject'}, owner:false};
const other = {actor:{id:'another-subject'}, owner:false};
const anonymous = {actor:null, owner:false};
const changeWall = {type:'resize_wall', id:'west', heightMm:2800};
const addOpening = {type:'add_window', id:'awning', wallId:'west', offsetMm:200, widthMm:1000, heightMm:900, sillMm:800};

function fixture(t, {withSource = false, initialBranch = 'main'} = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let failClose = false;
  const sql = {exec(query, ...args) {
    if (failClose && query.startsWith('UPDATE design_requests') && args[0].includes('"status":"merged"')) {
      throw new Error('Simulated failure to record acceptance');
    }
    return db.prepare(query).all(...args);
  }};
  let depth = 0;
  function transaction(fn) {
    const savepoint = `tx${++depth}`;
    db.exec(`SAVEPOINT ${savepoint}`);
    try {
      const result = fn();
      db.exec(`RELEASE ${savepoint}`);
      return result;
    } catch (error) {
      db.exec(`ROLLBACK TO ${savepoint}`);
      db.exec(`RELEASE ${savepoint}`);
      throw error;
    } finally {depth--;}
  }
  let sourceAuthoring;
  const store = createProjectStore({projectId:'synthetic-gallery', sql, transaction,
    validateState: (state, parent, context) => guardSourcePublication(sourceAuthoring, state, parent, context)});
  const state = {
    model:{schemaVersion:1, levels:[{id:'mezzanine', name:'Mezzanine', elevationMm:3200}],
      rooms:[{id:'studio', name:'Studio', levelId:'mezzanine', polygonMm:[[0,0],[4000,0],[4000,3500],[0,3500]]}],
      walls:[{id:'west', roomIds:['studio'], startMm:[0,0], endMm:[0,3500], thicknessMm:180, heightMm:2700}], openings:[]},
    records:{measurements:[{id:'height', classification:'measured', normalizedMm:2700, rawValue:270, rawUnit:'cm', roomId:'studio'}]},
    boards:{note:'private board evidence'}, viewer:{privateLink:'/private-survey.pdf'},
    design:{schemaVersion:1, geometryRevision:'private-render-key', instances:[]},
  };
  const initial = store.initializeProject({branch:initialBranch, actor:owner.actor, operationId:'initialize', state}).revisionId;
  const builds = [];
  if (withSource) {
    sourceAuthoring = createSourceWorkingCopies({store, sql, transaction, repository:{id:'private-fixture-source',
      initialCommit:'a'.repeat(40), entrypoints:['private/studio.mjs']}, async build(input) {
      builds.push(input);
      const outputId = createHash('sha256').update(JSON.stringify(input.state)).digest('hex');
      return {status:'ready', outputId, viewerUrl:`/private-preview/${outputId}`, roomFingerprints:{studio:'fixture'}, sharedFingerprint:'fixture'};
    }});
  }
  let time = Date.UTC(2026, 0, 1);
  const service = () => createDesignRequests({sql, transaction, store, sourceAuthoring, now:() => time});
  const execute = service().execute;
  let sequence = 0;
  const call = (name, args, context = contributor) => execute(name, {operationId:`op-${++sequence}`, ...args}, context);
  const current = () => store.listBranches().find(branch => branch.name === 'main')?.headRevisionId;
  const publish = expectedHeadRevisionId => call('publish_design', {expectedHeadRevisionId}, owner);
  async function fork(edits) {
    const {publicationId} = await publish(current());
    const {forkId, version} = await call('fork_design', {publicationId});
    return call('edit_design_fork', {forkId, expectedVersion:version, edits});
  }
  const submit = (draft, changeIds = ['walls:west'], extra = {}) => call('submit_design_request', {
    forkId:draft.forkId, expectedVersion:draft.version, title:'Adjust the studio', description:'Measure daylight options.', changeIds, ...extra,
  });
  const prepare = request => call('prepare_design_merge', {requestId:request.requestId, expectedRequestVersion:request.version}, owner);
  const accept = (request, plan, context = owner, operationId = 'accept') => call('merge_design_request', {requestId:request.requestId,
    expectedRequestVersion:request.version, expectedHeadRevisionId:plan.headRevisionId, reviewId:plan.reviewId, summary:'Raise the west wall.', operationId}, context);
  return {db, fork, submit, prepare, accept, execute, call, publish, service, store, current, initial, sourceAuthoring, builds,
    failOnClose(value) {failClose = value;}, nextDay() {time += 86_400_000;}};
}

test('publication serves only the curated snapshot and forks stay private to their authors', async t => {
  const {execute, call, publish, current, service} = fixture(t);
  assert.deepEqual(await execute('get_public_design', {}, anonymous), {publicationId:null});
  await assert.rejects(call('publish_design', {expectedHeadRevisionId:current()}), {status:403});
  const published = await publish(current());
  const publicView = await execute('get_public_design', {}, anonymous);
  assert.equal(publicView.publicationId, published.publicationId);
  assert.equal(publicView.revisionId, undefined);
  assert.equal(publicView.headRevisionId, undefined);
  assert.doesNotMatch(JSON.stringify(publicView), /private|measurements/);

  const input = {publicationId:published.publicationId, operationId:'fork-retry'};
  const fork = await execute('fork_design', input, contributor);
  assert.deepEqual(await service().execute('fork_design', input, contributor), fork);
  await assert.rejects(execute('fork_design', input, other), {code:'operation_reused'});
  await assert.rejects(call('get_design_fork', {forkId:fork.forkId}, owner), {status:404});
  await assert.rejects(call('get_design_fork', {forkId:fork.forkId}, other), {status:404});
  await assert.rejects(call('list_design_forks', {}, anonymous), {status:401});
  const ownList = await call('list_design_forks', {});
  assert.equal(ownList.forks.length, 1);
  assert.equal(ownList.forks[0].state, undefined);

  await call('unpublish_design', {publicationId:published.publicationId}, owner);
  assert.deepEqual(await execute('get_public_design', {}, anonymous), {publicationId:null});
  await assert.rejects(call('fork_design', {publicationId:fork.publicationId}), {status:404});
  assert.deepEqual(await service().execute('get_design_fork', {forkId:fork.forkId}, contributor), fork);
});

test('a request pins the selected changes and keeps discussion and resubmission separate from its fork', async t => {
  const {fork, submit, call, prepare, accept, nextDay, service} = fixture(t);
  const draft = await fork([changeWall, addOpening]);
  const args = {forkId:draft.forkId, expectedVersion:draft.version, changeIds:['walls:west']};
  const preview = await call('preview_design_request', args);
  assert.deepEqual(preview.changes.map(change => change.id), ['walls:west']);
  assert.deepEqual(preview.state.model.openings, []);
  const noChanges = await call('preview_design_request', {...args, changeIds:[]});
  assert.deepEqual(noChanges.state, noChanges.base);
  await assert.rejects(submit(draft, []), {status:400});
  const request = await submit(draft);
  assert.deepEqual(request.state, preview.state);
  await assert.rejects(call('get_design_request', {requestId:request.requestId}, other), {status:404});
  assert.deepEqual(await call('list_design_requests', {}, other), {requests:[]});
  const ownerList = await call('list_design_requests', {}, owner);
  assert.equal(ownerList.requests[0].requestId, request.requestId);
  assert.equal(ownerList.requests[0].state, undefined);

  const version = {requestId:request.requestId, expectedRequestVersion:request.version};
  await assert.rejects(call('review_design_request', {...version, action:'request_changes', message:'Revise.'}), {status:403});
  const commented = await call('review_design_request', {...version, action:'comment', message:'I can adjust the wall.'});
  assert.deepEqual(commented.comments, [{author:'Contributor', message:'I can adjust the wall.', version:1, createdAt:Date.UTC(2026,0,1)}]);
  const mergedPlan = await prepare(request);
  const revisedFork = await call('edit_design_fork', {forkId:draft.forkId, expectedVersion:draft.version, edits:[{...changeWall, heightMm:2900}]});
  await assert.rejects(call('preview_design_request', args), {code:'stale_design_version'});
  assert.equal((await call('get_design_request', {requestId:request.requestId})).state.model.walls[0].heightMm, 2800);
  const review = await call('review_design_request', {...version, action:'request_changes', message:'Raise the wall another 100 mm.'}, owner);
  assert.equal(review.status, 'changes_requested');
  await assert.rejects(accept(request, mergedPlan), {code:'design_request_not_open'});
  nextDay();
  const resubmission = await submit(revisedFork, ['walls:west'], {...version, description:'Now raised higher.'});
  assert.equal(resubmission.version, request.version + 1);
  assert.equal(resubmission.status, 'open');
  const history = await service().execute('get_fork_proposal', {requestId:request.requestId}, contributor);
  assert.deepEqual(history.submissions.map(row => [row.version, row.description, row.createdAt, row.changes.map(c=>c.after.heightMm)]), [
    [1, 'Measure daylight options.', Date.UTC(2026,0,1), [2800]],
    [2, 'Now raised higher.', Date.UTC(2026,0,2), [2900]],
  ]);
  assert.deepEqual(history.comments.map(comment => comment.version), [1, 1]);
  assert.equal(resubmission.state.model.walls[0].heightMm, 2900);
  await assert.rejects(accept(request, mergedPlan), {code:'stale_design_version'});
  await assert.rejects(prepare(request), {code:'stale_design_version'});
});

test('owner acceptance rechecks the accepted revision and preserves unrelated current design data', async t => {
  const {fork, submit, prepare, accept, execute, current, store} = fixture(t);
  const request = await submit(await fork([changeWall, addOpening]));
  const stalePlan = await prepare(request);
  await assert.rejects(accept(request, stalePlan, contributor), {status:403});

  const newer = store.getRevision(current());
  newer.state.boards.note = 'newer private board evidence';
  const next = store.commit({actor:owner.actor, operationId:'another-owner-edit', branch:'main', expectedHeadRevisionId:newer.id, state:newer.state});
  await assert.rejects(accept(request, stalePlan), {code:'stale_design_head'});
  const plan = await prepare(request);
  assert.equal(plan.headRevisionId, next.revisionId);
  const merged = await accept(request, plan);
  assert.deepEqual(await accept(request, plan), merged);
  assert.equal(merged.status, 'merged');
  const {state} = store.getRevision(merged.mergedRevisionId);
  assert.equal(state.model.walls[0].heightMm, 2800);
  assert.deepEqual(state.model.openings, []);
  assert.equal(state.boards.note, 'newer private board evidence');
  assert.equal(state.viewer.privateLink, '/private-survey.pdf');
  assert.equal(state.records.measurements[0].id, 'height');
  assert.doesNotMatch(JSON.stringify(merged), /private/);
  assert.equal((await execute('get_public_design', {}, anonymous)).state.model.walls[0].heightMm, 2700);
});

test('overlapping upstream edits block the proposal rather than overwriting the accepted change', async t => {
  const {fork, submit, prepare, current, store} = fixture(t);
  const request = await submit(await fork([changeWall]));
  const {id, state} = store.getRevision(current());
  state.model.walls[0].heightMm = 2750;
  const commit = store.commit({actor:owner.actor, operationId:'same-wall', branch:'main', expectedHeadRevisionId:id, state});
  await assert.rejects(prepare(request), {code:'design_request_conflicts'});
  assert.equal(current(), commit.revisionId);
});

test('a former owner cannot replay a receipt for someone else’s request', async t => {
  const {db, fork, submit, execute, service} = fixture(t);
  const request = await submit(await fork([changeWall]));
  const input = {requestId:request.requestId, expectedRequestVersion:request.version};
  const comment = {...input, action:'comment', message:'Please keep the original opening.', operationId:'owner-comment'};
  const commented = await execute('review_design_request', comment, owner);
  const revokedOwner = {...owner, owner:false};
  await assert.rejects(execute('review_design_request', comment, revokedOwner), {status:404});
  // Even the pre-compaction, full-response receipt must recheck the reader.
  db.prepare('UPDATE design_request_receipts SET result=? WHERE id=?').run(JSON.stringify(commented), comment.operationId);
  const restored = service();
  assert.deepEqual(await restored.execute('review_fork_proposal', comment, owner), commented);
  await assert.rejects(restored.execute('review_fork_proposal', comment, revokedOwner), {status:404});
  await assert.rejects(restored.execute('review_fork_proposal', comment, contributor), {code:'operation_reused'});
  const close = {...input, action:'close', message:'', summary:'Keep the original height.', rationale:'', operationId:'owner-close'};
  const closed = await execute('review_design_request', close, owner);
  assert.equal(closed.status, 'closed');
  assert.deepEqual(closed.comments, commented.comments);
  await assert.rejects(execute('review_design_request', close, revokedOwner), {status:403});
});

test('contributor quotas are isolated by account and do not charge operation retries', async t => {
  const {call, current, execute, nextDay, publish} = fixture(t);
  const {publicationId} = await publish(current());
  const args = {publicationId, operationId:'first-fork'};
  const first = await execute('fork_design', args, contributor);
  for (let n = 1; n < 10; n++) await call('fork_design', {publicationId});
  await assert.rejects(call('fork_design', {publicationId}), {status:429});
  assert.deepEqual(await execute('fork_design', args, contributor), first);
  await call('fork_design', {publicationId}, other);
  nextDay();
  await call('fork_design', {publicationId});
});

test('publication and acceptance use main even when another branch initialized the project', async t => {
  const {fork, submit, prepare, accept, store, initial, publish} = fixture(t, {initialBranch:'initial-design'});
  await assert.rejects(publish(initial), {code:'stale_design_head'});
  store.createBranch({name:'main', fromRevisionId:initial, actor:owner.actor, operationId:'set-main'});
  assert.equal(store.defaultBranch(), 'initial-design');
  const request = await submit(await fork([changeWall]));
  const merged = await accept(request, await prepare(request));
  assert.deepEqual(store.listBranches(), [
    {name:'initial-design', headRevisionId:initial}, {name:'main', headRevisionId:merged.mergedRevisionId},
  ]);
});

test('source-backed review keeps its build private and commits the revision and acceptance atomically', async t => {
  const {fork, submit, prepare, accept, current, initial, store, sourceAuthoring, builds, failOnClose, call} = fixture(t, {withSource:true});
  const draft = await sourceAuthoring.open({branch:'main', fromRevisionId:initial, operationId:'source-open'}, owner);
  const report = await sourceAuthoring.review({workingCopyId:draft.workingCopyId, draftVersion:draft.draftVersion}, owner);
  await sourceAuthoring.commit({workingCopyId:draft.workingCopyId, expectedDraftVersion:draft.draftVersion, expectedHeadRevisionId:initial,
    operationId:'source-attach', reportId:report.reportId, intent:'Verify the original studio model',
    summaries:[...report.roomIds, ...(report.shared ? [null] : [])].map(roomId => ({roomId, text:'Retained original geometry.'})),
  }, owner);
  const sourceHead = current();
  const request = await submit(await fork([changeWall]));
  const preparing = prepare(request);
  const needsChanges = await call('review_design_request', {requestId:request.requestId, expectedRequestVersion:request.version,
    action:'request_changes', message:'Verify the new wall height.'}, owner);
  await assert.rejects(preparing, {code:'design_request_not_open'});
  const updated = await call('submit_design_request', {requestId:request.requestId, expectedRequestVersion:needsChanges.version,
    forkId:request.forkId, expectedVersion:2, title:request.title, description:request.description, changeIds:['walls:west']});
  const plan = await prepare(updated);
  assert.match(plan.previewUrl, /^\/private-preview\//);
  assert.equal(builds.at(-1).draftPreview, false);
  assert.equal(builds.at(-1).state.model.walls[0].heightMm, 2800);
  assert.equal((await call('get_design_request', {requestId:request.requestId})).previewUrl, undefined);
  failOnClose(true);
  await assert.rejects(accept(updated, plan), /Simulated failure to record acceptance/);
  assert.equal(current(), sourceHead);
  assert.equal((await call('get_design_request', {requestId:request.requestId})).status, 'open');
  failOnClose(false);
  const merged = await accept(updated, plan);
  assert.deepEqual(await accept(updated, plan), merged);
  assert.equal(merged.mergedRevisionId, current());
  const {state} = store.getRevision(current());
  assert.equal(state.source.commit, 'a'.repeat(40));
  assert.equal(state.model.walls[0].heightMm, 2800);
  assert.equal(state.viewer.privateLink, '/private-survey.pdf');
});

test('compact receipts replay the exact historical fork, review and merge after republication', async t => {
  const {db, store, service, execute, current, prepare, accept, publish} = fixture(t);
  const {id, state} = store.getRevision(current());
  for (let i=0; i<200; i++) {
    const x = 5000 * (i+1);
    state.model.rooms.push({id:'bay-'+i, name:'Bay '+i, levelId:'mezzanine',
      polygonMm:[[x,0],[x+4000,0],[x+4000,3500],[x,3500]]});
  }
  store.commit({branch:'main', expectedHeadRevisionId:id, operationId:'expand', actor:owner.actor, state});
  const history = [];
  async function record(name, args, context = contributor) {
    const input = {operationId:'write-'+history.length, ...args};
    const result = await execute(name, input, context);
    history.push({name, input, context, result});
    return result;
  }
  const {publicationId} = await record('publish_design', {expectedHeadRevisionId:current()}, owner);
  const {forkId} = await record('fork_design', {publicationId});
  // An ID can move without a changed property. The replay still needs the original row order.
  const draft = await record('edit_design_fork', {forkId, expectedVersion:1, edits:[
    {type:'remove_wall',id:'west'},
    {type:'add_wall',id:'north',roomIds:['studio'],startMm:[0,3500],endMm:[4000,3500],heightMm:2700,thicknessMm:180},
    {type:'add_wall',...state.model.walls[0]}, addOpening,
  ]});
  assert.deepEqual(draft.state.model.walls.map(row => row.id), ['north','west']);
  const submission = {forkId, title:'Raise the window', description:'A brighter studio.', changeIds:['openings:awning']};
  const {requestId} = await record('submit_design_request', {...submission, expectedVersion:2});
  const prior = {requestId, expectedRequestVersion:1};
  await record('review_design_request', {...prior, action:'comment', message:'Looks good.'});
  await record('review_design_request', {...prior, action:'request_changes', message:'Raise the wall.'}, owner);
  await record('edit_design_fork', {forkId, expectedVersion:2, edits:[{type:'remove_wall',id:'north'}, changeWall]});
  const revised = await record('submit_design_request', {...submission, ...prior, expectedVersion:3, changeIds:['walls:west']});
  const plan = await prepare(revised);
  const merged = await accept(revised, plan);
  await record('unpublish_design', {publicationId}, owner);
  await publish(current());

  const {largest} = db.prepare('SELECT MAX(length(result)) AS largest FROM design_request_receipts').get();
  t.diagnostic('Largest receipt '+largest+' bytes for '+JSON.stringify(draft.base).length+' bytes of published geometry');
  assert.ok(largest < JSON.stringify(draft.base).length / 5, 'single-object receipts should omit unchanged geometry');
  const fresh = service();
  for (const {name, input, context, result} of history)
    assert.deepEqual(await fresh.execute(name, input, context), result);
  assert.deepEqual(await accept(revised, plan), merged);

  // Old rows have no envelope or version. Upgrades leave them readable.
  db.prepare("UPDATE design_request_receipts SET result=? WHERE id='write-2'").run(JSON.stringify(draft));
  assert.deepEqual(await service().execute('edit_design_fork', history[2].input, contributor), draft);
});

test('a fork decision requires a private summary and leaves a public outcome only', async t => {
  const {call, fork, submit, prepare, current, initial, store} = fixture(t);
  const draft = await fork([changeWall]);
  const {requestId} = await submit(draft);
  const target = {requestId, expectedRequestVersion:1};
  const plan = await prepare({requestId, version:1});
  const accept = {...target, expectedHeadRevisionId:plan.headRevisionId, reviewId:plan.reviewId};
  const decline = {...target, action:'decline'};
  await assert.rejects(call('review_fork_proposal',{...target,action:'comment',message:'Consider this',
    choices:[{summary:'A public comment cannot make a decision'}]},owner),{code:'invalid_design_review'});
  await assert.rejects(call('accept_fork_proposal',{...accept,summary:'Raise the wall',
    choices:[{summary:'Invalid object',objectIds:['missing']}]},owner),{code:'invalid_proposal'});
  assert.equal(current(), initial);
  for (const extra of [{}, {summary:'  '}, {summary:'x'.repeat(2049)}, {summary:'One', rationale:12},
    {summary:'One', rationale:'x'.repeat(2049)}, {summary:'One', rationale:'a\0b'}]) {
    await assert.rejects(call('accept_fork_proposal', {...accept, ...extra}, owner), {status:400});
    await assert.rejects(call('review_fork_proposal', {...decline, ...extra}, owner), {status:400});
  }
  await assert.rejects(call('review_design_request', {...target, action:'close', message:'No.'}, owner), {status:400});
  await assert.rejects(call('review_fork_proposal', {...decline, summary:'No.'}), {status:403});
  assert.deepEqual(store.listDecisions(), []);
  const input = {...decline, summary:'  Retain the original.  ', rationale:'   Cost\nand time.  ', operationId:'decline'};
  const result = await call('review_fork_proposal', input, owner);
  assert.deepEqual(await call('review_design_request', input, owner), result);
  assert.equal(result.status, 'closed');
  assert.deepEqual(result.comments, []);
  assert.equal(result.decision.outcome, 'declined');
  assert.ok(Number.isFinite(result.decision.createdAt));
  assert.equal(current(), initial);
  const decisions = store.listDecisions();
  assert.equal(decisions.length, 1);
  const {id, createdAt, ...decision} = store.getDecision(decisions[0].id);
  assert.equal(result.decision.createdAt, Date.parse(createdAt));
  assert.deepEqual(decision, {requestId, version:1, title:'Adjust the studio', changeIds:['walls:west'],
    projectId:store.projectId, origin:'fork', actor:owner.actor, baseRevisionId:initial,
    targetBranch:'main',roomIds:['studio'],objectIds:['west'],wideRoomIds:[],
    outcome:'declined', summary:'Retain the original.', rationale:'Cost\nand time.'});
  const views = [result, await call('get_fork_proposal', {requestId}), await call('list_fork_proposals', {})];
  for (const view of views) {
    assert.doesNotMatch(JSON.stringify(view), /Retain the original|Cost|owner-subject|baseRevisionId|mergedRevisionId/);
    assert.ok(!JSON.stringify(view).includes(initial));
    assert.ok(!JSON.stringify(view).includes(id));
  }
  await assert.rejects(call('review_design_request',{...target, action:'comment', message:'Again?'}), {code:'design_request_closed'});
  await assert.rejects(submit(draft,['walls:west'],target), {code:'design_request_closed'});
  await assert.rejects(call('accept_fork_proposal', {...accept, summary:'Accept.'}, owner), {code:'design_request_not_open'});
});

test('pre-upgrade submissions and undated comments survive a new proposal version', async t => {
  const {db, submit, call, fork} = fixture(t);
  const draft = await fork([changeWall]);
  const {requestId} = await submit(draft);
  const prior = {message:'Earlier note', author:'Owner'};
  db.exec('DELETE FROM design_request_submissions');
  db.prepare("UPDATE design_requests SET document=json_set(json_remove(document,'$.createdAt'),'$.comments',json(?))")
    .run(JSON.stringify([prior]));
  const get = () => call('get_fork_proposal', {requestId});
  const first = await get();
  assert.equal(first.submissions[0].createdAt, null);
  await submit(draft,['walls:west'],{requestId, expectedRequestVersion:1, title:'Updated'});
  const revised = await get();
  assert.deepEqual(revised.comments, [prior]);
  assert.deepEqual(revised.submissions[0], first.submissions[0]);
  assert.equal(revised.submissions[1].title, 'Updated');
});
