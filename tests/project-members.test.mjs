import assert from 'node:assert/strict';
import test from 'node:test';
import {accountSessionDigest} from '../server/account-google.mjs';
import {connectAgent, homeApp, origin} from './fixtures/home-app.mjs';
import {pngBase64, setupArguments} from './fixtures/native-home.mjs';

const visit = (request, path, cookie) => request(path, {headers:{Cookie:cookie}});
const post = (request, path, cookie, input) => request(path, {
  method:'POST', headers:{Cookie:cookie, Origin:origin, 'Content-Type':'application/json'},
  body:JSON.stringify(input),
});
const session = cookie => accountSessionDigest(new Request(origin, {headers:{Cookie:cookie}}));
const success = result => {
  assert.equal(result.error, undefined, JSON.stringify(result));
  return result;
};
const denied = result => assert.ok([403,404].includes(result.status) && result.error, JSON.stringify(result));

test('private invitations require a matching verified email and enforce the role hierarchy', async t => {
  const profiles = new Map([
    ['wrong', {email:'other@example.org', email_verified:true}],
    ['unverified', {email:'guest@example.org', email_verified:false}],
    ['guest', {email:'Guest@EXAMPLE.org', email_verified:true}],
    ['canceled', {email:'canceled@example.org', email_verified:true}],
    ['replay', {email:'guest@example.org', email_verified:true}],
  ]);
  const {directory, request, login} = homeApp(t, subject => ({sub:subject, ...profiles.get(subject)}));
  const projectId = 'private-garden';
  directory.registerHome({id:projectId, name:'Private Garden', slug:projectId, members:[
    {subject:'owner', role:'owner'}, {subject:'legacy-editor', role:'editor'},
  ]});
  directory.registerHome({id:'other-garden', name:'Other Garden', slug:'other-garden', members:[{subject:'other', role:'owner'}]});
  const ownerCookie = await login('owner');
  const editorCookie = await login('legacy-editor');
  const owner = await session(ownerCookie);
  const editor = await session(editorCookie);
  const change = (subject, credential, action, input) => directory.changeProjectMember(subject, action, {projectId,...input}, credential);
  const invite = (subject, credential, email, role) => change(subject, credential, 'invite', {email, role});
  const roster = () => directory.projectMembers('owner', projectId, owner);

  assert.deepEqual(success(await roster()).members.map(({subject,role}) => [subject,role]).sort(),
    [['legacy-editor','admin'],['owner','owner']]);
  denied(await directory.projectMembers('owner', projectId));
  denied(await directory.projectMembers('owner', projectId, editor));
  denied(await change('owner', owner, 'invite', {projectId:'other-garden', email:'guest@example.org', role:'reviewer'}));
  denied(await invite('owner', editor, 'guest@example.org', 'reviewer'));
  denied(await invite('legacy-editor', editor, 'guest@example.org', 'admin'));
  assert.equal((await invite('owner', owner, 'guest@example.org', 'owner')).status, 400);
  assert.equal((await invite('owner', owner, 'guest@example.org\nspoof@example.org', 'reviewer')).status, 400);
  success(await invite('legacy-editor', editor, '  Guest@Example.ORG ', 'reviewer'));
  success(await invite('legacy-editor', editor, 'guest@example.org', 'reviewer'));
  success(await invite('owner', owner, 'canceled@example.org', 'reviewer'));
  success(await change('owner', owner, 'cancel', {email:'canceled@example.org'}));
  success(await invite('owner', owner, 'admin@example.org', 'admin'));
  denied(await invite('legacy-editor', editor, 'ADMIN@example.org', 'reviewer'));
  denied(await change('legacy-editor', editor, 'cancel', {email:'admin@example.org'}));
  success(await change('owner', owner, 'cancel', {email:'admin@example.org'}));
  assert.deepEqual(success(await roster()).invitations.map(({email,role}) => [email,role]), [['guest@example.org','reviewer']]);

  for (const subject of ['wrong','unverified','canceled']) {
    const cookie = await login(subject, '/'+projectId);
    assert.equal(await directory.membership(subject, projectId), null);
    assert.equal((await visit(request, '/'+projectId, cookie)).status, 404);
  }
  const guestCookie = await login('guest', '/'+projectId);
  const guest = await session(guestCookie);
  assert.equal((await directory.membership('guest', projectId)).role, 'reviewer');
  assert.deepEqual(success(await roster()).invitations, []);
  const guestMember = success(await roster()).members.find(member => member.subject === 'guest');
  assert.equal(guestMember.role, 'reviewer');
  assert.equal(guestMember.email, 'guest@example.org');
  denied(await directory.projectMembers('guest', projectId, guest));
  denied(await invite('guest', guest, 'another@example.org', 'reviewer'));
  denied(await change('legacy-editor', editor, 'update', {subject:'guest', role:'admin'}));
  denied(await change('legacy-editor', editor, 'remove', {subject:'owner'}));
  denied(await change('owner', owner, 'remove', {subject:'owner'}));
  success(await change('owner', owner, 'update', {subject:'guest', role:'admin'}));
  denied(await change('legacy-editor', editor, 'remove', {subject:'guest'}));
  success(await change('owner', owner, 'update', {subject:'guest', role:'reviewer'}));
  success(await change('legacy-editor', editor, 'remove', {subject:'guest'}));
  assert.equal(await directory.membership('guest', projectId), null);
  await login('guest');
  await login('replay');
  assert.equal(await directory.membership('guest', projectId), null);
  assert.equal(await directory.membership('replay', projectId), null);
  assert.equal((await post(request, '/auth/sign-out', editorCookie)).status, 303);
  denied(await invite('legacy-editor', editor, 'another@example.org', 'reviewer'));
});

test('reviewers can open a private model and retained scoped OAuth grants follow role changes', async t => {
  const {directory, request, login, settle} = homeApp(t, subject => ({
    sub:subject, email:subject+'@example.org', email_verified:true,
  }));
  const owner = await login('owner');
  const credential = await session(owner);
  const {project:{id:projectId}} = success(await directory.changeHome('owner', 'create', {
    name:'Lantern Cottage', slug:'lantern-cottage', requestId:'lantern',
  }, credential));
  const change = (action, input) => directory.changeProjectMember('owner', action, {projectId,...input}, credential);
  success(await change('invite', {email:'colleague@example.org', role:'admin'}));
  const colleague = await login('colleague', '/lantern-cottage');
  const scopedOwner = await connectAgent(request, projectId, owner);
  const scopedColleague = await connectAgent(request, projectId, colleague);
  async function read(agent, name, args) {
    const response = await agent(name, args);
    assert.equal(response.status, 200);
    const {result} = await response.json();
    assert.equal(result.isError, false, JSON.stringify(result));
    return result.structuredContent;
  }
  const image = await read(scopedOwner, 'upload_floor_plan', {pngBase64});
  const {revisionId, viewerUrl} = await read(scopedOwner, 'initialize_project', {
    ...setupArguments(image.id, {roomId:'lamp-room', levelId:'loft'}),
  });
  await settle();
  assert.equal((await read(scopedColleague, 'list_branches', {includeAccess:true})).canEditDefault, true);
  success(await change('update', {subject:'colleague', role:'reviewer'}));
  const branches = await read(scopedColleague, 'list_branches', {includeAccess:true});
  assert.equal(branches.branches[0].headRevisionId, revisionId);
  assert.equal(branches.canEditDefault, false);
  assert.equal(branches.branches[0].canEdit, false);
  const write = await scopedColleague('create_branch', {name:'unapproved', fromRevisionId:revisionId, operationId:'blocked-write'});
  assert.equal(write.status, 403);
  const reviewerConnection = await connectAgent(request, projectId, colleague);
  assert.equal((await read(reviewerConnection, 'list_branches', {includeAccess:true})).canEditDefault, false);
  assert.equal((await reviewerConnection('create_branch', {name:'still-unapproved', fromRevisionId:revisionId, operationId:'new-blocked-write'})).status, 403);
  assert.deepEqual((await read(scopedOwner, 'list_branches', {})).branches.map(branch => branch.name), ['main']);

  const page = await visit(request, viewerUrl, colleague);
  assert.equal(page.headers.get('X-Turnkey-Model'), 'ready');
  const output = (await page.text()).match(/data-output="([^"]+)"/)[1];
  const model = await (await visit(request, output+'scene.json', colleague)).json();
  assert.equal(model.model.rooms[0].id, 'lamp-room');
  assert.equal(model.model.levels[0].id, 'loft');
  assert.equal((await visit(request, output+'scene.json', '')).status, 403);
  const layout = '/api/projects/'+projectId+'/review-layout/save';
  assert.equal((await post(request, layout, colleague, {})).status, 403);
  const retry = await post(request, '/api/homes/retry', colleague, {id:projectId,revisionId});
  assert.ok([403,404].includes(retry.status));

  success(await change('remove', {subject:'colleague'}));
  assert.equal((await visit(request, output+'scene.json', colleague)).status, 403);
  assert.equal((await scopedColleague('list_branches', {})).status, 401);
});
