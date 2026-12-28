import assert from 'node:assert/strict';
import test from 'node:test';
import {homeApp,origin} from './fixtures/home-app.mjs';

const path = '/auth/delete-account';
const signedIn = cookie => ({headers:{Cookie:cookie}});
const form = (confirmationToken, extra) => new URLSearchParams({
  confirmationToken,confirmationText:'DELETE MY ACCOUNT',decision:'delete',...extra,
});
const submit = (cookie,body,from=origin) => ({method:'POST',headers:{Origin:from,Cookie:cookie},body});

const postJson = (cookie,data) => ({method:'POST',headers:{Origin:origin,Cookie:cookie,'Content-Type':'application/json'},
  body:JSON.stringify(data)});

async function review(request,cookie) {
  const response = await request(path,signedIn(cookie));
  assert.equal(response.status,200);
  assert.match(response.headers.get('Cache-Control'),/no-store/);
  assert.match(response.headers.get('Content-Security-Policy'),/frame-ancestors 'none'/);
  const html = await response.text();
  assert.doesNotMatch(html,/<script/);
  const token = html.match(/name="confirmationToken" value="([^"]+)"/)?.[1];
  assert.ok(token);
  return {token,html};
}

test('account deletion requires a current directory session even with a legacy editor cookie',async t=>{
  const {request,env,login} = homeApp(t);
  env.SESSION_DIRECTORY = {idFromName:id=>id,get:()=>({getEditorSession:()=>({subject:'editor'})})};
  const legacy = '__Host-turnkey-editor='+'d'.repeat(64);
  for (const cookie of ['',legacy]) {
    const response = await request(path,signedIn(cookie));
    assert.equal(response.status,303);
    assert.equal(response.headers.get('Location'),'/auth/google?returnTo=%2Fauth%2Fdelete-account');
    assert.doesNotMatch(await (await request('/new',signedIn(cookie))).text(),/delete-account/);
    assert.equal((await request(path,submit(cookie,form('guess')))).status,403);
  }

  const owner = await login('owner');
  assert.match(await (await request('/new',signedIn(owner))).text(), /href="\/auth\/delete-account"/);
  assert.equal((await request('https://other.example'+path,signedIn(owner))).status,404);
  assert.equal((await request(path+'?subject=editor',signedIn(owner))).status,400);
  assert.equal((await request(path,{method:'DELETE',...signedIn(owner)})).status,403);
  assert.equal((await request(path,{method:'DELETE',headers:{Cookie:owner,Origin:origin}})).status,405);
  env.HOME_DIRECTORY.get = () => ({});
  assert.equal((await request(path,signedIn(owner))).status,503);
});

test('a migrated account session works under the former cookie name without overriding a current account',async t=>{
  const {request,login,directory} = homeApp(t);
  const migrated = (await login('old')).replace('__Host-turnkey-account=','__Host-turnkey-editor=');
  const current = await login('current');
  directory.setAccountDisplayName('old','Rowan');
  directory.setAccountDisplayName('current','Morgan');
  const {token,html} = await review(request,migrated);
  assert.match(html,/Rowan/);
  const both = migrated+'; '+current;
  const alternate = await review(request,both);
  assert.match(alternate.html,/Morgan/);
  assert.doesNotMatch(alternate.html,/Rowan/);
  assert.equal((await request(path,submit(both,form(token)))).status,403);
  assert.equal((await request(path,signedIn(migrated+'; __Host-turnkey-account=invalid'))).status,303);
  assert.equal((await request(path,submit(migrated,form(token)))).status,200);
  assert.equal(directory.accountDisplayName('old'),'');
  assert.equal(directory.accountDisplayName('current'),'Morgan');
});

test('a typed, same-origin, session-bound confirmation signs out only the selected account',async t=>{
  const {request,directory,login} = homeApp(t);
  const cookie = await login('reviewer'), other = await login('owner');
  directory.registerHome({id:'aspen',name:'Aspen',slug:'aspen',
    members:[{subject:'owner',role:'owner'},{subject:'reviewer',role:'editor'}]});
  directory.setAccountDisplayName('reviewer','Rowan <Reader>');
  const {token,html} = await review(request,cookie);
  assert.match(html,/Rowan &lt;Reader&gt;/);
  assert.match(html,/shared home/);
  assert.ok(directory.membership('reviewer','aspen'));
  const duplicate = form(token);
  duplicate.append('confirmationToken',token);
  for (const body of [form(token,{subject:'owner'}), form(token,{decision:'cancel'}), form(token,{confirmationText:'Delete'}),
      duplicate, form('x'.repeat(17000)), JSON.stringify(Object.fromEntries(form(token)))]) {
    assert.equal((await request(path,submit(cookie,body))).status,400);
  }
  for (const from of ['', 'null', 'https://other.example']) {
    assert.equal((await request(path,submit(cookie,form(token),from))).status,403);
  }
  assert.ok([403,409].includes((await request(path,submit(other,form(token)))).status));
  assert.ok(directory.membership('reviewer','aspen'));
  const deleted = await request(path,submit(cookie,form(token)));
  assert.equal(deleted.status,200);
  assert.match(await deleted.text(),/Account deleted/);
  assert.deepEqual(deleted.headers.getSetCookie().map(line=>line.split('=')[0]),['__Host-turnkey-account','__Host-turnkey-editor']);
  for (const line of deleted.headers.getSetCookie()) assert.match(line,/Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=0/);
  assert.equal(deleted.headers.get('Clear-Site-Data'),'"cache"');
  assert.equal((await request(path,submit(cookie,form(token)))).status,403);
  assert.equal((await request(path,signedIn(cookie))).status,303);
  assert.equal((await request(path,signedIn(other))).status,200);
  assert.ok(directory.membership('owner','aspen'));
  assert.ok(!directory.membership('reviewer','aspen'));
});

test('becoming the only owner invalidates an open form and archived homes still block deletion',async t=>{
  const {request,directory,login,env} = homeApp(t);
  const cookie = await login('owner');
  const {token} = await review(request,cookie);
  const {project} = await directory.changeHome('owner','create',{name:'Larch <Cottage>',slug:'larch',requestId:'first'});
  assert.ok(project);
  assert.equal((await request(path,submit(cookie,form(token)))).status,409);
  await directory.changeHome('owner','archive_home',{projectId:project.id});
  env.PUBLIC_POLICIES = {approved:false,contact:'private@example.test'};
  const blocked = await (await request(path,signedIn(cookie))).text();
  assert.match(blocked,/Larch &lt;Cottage&gt;/);
  assert.match(blocked,/\/larch, archived/);
  assert.match(blocked,/transfer ownership/);
  assert.doesNotMatch(blocked,/private@example.test|<form|confirmationToken/);
  env.PUBLIC_POLICIES = {approved:true,contact:'help@example.test'};
  assert.match(await (await request(path,signedIn(cookie))).text(), /mailto:help@example.test/);
});

test('a separate legacy issuer requires operator help and revoked editors cannot recreate account data',async t=>{
  const {request,directory,login,env} = homeApp(t);
  const cookie = await login('editor');
  const legacy = '__Host-turnkey-editor='+'d'.repeat(64);
  env.ORIGINAL_CONNECTOR = 'legacy';
  env.SESSION_DIRECTORY = {idFromName:id=>id,get:()=>({getEditorSession:()=>({subject:'editor'})})};
  env.DESIGN_REQUEST_PROJECTS = ['original'];
  directory.registerHome({id:'original',name:'Aspen',slug:'aspen',
    members:[{subject:'owner',role:'owner'},{subject:'editor',role:'editor'}]});
  const profile = () => request('/api/account/profile',postJson(legacy,{displayName:'Rowan'}));
  assert.equal((await profile()).status,200);
  assert.equal((await request('/new',signedIn(legacy))).status,200);
  const blocked = await (await request(path,signedIn(cookie))).text();
  assert.match(blocked,/separate sign-in service/);
  assert.doesNotMatch(blocked,/confirmationToken|<form|start a separate deletion/);
  directory.revoke('editor','original');
  const {token,html} = await review(request,cookie);
  assert.match(html,/separate legacy connections/);
  assert.equal((await request(path,submit(cookie,form(token)))).status,200);
  assert.equal((await profile()).status,403);
  assert.equal(directory.accountDisplayName('editor'),'');
  const create = await request('/api/homes',postJson(legacy,{name:'Birch',slug:'birch',requestId:'stale'}));
  assert.equal(create.status,403);
  assert.equal(directory.projectBySlug('birch'),null);
  for (const target of ['/new','/design-requests?projectId=original']) {
    const response = await request(target,signedIn(legacy));
    assert.equal(response.status,302);
    assert.equal(response.headers.get('Location'),'/auth/google?'+new URLSearchParams({returnTo:target}));
  }
});

test('a profile or creation request already in flight cannot restore a deleted account',async t=>{
  const {request,directory,login} = homeApp(t);
  for (const [method,route,payload] of [
    ['setAccountDisplayName','/api/account/profile',{displayName:'Late write'}],
    ['setAccountProfile','/api/account/profile',{icon:'fox'}],
    ['changeHome','/api/homes',{name:'Birch',slug:'birch',requestId:'late'}],
  ]) {
    const cookie = await login('reviewer');
    const {token} = await review(request,cookie);
    const write = directory[method].bind(directory);
    t.mock.method(directory,method,async (...args)=>{
      const deleted = await request(path,submit(cookie,form(token)));
      assert.equal(deleted.status,200);
      return write(...args);
    });
    const response = await request(route,postJson(cookie,payload));
    assert.equal(response.status,403);
  }
  assert.deepEqual(directory.accountProfile('reviewer'),{displayName:'',icon:''});
  assert.equal(directory.projectBySlug('birch'),null);
});
