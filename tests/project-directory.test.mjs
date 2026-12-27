import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createProjectDirectory} from '../server/project-directory.mjs';
import {suggestSlug} from '../shared/project-slug.mjs';

function fixture(t, provision = async () => {}, options = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const sql = {exec:(query, ...args) => db.prepare(query).all(...args)};
  const transaction = fn => {
    db.exec('BEGIN');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
  const open = () => createProjectDirectory({sql, transaction, provision, ...options});
  return {directory:open(), open, db};
}

const input = {name:'Pine Cottage', slug:'pine', requestId:'key-1'};
const old = {id:'original_1', name:'Original', slug:'stone', publicBranches:['main'],
  members:[{subject:'morgan', role:'owner'}, {subject:'kai', role:'editor'}]};

test('a zero-home account can create and explicitly select a private home across sessions', async t => {
  const {directory, open} = fixture(t);
  assert.equal(directory.defaultHome('kai'), null);
  const first = directory.registerHome(old);
  const next = await directory.createHome('kai', input);
  assert.deepEqual(next.publicBranches, []);
  assert.equal(directory.membership('kai', next.id).role, 'owner');
  assert.equal(directory.membership('morgan', next.id), null);
  assert.deepEqual(open().defaultHome('kai'), next);
  assert.deepEqual(open().projectBySlug('stone'), first);
  assert.deepEqual(directory.defaultHome('kai'), next);
  assert.throws(() => directory.selectHome('morgan', next.id), {status:404});
  assert.deepEqual(open().selectHome('kai', first.id), first);
  assert.deepEqual(await open().createHome('kai', input), next);
  assert.deepEqual(directory.defaultHome('kai'), first);
  directory.revoke('kai', first.id);
  directory.registerHome(old);
  assert.equal(directory.membership('kai', first.id), null);
  assert.deepEqual(open().defaultHome('kai'), next);
  directory.revoke('kai', next.id);
  await assert.rejects(open().createHome('kai', input), {status:404});
  assert.equal(directory.defaultHome('kai'), null);
});

test('earliest remaining membership is deterministic and registration rolls back atomically', t => {
  const {directory} = fixture(t);
  const first = directory.registerHome(old);
  const second = directory.registerHome({...old, id:'a', slug:'elm'});
  const third = directory.registerHome({...old, id:'z', slug:'elm-2'});
  assert.deepEqual(directory.defaultHome('kai'), first);
  directory.selectHome('kai', third.id);
  directory.revoke('kai', first.id);
  directory.revoke('kai', third.id);
  assert.deepEqual(directory.defaultHome('kai'), second);
  assert.throws(() => directory.registerHome({...old, slug:'different'}), {code:'registration_conflict'});
  assert.throws(() => directory.registerHome({...old, id:'bad', slug:'bad', members:[...old.members, {subject:''}]}));
  assert.equal(directory.projectBySlug('bad'), null);
  assert.equal(directory.membership('kai', 'bad'), null);
});

test('canonical claims reject reserved and malformed paths and offer available alternatives', async t => {
  const {directory} = fixture(t);
  assert.equal(suggestSlug('  Âsh & Elm! '), 'ash-elm');
  assert.equal(suggestSlug(''), '');
  const home = await directory.createHome('kai', {...input, slug:'  API-2  '});
  assert.equal(home.slug, 'api-2');
  for (const slug of ['API', 'app', 'auth', 'mcp', 'new', 'design', 'oauth', 'edit', 'read-only', '', 'a//b', 'x'.repeat(64)]) {
    await assert.rejects(directory.createHome('morgan', {...input, slug}), error => {
      assert.equal(error.code, 'invalid_slug');
      assert.ok(error.suggestion.length > 0 && error.suggestion.length <= 63);
      assert.equal(directory.projectBySlug(error.suggestion), null);
      if (slug === 'API') assert.equal(error.suggestion, 'api-3');
      return true;
    });
  }
  await assert.rejects(directory.createHome('morgan', {...input, name:'  '}), {code:'invalid_name'});
  await assert.rejects(directory.createHome('morgan', {...input, requestId:null}), {code:'invalid_request_id'});
});

test('competing users cannot acquire a pending claim or see it as a home', async t => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const {directory, open} = fixture(t, () => { started.resolve(); return gate.promise; });
  const pending = directory.createHome('kai', input);
  await started.promise;
  const peer = open();
  assert.equal(peer.projectBySlug(input.slug), null);
  assert.deepEqual(peer.homes('kai'), []);
  await assert.rejects(peer.createHome('morgan', input), {status:409, suggestion:'pine-2'});
  await assert.rejects(peer.createHome('kai', {...input, name:'other'}), {code:'request_conflict'});
  gate.resolve();
  const home = await pending;
  assert.deepEqual(peer.defaultHome('kai'), home);
  assert.equal(peer.defaultHome('morgan'), null);
  const another = await peer.createHome('morgan', {...input, slug:'pine-2'});
  assert.notEqual(another.id, home.id);
});

test('interrupted provisioning resumes the reserved ID even after a browser loses its retry key', async t => {
  const ids = [];
  const {directory, open, db} = fixture(t, async project => {
    ids.push(project.id);
    if (ids.length === 1) throw Error('interrupted');
  });
  await assert.rejects(directory.createHome('kai', input), {status:503, code:'provision_failed'});
  assert.equal(directory.membership('kai', ids[0]), null);
  assert.equal(directory.projectById(ids[0]), null);
  const next = open();
  const recovered = await next.createHome('kai', {...input, requestId:'fresh'});
  assert.deepEqual(ids, [recovered.id, recovered.id]);
  assert.deepEqual(await next.createHome('kai', input), recovered);
  assert.equal(ids.length, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM home_members').get().n, 1);
  await assert.rejects(next.createHome('kai', {...input, slug:'changed'}), {code:'request_conflict'});
});

test('overlapping retries finalize once and a late response cannot change a newer preference', async t => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  let runs = 0;
  const {directory, open} = fixture(t, () => {
    if (++runs === 1) { started.resolve(); return gate.promise; }
  });
  const previous = directory.registerHome(old);
  const pending = directory.createHome('kai', input);
  await started.promise;
  const result = await open().createHome('kai', input);
  directory.selectHome('kai', previous.id);
  gate.resolve();
  assert.deepEqual(await pending, result);
  assert.deepEqual(directory.defaultHome('kai'), previous);
  assert.equal(directory.homes('kai').length, 2);
});

test('invite registration and consumption are atomic and independent of subject memberships', t => {
  const {directory, open} = fixture(t);
  const emailHash = 'ab'.repeat(32);
  assert.throws(() => directory.registerHome({...old, invitations:[{emailHash}, {emailHash:'invalid'}]}), {code:'invalid_invitation'});
  assert.equal(directory.projectById(old.id), null);
  assert.equal(directory.hasPendingInvitations(), false);

  directory.registerHome({...old, invitations:[{emailHash, role:'owner'}]});
  directory.registerHome({...old, id:'annex', slug:'annex', invitations:[{emailHash, role:'owner'}]});
  const peer = open();
  peer.claimInvitations('kai', emailHash);
  assert.equal(directory.membership('kai', old.id).role, 'editor');
  assert.equal(directory.membership('kai', 'annex').role, 'editor');
  directory.revoke('kai', old.id);
  peer.claimInvitations('kai', emailHash);
  assert.equal(directory.membership('kai', old.id), null);
  peer.claimInvitations('someone-else', emailHash);
  assert.equal(directory.membership('someone-else', 'annex'), null);
  assert.equal(peer.hasPendingInvitations(), false);
});

test('owners can rename homes without changing stable IDs, create retries or the target of old bookmarks', async t => {
  const {directory, open} = fixture(t);
  directory.registerHome(old);
  const home = await directory.createHome('kai',input);
  const target = {projectId:home.id};
  assert.throws(() => directory.updateHome('kai',target), {code:'invalid_arguments'});
  assert.throws(() => directory.updateHome('kai',{...target,name:'  '}), {code:'invalid_name'});
  assert.throws(() => directory.updateHome('kai',{...target,slug:'API'}), {code:'invalid_slug'});
  assert.throws(() => directory.updateHome('kai',{...target,slug:old.slug,name:'Oops'}), {code:'slug_unavailable'});
  assert.deepEqual(directory.projectById(home.id),home);
  directory.updateHome('kai',{...target,name:'Lake House'});
  const renamed = directory.updateHome('kai',{...target,slug:' LAKE '});
  assert.deepEqual(renamed,{...home,name:'Lake House',slug:'lake'});
  const peer = open();
  assert.deepEqual(peer.defaultHome('kai'),renamed);
  assert.equal(peer.projectBySlug(home.slug),null);
  assert.deepEqual(peer.projectBySlug('lake'),renamed);
  assert.deepEqual(await peer.createHome('kai',input),renamed);
  await assert.rejects(peer.createHome('kai',{...input,slug:'lake'}),{code:'request_conflict'});
  await assert.rejects(peer.createHome('morgan',input),{code:'slug_unavailable',suggestion:'pine-2'});
  assert.deepEqual(peer.updateHome('kai',{...target,slug:home.slug,name:home.name}),home);
  assert.throws(() => peer.registerHome({...old,id:'annex',slug:'lake'}),{code:'slug_unavailable'});
});

test('archive removes all ordinary access and defers invitations until an owner restores the home', async t => {
  const {directory, open} = fixture(t, undefined, {purge:async () => assert.fail()});
  const emailHash = 'cd'.repeat(32);
  const home = directory.registerHome({...old,invitations:[{emailHash}]});
  const target = {projectId:home.id};
  const other = await directory.createHome('kai',input);
  directory.selectHome('kai',home.id);
  for (const method of ['updateHome','archiveHome','restoreHome','prepareHomeDeletion']) {
    assert.throws(() => directory[method]('kai',target),{status:403,code:'owner_required'});
    assert.throws(() => directory[method]('outsider',target),{status:404,code:'unavailable'});
  }
  assert.throws(() => directory.prepareHomeDeletion('morgan',target),{code:'unsupported_home'});
  assert.deepEqual(directory.archiveHome('morgan',target),home);
  const peer = open();
  assert.deepEqual(peer.ownerHomes('morgan'),[{id:home.id,name:home.name,slug:home.slug,status:'archived',managed:false}]);
  assert.deepEqual(peer.ownerHomes('kai').map(h=>h.id),[other.id]);
  assert.equal(peer.projectById(home.id),null);
  assert.equal(peer.projectBySlug(home.slug),null);
  assert.equal(peer.membership('kai',home.id),null);
  assert.equal(peer.membership('morgan',home.id),null);
  assert.deepEqual(peer.homes('morgan'),[]);
  assert.deepEqual(peer.defaultHome('kai'),other);
  assert.equal(peer.defaultHome('morgan'),null);
  assert.throws(() => peer.selectHome('morgan',home.id),{status:404});
  assert.throws(() => peer.registerHome(old),{code:'registration_conflict'});
  assert.equal(peer.hasPendingInvitations(),false);
  peer.claimInvitations('invited',emailHash);
  assert.throws(() => peer.restoreHome('kai',target),{code:'owner_required'});
  assert.deepEqual(peer.restoreHome('morgan',target),home);
  assert.equal(peer.hasPendingInvitations(),true);
  assert.equal(peer.membership('invited',home.id),null);
  peer.claimInvitations('invited',emailHash);
  assert.equal(peer.membership('invited',home.id).role,'editor');
  assert.deepEqual(peer.defaultHome('kai'),home);
});

test('confirmation is bound to the current owner, home, exact text and ten minute window', async t => {
  let time = 5000;
  const {directory:d} = fixture(t,undefined,{now:()=>time,purge:async () => assert.fail()});
  const {id} = await d.createHome('kai',input);
  const other = await d.createHome('kai',{name:'Other',slug:'other',requestId:'other'});
  d.addMember('morgan',id,'owner');
  const target = {projectId:id};
  const prepare = () => d.prepareHomeDeletion('kai',target);
  const first = prepare();
  const review = (target,phrase = 'DELETE /pine') => d.reviewHomeDeletion('kai',target,'approve',phrase);
  assert.equal(d.reviewHomeDeletion('kai',first).confirmationText,'DELETE /pine');
  assert.equal(Date.parse(first.expiresAt),time+600000);
  const next = prepare();
  const invalid = {code:'confirmation_required'};
  assert.throws(() => review(first),{code:'unavailable'});
  assert.throws(() => review(next,'DELETE pine'),{code:'incorrect_text'});
  assert.throws(() => d.reviewHomeDeletion('morgan',next,'approve','DELETE /pine'),{code:'unavailable'});
  assert.throws(() => review({...next,projectId:other.id}),{code:'unavailable'});
  await assert.rejects(d.deleteHome('kai',next),invalid);
  review(next);
  for (const wrong of [target,first,{...next,projectId:other.id}])
    await assert.rejects(d.deleteHome('kai',wrong),invalid);
  await assert.rejects(d.deleteHome('morgan',next),invalid);
  time += 600000;
  await assert.rejects(d.deleteHome('kai',next),invalid);
  const expired = prepare();
  time += 600000;
  assert.throws(() => review(expired),{code:'unavailable'});
  for (const mutate of [()=>d.updateHome('kai',{...target,name:'Mountain'}),()=>d.archiveHome('kai',target),
    ()=>d.restoreHome('kai',target)]) {
    const stale = prepare();
    review(stale);
    mutate();
    await assert.rejects(d.deleteHome('kai',stale),invalid);
  }
  const stale = prepare();
  review(stale);
  d.addMember('kai',id,'editor');
  await assert.rejects(d.deleteHome('kai',stale),{code:'owner_required'});
  d.addMember('kai',id,'owner');
  await assert.rejects(d.deleteHome('kai',stale),invalid);
  d.revoke('kai',id);
  await assert.rejects(d.deleteHome('kai',stale),{code:'unavailable'});
  assert.equal(d.projectById(id).name,'Mountain');
});

test('failed deletion stays inaccessible across restarts and a confirmed retry retires both ID and claims', async t => {
  const purged = [], cleaned = [];
  const {directory:d,open,db} = fixture(t,undefined,{
    async purge(id) {
      purged.push(id);
      if (purged.length === 1) throw Error('interrupted');
    },
    cleanup:id=>cleaned.push(id),
  });
  const other = d.registerHome(old);
  const regional = {...input,region:'weur'};
  const {id} = await d.createHome('kai',regional);
  assert.equal(db.prepare('SELECT region FROM home_regions WHERE home=?').get(id).region,'weur');
  const target = {projectId:id};
  d.updateHome('kai',{...target,name:'Forest',slug:'forest'});
  d.archiveHome('kai',target);
  const confirmation = d.prepareHomeDeletion('kai',target);
  d.reviewHomeDeletion('kai',confirmation,'approve','DELETE /forest');
  await assert.rejects(d.deleteHome('kai',confirmation),{code:'purge_failed'});
  assert.deepEqual(cleaned,[]);
  const peer = open();
  assert.deepEqual(peer.ownerHomes('kai'),[{id,name:'Forest',slug:'forest',status:'deleting',managed:true}]);
  assert.deepEqual(peer.defaultHome('kai'),other);
  assert.equal(peer.projectById(id),null);
  assert.throws(() => peer.restoreHome('kai',target),{code:'deletion_pending'});
  await assert.rejects(peer.createHome('kai',regional),{status:404});
  assert.deepEqual(await peer.deleteHome('kai',confirmation),{projectId:id,deleted:true});
  assert.deepEqual(purged,[id,id]);
  assert.deepEqual(cleaned,[id]);
  assert.deepEqual(peer.ownerHomes('kai'),[]);
  assert.deepEqual(peer.projectById(other.id),other);
  for (const table of ['home_members','home_preferences','home_originals','home_deletion_requests','home_claims','home_retired_slugs','home_regions'])
    assert.equal(db.prepare('SELECT 1 FROM '+table+' WHERE home=?').get(id),undefined);
  const after = open();
  assert.throws(() => after.registerHome({...old,id,slug:'other'}),{code:'registration_conflict'});
  await assert.rejects(after.deleteHome('kai',confirmation),{code:'unavailable'});
  await assert.rejects(after.createHome('kai',input),{code:'request_conflict'});
  const fresh = await after.createHome('kai',{...input,requestId:'fresh'});
  assert.notEqual(fresh.id,id);
  assert.equal(after.updateHome('kai',{projectId:fresh.id,slug:'forest'}).slug,'forest');
});

test('a delayed provisioning reply cannot restore an archived home and deletion requires a purger', async t => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  let runs = 0;
  const {directory:d} = fixture(t, () => {
    if (++runs === 1) { started.resolve(); return gate.promise; }
  });
  const late = d.createHome('kai',input);
  await started.promise;
  const {id:projectId} = await d.createHome('kai',input);
  assert.throws(() => d.prepareHomeDeletion('kai',{projectId}),{code:'unsupported_home'});
  d.archiveHome('kai',{projectId});
  gate.resolve();
  await assert.rejects(late,{status:404});
  await assert.rejects(d.createHome('kai',input),{status:404});
  assert.equal(d.projectById(projectId),null);
  assert.equal(d.ownerHomes('kai')[0].status,'archived');
});

test('an operator can repair an ownerless archive or interrupted deletion without reopening it',async t=>{
  let attempts = 0;
  const {directory:d} = fixture(t,undefined,{purge:async()=>{ if (!attempts++) throw Error('interrupted'); }});
  const {id} = await d.createHome('kai',input);
  const target = {projectId:id};
  d.archiveHome('kai',target);
  assert.throws(()=>d.addMember('other',id,'owner'),{code:'unavailable'});
  d.revoke('kai',id);
  assert.throws(()=>d.addMember('other',id,'editor'),{code:'unavailable'});
  d.addMember('morgan',id,'owner');
  assert.equal(d.projectById(id),null);
  assert.equal(d.ownerHomes('morgan')[0].status,'archived');
  const prepare = subject => {
    const confirmation = d.prepareHomeDeletion(subject,target);
    d.reviewHomeDeletion(subject,confirmation,'approve','DELETE /pine');
    return confirmation;
  };
  const original = prepare('morgan');
  await assert.rejects(d.deleteHome('morgan',original),{code:'purge_failed'});
  d.revoke('morgan',id);
  d.addMember('jo',id,'owner');
  assert.equal(d.ownerHomes('jo')[0].status,'deleting');
  assert.throws(()=>d.restoreHome('jo',target),{code:'deletion_pending'});
  await assert.rejects(d.deleteHome('jo',original),{code:'confirmation_required'});
  assert.deepEqual(await d.deleteHome('jo',prepare('jo')),{projectId:id,deleted:true});
  assert.throws(()=>d.addMember('jo',id,'owner'),{code:'unavailable'});
});
