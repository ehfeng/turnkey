import assert from 'node:assert/strict';
import test from 'node:test';
import {fetchProject} from '../hosted/worker.mjs';
import {accountSessionDigest} from '../server/account-google.mjs';
import {createHomeDirectory} from '../server/home-directory.mjs';
import {homeApp, origin} from './fixtures/home-app.mjs';

const digest = Cookie => accountSessionDigest(new Request(origin, {headers:{Cookie}}));
const europe = {continent:'EU', country:'FR', longitude:'2.35', latitude:'48.86', city:'Paris'};
const saved = sql => sql.exec('SELECT * FROM account_regions ORDER BY subject').map(row => ({...row}));

test('the first usable sign-in estimate survives travel, profile changes and restart without entering the session', async t => {
  const {login, request, directory, directoryStorage, env} = homeApp(t);
  const {sql} = directoryStorage;
  const first = await login('riley','/',{continent:'XX'});
  assert.deepEqual(saved(sql),[]);
  directory.setAccountDisplayName('riley','Robin',await digest(first));
  const second = await login('riley','/',europe);
  assert.deepEqual(saved(sql),[{subject:'riley',region:'weur'}]);
  assert.deepEqual(directory.getAccountSession(await digest(second)),
    {subject:'riley',displayName:'Robin',icon:'',supportsSharing:true});
  await request('/auth/sign-out',{method:'POST',headers:{Origin:origin,Cookie:second}});
  const Directory = createHomeDirectory(class {});
  const current = new Directory({storage:directoryStorage},env);
  env.HOME_DIRECTORY.get = () => current;
  const third = await login('riley','/',{continent:'OC'});
  current.setAccountProfile('riley',{displayName:'River',icon:'owl'},await digest(third));
  assert.equal(current.accountDisplayName('riley'),'River');
  assert.deepEqual(saved(sql),[{subject:'riley',region:'weur'}]);
});

test('only a verified browser callback can supply a region, never headers, URL fields or profile claims', async t => {
  const {request, env, directoryStorage:{sql}} = homeApp(t, sub => ({sub, region:'weur'}));
  async function callback(code, cf) {
    const start = await request('/auth/google');
    const state = new URL(start.headers.get('Location')).searchParams.get('state');
    const headers = {Cookie:start.headers.get('Set-Cookie').split(';')[0], 'CF-IPCountry':'FR',
      'CF-Connecting-IP':'192.0.2.1','X-Forwarded-For':'192.0.2.1','X-Turnkey-Region':'weur'};
    const url = origin+'/auth/google/callback?'+new URLSearchParams({code, state, region:'weur'});
    return fetchProject(Object.assign(new Request(url,{headers}),{cf}),env);
  }
  assert.equal((await callback('turnkey:reviewer:sample',europe)).status,403);
  assert.equal((await callback('riley')).status,303);
  assert.deepEqual(saved(sql),[]);
});

test('account deletion clears the estimate atomically, including on a rolled-back directory', async t => {
  const {login, directory, directoryStorage:{sql}} = homeApp(t);
  const hash = await digest(await login('riley','/',europe));
  await login('casey','/',{continent:'OC'});
  const {confirmationToken} = directory.accountDeletion(hash);
  const remove = () => directory.accountDeletion(hash,{confirmationToken,confirmationText:'DELETE MY ACCOUNT'});
  sql.exec("CREATE TRIGGER interrupt_delete BEFORE DELETE ON account_sessions BEGIN SELECT RAISE(ABORT,'offline'); END");
  assert.throws(remove,/offline/);
  assert.equal(saved(sql).length,2);
  sql.exec('DROP TRIGGER interrupt_delete');
  assert.equal(remove().deleted,true);
  assert.deepEqual(saved(sql),[{subject:'casey',region:'oc'}]);
  // Earlier releases know only the profile, even for users without display names.
  sql.exec("DELETE FROM account_profiles WHERE subject='casey'");
  assert.deepEqual(saved(sql),[]);
  await login('riley','/',{continent:'AS',country:'JP'});
  assert.deepEqual(saved(sql),[{subject:'riley',region:'apac-ne'}]);
});
