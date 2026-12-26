import test from 'node:test';
import assert from 'node:assert/strict';
import {accountSessionDigest} from '../server/account-google.mjs';
import {homeApp,origin} from './fixtures/home-app.mjs';

const projectId = 'garden-home';
const view = {revisionId:'version-1',scope:'room/library',view:'3d',
  pose:{position:[4,3,1],target:[0,1,0],zoom:1.1}};
const credential = cookie => accountSessionDigest(new Request(origin,{headers:{Cookie:cookie}}));

async function fixture(t) {
  const addresses = new Map();
  const {directory,env,login,directoryStorage} = homeApp(t, subject => ({
    sub:subject,email:addresses.get(subject) ?? subject+'@example.org',email_verified:subject!=='unverified',
  }));
  const messages = [];
  env.SHARE_EMAIL_FROM = 'notify@turnkey.example';
  // The Workers binding returns only a messageId on success.
  // https://developers.cloudflare.com/email-service/api/send-emails/workers-api/
  env.EMAIL = {async send(message) {
    messages.push(message);
    return {messageId:'message-'+messages.length};
  }};
  directory.registerHome({id:projectId,name:'Garden Cottage',slug:projectId,
    members:[{subject:'owner',role:'owner'},{subject:'reviewer',role:'reviewer'}]});
  const coordinator = env.PROJECTS.get(env.PROJECTS.idFromName(projectId));
  coordinator.browserSelection = ({revision}) => revision===view.revisionId ? {revisionId:revision} : null;
  const credentials = new Map();
  async function signIn(subject) {
    const digest = await credential(await login(subject));
    credentials.set(subject,digest);
    return digest;
  }
  for (const subject of ['owner','reviewer','visitor','unverified']) await signIn(subject);
  const share = (subject,action,input={}) => directory.sharing(subject,action,{projectId,...input},credentials.get(subject));
  const {shareId} = await share('owner','create',{view});
  assert.ok(shareId);
  const open = (subject,id=shareId) => share(subject,'resolve',{shareId:id});
  return {directory,env,messages,credentials,signIn,share,shareId,open,directoryStorage,addresses,coordinator};
}

test('only the original project checks saved revisions in a separate source namespace',async t=>{
  const {directory,env,share,shareId}=await fixture(t);
  const original='orchard-source';
  env.PROJECT_ID=original;
  env.ORIGINAL_CONNECTOR='legacy';
  directory.registerHome({id:original,name:'Orchard',slug:original,members:[{subject:'owner',role:'owner'}]});
  const calls=[];
  env.ORIGINAL_PROJECTS={
    idFromName:name=>({name}),
    get:({name})=>({browserSelection(selector,publicOnly) {
      calls.push({name,selector,publicOnly});
      return selector.revision==='source-revision' ? {revisionId:selector.revision} : null;
    }}),
  };
  const source={projectId:original,view:{...view,revisionId:'source-revision'}};
  assert.equal((await share('visitor','create',source)).status,404);
  assert.deepEqual(await share('owner','create',{view}),{shareId});
  assert.equal((await share('owner','create',{view:source.view})).status,404);
  assert.deepEqual(calls,[]);
  assert.ok((await share('owner','create',source)).shareId);
  assert.deepEqual(calls,[{name:original,selector:{revision:'source-revision',branch:'main'},publicOnly:false}]);
  // A miss in the original namespace must never fall through to the native one.
  env.PROJECTS.get(env.PROJECTS.idFromName(original)).browserSelection=()=>({revisionId:view.revisionId});
  assert.equal((await share('owner','create',{projectId:original,view})).status,404);
  delete env.ORIGINAL_PROJECTS;
  assert.ok((await share('owner','create',{projectId:original,view})).shareId);
});

test('saved views are pinned and private, with a separately revocable public still', async t => {
  const {directory,credentials,share,shareId,open,coordinator} = await fixture(t);
  assert.deepEqual(await share('reviewer','create',{view}),{shareId});
  assert.deepEqual(await open(null),{access:'restricted',verified:false,emailEnabled:true});
  assert.deepEqual((await open('reviewer')).view,view);
  assert.equal((await share('visitor','create',{view})).status,404);
  assert.equal((await share('reviewer','publish',{shareId})).status,403);
  assert.equal((await share('owner','publish',{shareId,image:'data:text/html,test'})).status,400);
  assert.equal((await share('owner','create',{view:{...view,revisionId:'other'}})).status,404);
  assert.equal((await share('owner','create',{view:{...view,scope:'room/../../other'}})).status,400);
  assert.equal((await directory.sharing('owner','list',{projectId},credentials.get('visitor'))).status,403);
  assert.equal((await directory.sharing('owner','list',{projectId})).status,403);
  const image = 'data:image/jpeg;base64,/9j/2Q==';
  const {publicId} = await share('owner','publish',{shareId,image});
  assert.notEqual(publicId,shareId);
  assert.equal((await share('owner','unpublish',{shareId:publicId})).status,404);
  assert.equal((await share('visitor','request',{shareId:publicId})).status,404);
  assert.equal((await share('reviewer','unpublish',{shareId})).status,403);
  assert.deepEqual(await open(null,publicId),{role:'public',image});
  assert.equal((await open(null)).access,'restricted');
  assert.equal(JSON.stringify(await share('owner','list')).includes(image),false);
  assert.equal((await share('reviewer','list')).shares,undefined);
  await share('owner','unpublish',{shareId});
  assert.equal((await open(null,publicId)).status,404);
  const again = await share('owner','publish',{shareId,image});
  assert.notEqual(again.publicId,publicId);
  await directory.changeHome('owner','archive_home',{projectId});
  assert.equal((await open(null,again.publicId)).status,404);
  assert.equal((await open('owner')).status,404);
  await directory.changeHome('owner','restore_home',{projectId});
  coordinator.browserSelection = () => {
    directory.revoke('reviewer',projectId);
    return {revisionId:view.revisionId};
  };
  assert.equal((await share('reviewer','create',{view})).status,404);
});

test('only the invited account can deliberately accept the saved view, and revocation survives replay', async t => {
  const {directory,credentials,share,shareId,open,signIn,messages,directoryStorage} = await fixture(t);
  const invite = {shareId,email:'New@EXAMPLE.ORG',role:'contributor'};
  assert.equal((await share('owner','invite',{...invite,role:'admin'})).status,400);
  assert.equal((await share('reviewer','invite',invite)).status,403);
  assert.deepEqual(await share('owner','invite',invite),{ok:true});
  assert.ok(await directoryStorage.getAlarm());
  await directory.alarm();
  assert.equal(messages.length,1);
  assert.equal(messages[0].to,'new@example.org');
  assert.match(messages[0].text,/owner@example.org.*Garden Cottage/);
  assert.match(messages[0].text,/Can edit/);
  assert.ok(messages[0].text.includes(origin+'/s/'+shareId));
  await signIn('new');
  assert.equal(directory.membership('new',projectId),null);
  assert.equal((await open('new')).access,'invited');
  assert.equal((await share('visitor','accept',{shareId})).status,404);
  assert.equal((await share('unverified','accept',{shareId})).status,403);
  const roster = await share('owner','list');
  assert.equal(roster.invitations[0].viaEmail,true);
  assert.equal(roster.invitations[0].shareId,shareId);
  await share('owner','resend',invite);
  await directory.alarm();
  assert.equal(messages.length,2);
  await directory.changeProjectMember('owner','cancel',{projectId,email:invite.email},credentials.get('owner'));
  assert.equal((await share('new','accept',{shareId})).status,404);
  await share('owner','invite',invite);
  assert.equal((await share('new','accept',{shareId})).ok,true);
  await directory.alarm();
  assert.equal(messages.length,2,'acceptance suppresses a queued invitation');
  assert.equal(directory.membership('new',projectId).role,'contributor');
  assert.deepEqual((await open('new')).view,view);
  directory.revoke('new',projectId);
  await signIn('new');
  assert.equal((await share('new','accept',{shareId})).status,404);
  assert.equal((await open('new')).access,'restricted');
});

test('one pending request and notification survive retries, concurrent decisions cannot replace the grant', async t => {
  const {directory,share,shareId,open,messages,env,directoryStorage} = await fixture(t);
  const request = () => share('visitor','request',{shareId,note:'May I see this room?'});
  assert.equal((await share('unverified','request',{shareId})).status,403);
  assert.equal((await share('visitor','request',{shareId,note:'x'.repeat(1001)})).status,400);
  const deliver = env.EMAIL.send;
  env.EMAIL.send = async () => {throw Object.assign(Error('offline'),{code:'E_DELIVERY_FAILED'});};
  await Promise.all([request(),request()]);
  await directory.alarm();
  assert.ok(await directoryStorage.getAlarm() > Date.now());
  assert.equal((await open('visitor')).access,'pending');
  // Missing or malformed Cloudflare receipts cannot acknowledge the event.
  // https://developers.cloudflare.com/email-service/api/send-emails/workers-api/
  for (const receipt of [{},{messageId:42},{messageId:''}]) {
    env.EMAIL.send = async () => receipt;
    directoryStorage.sql.exec('UPDATE share_outbox SET due=0');
    await directory.alarm();
    assert.ok([...directoryStorage.sql.exec('SELECT due FROM share_outbox')][0].due > Date.now());
  }
  env.EMAIL.send = deliver;
  directoryStorage.sql.exec('UPDATE share_outbox SET due=0');
  await directory.alarm();
  const {requests} = await share('owner','list');
  assert.equal(requests.length,1);
  const {requestId} = requests[0];
  assert.equal(messages.length,1);
  assert.equal(messages[0].to,'owner@example.org');
  assert.ok(messages[0].text.includes('visitor@example.org'));
  assert.ok(messages[0].text.includes('May I see this room?'));
  assert.ok(messages[0].text.includes(origin+'/s/'+shareId+'?request='+requestId));
  const decision = {requestId,decision:'approve',role:'reviewer'};
  assert.equal((await share('reviewer','decide',decision)).status,403);
  assert.equal((await share('owner','decide',{...decision,role:'admin'})).status,400);
  await share('owner','decide',decision);
  assert.equal((await share('owner','decide',{...decision,role:'contributor'})).status,404);
  await directory.alarm();
  assert.equal(messages.length,2);
  assert.equal(messages[1].to,'visitor@example.org');
  assert.ok(messages[1].text.includes(origin+'/s/'+shareId));
  assert.equal((await open('visitor')).role,'reviewer');
  directory.revoke('visitor',projectId);
  assert.equal((await open('visitor')).access,'restricted');
  await request();
  await directory.alarm();
  const [next] = (await share('owner','list')).requests;
  await share('owner','decide',{requestId:next.requestId,decision:'decline'});
  await directory.alarm();
  assert.equal(messages.length,4);
  assert.match(messages[3].subject,/declined/);
  assert.equal((await open('visitor')).access,'declined');
  assert.equal(directory.membership('visitor',projectId),null);
  assert.equal((await request()).status,409);
});

test('unconfigured mail rolls back invitations and account deletion removes pending notifications', async t => {
  const {directory,env,share,shareId,messages,credentials,directoryStorage} = await fixture(t);
  const binding = env.EMAIL;
  delete env.EMAIL;
  assert.equal((await share('owner','invite',{shareId,email:'nobody@example.org',role:'reviewer'})).status,503);
  assert.deepEqual((await share('owner','list')).invitations,[]);
  env.EMAIL = binding;
  await share('visitor','request',{shareId,note:'sensitive'});
  const token = credentials.get('visitor');
  const {confirmationToken} = directory.accountDeletion(token);
  const deleted = directory.accountDeletion(token,{confirmationToken,confirmationText:'DELETE MY ACCOUNT'});
  assert.equal(deleted.deleted,true);
  await directory.alarm();
  assert.equal(messages.length,0);
  assert.deepEqual((await share('owner','list')).requests,[]);
  assert.equal([...directoryStorage.sql.exec("SELECT * FROM share_contacts WHERE subject='visitor'")].length,0);
});

test('owner removal withdraws outstanding invitations and cancels unsent emails',async t => {
  const {directory,share,shareId,open,messages} = await fixture(t);
  const invite = {shareId,email:'visitor@example.org',role:'reviewer'};
  await share('owner','invite',invite);
  assert.equal((await open('visitor')).access,'invited');
  directory.revoke('owner',projectId);
  assert.equal((await open('visitor')).access,'restricted');
  assert.equal((await share('visitor','accept',{shareId})).status,404);
  await directory.alarm();
  assert.equal(messages.length,0);
});

test('only a session verified for the current address can accept, and changed contacts invalidate pending decisions',async t => {
  const {directory,share,shareId,credentials,addresses,signIn,messages} = await fixture(t);
  await share('visitor','request',{shareId});
  const [{requestId}] = (await share('owner','list')).requests;
  const staleSession = credentials.get('visitor');
  addresses.set('visitor','updated@example.org');
  await signIn('visitor');
  assert.equal((await share('owner','decide',{requestId,decision:'approve',role:'reviewer'})).status,404);
  await directory.alarm();
  assert.equal(messages.length,0);
  const invite = {shareId,email:'updated@example.org',role:'reviewer'};
  await share('owner','invite',invite);
  assert.equal((await directory.sharing('visitor','accept',{shareId},staleSession)).status,403);
  addresses.set('another','updated@example.org');
  await signIn('another');
  assert.equal((await share('another','accept',{shareId})).status,404);
  assert.equal((await share('visitor','accept',{shareId})).status,403);
  await share('owner','invite',invite);
  assert.equal((await share('another','accept',{shareId})).ok,true);
});

test('a manual invitation claim retires an outstanding request and its notification',async t=>{
  const {directory,share,shareId,credentials,signIn,messages}=await fixture(t);
  await share('visitor','request',{shareId,note:'review'});
  await directory.changeProjectMember('owner','invite',{projectId,email:'visitor@example.org',role:'reviewer'},credentials.get('owner'));
  await signIn('visitor');
  assert.equal(directory.membership('visitor',projectId).role,'reviewer');
  assert.deepEqual((await share('owner','list')).requests,[]);
  await directory.alarm();
  assert.deepEqual(messages,[]);
});

test('a long history never hides revocable images or blocks reusing an existing link',async t=>{
  const {share,shareId,open}=await fixture(t);
  const publish=id=>share('owner','publish',{shareId:id,image:'data:image/jpeg;base64,/9j/2Q=='});
  const {publicId}=await publish(shareId);
  const create=i=>share('owner','create',{view:{...view,pose:{...view.pose,zoom:i}}});
  let latest;
  for(let i=1;i<120;i++){
    latest=await create(i);
    if(i<=19) assert.ok((await publish(latest.shareId)).publicId);
  }
  assert.equal((await create(121)).status,429);
  assert.equal((await create(119)).shareId,latest.shareId);
  assert.equal((await publish(latest.shareId)).status,409);
  assert.equal((await publish(shareId)).publicId,publicId);
  const {shares}=await share('owner','list');
  assert.equal(shares.filter(row=>row.publicId).length,20);
  assert.equal(shares.some(row=>row.publicId===publicId),true);
  await share('owner','unpublish',{shareId});
  assert.equal((await open(null,publicId)).status,404);
  assert.ok((await publish(latest.shareId)).publicId);
});
