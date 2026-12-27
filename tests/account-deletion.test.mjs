import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {accountSessionDigest} from '../server/account-google.mjs';
import {createHomeDirectory} from '../server/home-directory.mjs';
import {connectRpc, homeApp, origin} from './fixtures/home-app.mjs';

const session = cookie => accountSessionDigest(new Request(origin, {headers:{Cookie:cookie}}));
const confirm = ({confirmationToken}) => ({confirmationToken, confirmationText:'DELETE MY ACCOUNT'});
const claim = {name:'Orchard', slug:'orchard', requestId:'orchard-1'};

test('directory-first rollout keeps old authenticated writes until the first deletion, then requires bound credentials', async t => {
  const {directory, request, env, login, directoryStorage} = homeApp(t);
  const cookie = await login('old-app');
  const oldCreate = () => directory.changeHome('old-app','createFromMcp',claim);
  // Simulate the previous Worker, which verifies the actual token on every
  // request and sends only its trusted subject on the second private RPC.
  const reader = await connectRpc(request,cookie,'/mcp','turnkey:read');
  assert.equal((await oldCreate()).status,403);
  const writer = await connectRpc(request,cookie);
  await writer.revoke();
  assert.equal((await oldCreate()).status,403);
  const active = await connectRpc(request,cookie);
  assert.equal((await directory.changeHome('old-app','createFromMcp',claim,'Bearer invalid')).status,403);
  assert.equal((await directory.changeHome('other','createFromMcp',claim)).status,403);
  assert.equal((await oldCreate()).project.slug,claim.slug);
  assert.equal((await reader('tools/list',{})).status,200);
  directory.setAccountDisplayName('old-app','River');
  assert.equal(directory.accountDisplayName('old-app'),'River');

  const another = await session(await login('closing'));
  const approved = confirm(directory.accountDeletion(another));
  assert.equal(directory.accountDeletion(another,approved).deleted,true);
  const Directory = createHomeDirectory(class {});
  const restarted = new Directory({storage:directoryStorage},env);
  env.HOME_DIRECTORY.get = () => restarted;
  for (const action of ['createFromMcp','create','select'])
    assert.equal((await restarted.changeHome('old-app',action,claim)).status,403);
  assert.equal(restarted.setAccountDisplayName('old-app','unbound'),false);
  restarted.setAccountDisplayName('old-app','Current',await session(cookie));
  assert.equal(restarted.accountDisplayName('old-app'),'Current');
  const response = await active('tools/call',{name:'create_home',arguments:{...claim,requestId:'second',slug:'second'}});
  assert.equal((await response.json()).result.structuredContent.slug,'second');
});

test('account confirmation expires and only works for the session which opened it', async t => {
  const {directory, login, request, directoryStorage:{sql}} = homeApp(t);
  const cookie = await login('reader'), hash = await session(cookie);
  const another = await session(await login('reader'));
  const first = directory.accountDeletion(hash);
  assert.ok(Date.parse(first.expiresAt) > Date.now());
  assert.equal(directory.accountDeletion(another,confirm(first)).status, 403);
  assert.equal(directory.accountDeletion('reader',confirm(first)).status, 401);
  assert.equal(directory.accountDeletion(hash,null).status, 403);
  assert.equal(directory.accountDeletion(hash,{...confirm(first),confirmationText:'delete'}).status, 400);
  const current = directory.accountDeletion(hash);
  assert.equal(directory.accountDeletion(hash,confirm(first)).status, 403);
  sql.exec('UPDATE account_deletion_requests SET expires=?',Date.now());
  assert.equal(directory.accountDeletion(hash,confirm(current)).status, 403);
  const signedOut = directory.accountDeletion(hash);
  await request('/auth/sign-out',{method:'POST',headers:{Cookie:cookie,Origin:origin}});
  assert.equal(directory.accountDeletion(hash,confirm(signedOut)).status, 401);
  assert.ok(directory.getAccountSession(another));
});

test('a failed cleanup rolls back the session, memberships, preferences, grant and confirmation', async t => {
  const {directory, login, request, directoryStorage:{sql}} = homeApp(t);
  const cookie = await login('reader'), hash = await session(cookie);
  directory.registerHome({id:'shared',name:'Shared',slug:'shared',
    members:[{subject:'reader',role:'editor'},{subject:'other',role:'owner'}]});
  await directory.changeHome('reader','select',{id:'shared'},hash);
  directory.setAccountDisplayName('reader','Robin',hash);
  const rpc = await connectRpc(request,cookie);
  const active = confirm(directory.accountDeletion(hash));
  sql.exec("CREATE TRIGGER interrupt_delete BEFORE DELETE ON account_sessions BEGIN SELECT RAISE(ABORT,'offline'); END");
  assert.throws(() => directory.accountDeletion(hash,active), /offline/);
  assert.equal(directory.getAccountSession(hash).displayName, 'Robin');
  assert.equal(directory.membership('reader','shared').role, 'editor');
  assert.equal(sql.exec('SELECT home FROM home_preferences')[0].home, 'shared');
  assert.equal((await rpc('tools/list',{})).status, 200);
  sql.exec('DROP TRIGGER interrupt_delete');
  assert.deepEqual(directory.accountDeletion(hash,active),{status:200,deleted:true});
  assert.equal(sql.exec('SELECT home FROM home_preferences').length, 0);
  assert.equal((await rpc('tools/list',{})).status, 401);
});

test('closing an account preserves a co-owned home and revokes all sessions and account and project grants', async t => {
  const {directory, request, login, directoryStorage:{sql}} = homeApp(t);
  const owner = await login('creator'), hash = await session(owner);
  const second = await session(await login('creator')), other = await login('co-owner');
  const {project} = await directory.changeHome('creator','create',{...claim,region:'enam'},hash);
  const projectId = project.id;
  assert.equal(sql.exec('SELECT region FROM home_regions WHERE home=?',projectId)[0].region,'enam');
  sql.exec("INSERT INTO home_members(subject,home,role) VALUES ('co-owner',?,'owner')",projectId);
  const pending = await directory.changeHome('creator','prepare_delete_home',{projectId});
  assert.ok(pending.confirmationToken);
  directory.setAccountProfile('creator',{displayName:'Robin',icon:'fox'},hash);
  directory.setAccountProfile('co-owner',{displayName:'River',icon:'owl'},await session(other));
  const credentials = [];
  async function record(path, init) {
    const response = await request(path,init);
    if (path.endsWith('/token')) {
      const {access_token,refresh_token} = await response.clone().json();
      const authorization = 'Bearer '+access_token;
      const identity = await directory.bindEventGrant(authorization,projectId,path.includes('/account/'));
      assert.equal(directory.eventAccess(identity,projectId).member,true);
      const refresh = () => request(path,{...init,body:new URLSearchParams({
        grant_type:'refresh_token',refresh_token,client_id:init.body.get('client_id'),resource:init.body.get('resource'),
      })});
      credentials.push({authorization,identity,refresh});
    }
    return response;
  }
  const account = await connectRpc(record,owner);
  const scoped = await connectRpc(record,owner,'/api/projects/'+projectId+'/mcp');
  const otherAccount = await connectRpc(request,other);
  const otherProject = await connectRpc(request,other,'/api/projects/'+projectId+'/mcp');
  assert.equal(credentials.length, 2);
  const page = directory.accountDeletion(hash);
  directory.accountDeletion(second);
  assert.equal(page.remainingSharedCount, 1);
  assert.equal(page.displayName, 'Robin');
  assert.deepEqual(directory.accountDeletion(hash,confirm(page)),{status:200,deleted:true});
  assert.equal(sql.exec('SELECT region FROM home_regions WHERE home=?',projectId)[0].region,null);
  for (const digest of [hash,second]) assert.equal(directory.getAccountSession(digest),null);
  assert.equal(directory.setAccountDisplayName('creator','stale',hash),false);
  assert.equal(directory.accountDisplayName('creator'),'');
  assert.deepEqual(directory.accountProfile('co-owner'),{displayName:'River',icon:'owl'});
  assert.equal(directory.defaultHome('creator'),null);
  assert.equal(directory.membership('co-owner',projectId).role,'owner');
  assert.equal(directory.membership('creator',projectId),null);
  assert.equal(sql.exec('SELECT * FROM account_deletion_requests').length,0);
  for (const table of ['account_profiles','account_profile_icons','account_sessions','home_members','home_preferences',
    'home_deletion_requests','home_claims','turnkey_oauth_grants'])
    assert.equal(sql.exec('SELECT 1 FROM '+table+' WHERE subject=?','creator').length,0,table);
  assert.equal(sql.exec(`SELECT 1 FROM turnkey_oauth_tokens t LEFT JOIN turnkey_oauth_grants g
    ON t.realm=g.realm AND t.grant_id=g.id WHERE g.id IS NULL`).length,0);
  for (const {identity,refresh} of credentials) {
    assert.equal(directory.eventAccess(identity,projectId),null);
    assert.equal((await (await refresh()).json()).error,'invalid_grant');
  }
  for (const denied of [account,scoped]) assert.equal((await denied('tools/list',{})).status,401);
  for (const allowed of [otherAccount,otherProject]) assert.equal((await allowed('tools/list',{})).status,200);
  const next = {...claim,slug:'other',requestId:'other-1'};
  assert.equal((await directory.changeHome('creator','create',next,hash)).status,403);
  assert.equal((await directory.changeHome('creator','createFromMcp',next,credentials[0].authorization)).status,403);
  assert.equal(directory.projectBySlug(next.slug),null);
  const again = await login('creator');
  assert.equal(directory.getAccountSession(await session(again)).displayName,'');
  assert.equal(directory.getAccountSession(await session(again)).icon,'');
  assert.deepEqual(directory.homes('creator'),[]);
  assert.equal((await account('tools/list',{})).status,401);
  // Losing the original creator's idempotency key must not turn a managed
  // home into an externally maintained project or delete its contents.
  assert.ok((await directory.changeHome('co-owner','prepare_delete_home',{projectId})).confirmationToken);
});

test('pending, archived, deleting and last-owner homes block account deletion, including a late change', async t => {
  const {directory, login, directoryStorage:{sql}, env} = homeApp(t);
  const hash = await session(await login('owner'));
  const initial = confirm(directory.accountDeletion(hash));
  let finish, started;
  const waiting = new Promise(resolve => { started = resolve; });
  const provision = new Promise(resolve => { finish = resolve; });
  env.PROJECTS.get = () => ({provisionProject:async ({id}) => { started(); await provision; return {id}; }});
  const creation = directory.changeHome('owner','create',claim,hash);
  await waiting;
  const blocked = directory.accountDeletion(hash,initial);
  assert.equal(blocked.status,409);
  assert.equal(blocked.blockers[0].status,'pending');
  finish();
  const {project} = await creation;
  for (const [ready,status] of [[1,'active'],[2,'archived'],[3,'deleting']]) {
    sql.exec('UPDATE homes SET ready=? WHERE id=?',ready,project.id);
    const impact = directory.accountDeletion(hash);
    assert.equal(impact.blockers[0].status,status);
    assert.equal(impact.confirmationToken,undefined);
    assert.ok(directory.getAccountSession(hash));
  }
});

test('a consumed invitation cannot restore membership when the same Google identity returns', async t => {
  const email = 'invited@example.test';
  const {directory, login} = homeApp(t, sub => ({sub,email,email_verified:true}));
  const emailHash = createHash('sha256').update(email).digest('hex');
  directory.registerHome({id:'guest',name:'Guest',slug:'guest',
    members:[{subject:'owner',role:'owner'}],invitations:[{emailHash}]});
  const hash = await session(await login('invited'));
  assert.equal(directory.membership('invited','guest').role,'editor');
  const page = directory.accountDeletion(hash);
  assert.equal(directory.accountDeletion(hash,confirm(page)).deleted,true);
  await login('invited');
  assert.equal(directory.membership('invited','guest'),null);
});
