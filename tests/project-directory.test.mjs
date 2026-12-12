import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createProjectDirectory} from '../server/project-directory.mjs';
import {suggestSlug} from '../shared/project-slug.mjs';

function fixture(t, provision = async () => {}) {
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
  const open = () => createProjectDirectory({sql, transaction, provision});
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
  const gate = Promise.withResolvers();
  const {directory, open} = fixture(t, () => gate.promise);
  const pending = directory.createHome('kai', input);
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
  const gate = Promise.withResolvers();
  let runs = 0;
  const {directory, open} = fixture(t, () => ++runs === 1 ? gate.promise : undefined);
  const previous = directory.registerHome(old);
  const pending = directory.createHome('kai', input);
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
