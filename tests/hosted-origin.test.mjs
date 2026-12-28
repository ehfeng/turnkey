import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHostedWorker} from '../hosted/worker.mjs';

const site='https://app.example', sibling='https://other.app.example';
const cookie='__Host-turnkey-account='+ 'a'.repeat(64);
const navigation={'Sec-Fetch-Mode':'navigate','Sec-Fetch-Dest':'document'};
function fixture() {
  const calls=[];
  const record=req=>{ calls.push(new URL(req.url).pathname); return new Response('fixture'); };
  const env={IDENTITY_ORIGIN:site,PROJECT_ID:'harbor',SESSION_DIRECTORY:{
    idFromName:id=>id,get:()=>({fetch:record}),
  }};
  const app=createHostedWorker(record,{fetch:record});
  const send=(path,headers={},method='GET')=>app.fetch(new Request(site+path,{method,headers}),env);
  return {send,calls};
}

// No network or real credentials. Exercise the public entry point before
// routing, including endpoints handled by identity and compatibility services.
test('an untrusted sibling cannot reach a hosted handler, including legacy fallbacks and upgrades',async()=>{
  const {send,calls}=fixture();
  const paths=[
    '/edit','/auth/google','/auth/google/callback','/auth/reviewer/home','/oauth/authorize',
    '/oauth/account/authorize','/oauth/projects/harbor/authorize','/api/account/profile','/api/homes',
    '/api/sharing','/api/project-members','/app/workspace/design.html','/mcp','/api/mcp',
    '/api/v1/openapi.json','/api/projects/harbor/mcp','/api/projects/harbor/session','/api/projects/harbor/history',
    '/api/projects/harbor/source-previews/'+ 'b'.repeat(64)+'/index.html',
    '/api/projects/harbor/renovation','/api/projects/harbor/materials/first',
    '/api/projects/harbor/review/first/review.json','/api/projects/harbor/renovation/calendar/feed',
    '/api/projects/harbor/review-layout/main','/api/designs','/api/catalog','/api/future-route',
  ];
  const writePaths=['/auth/sign-out','/auth/delete-account','/api/editor/sign-in','/api/editor/sign-out',
    '/oauth/register','/oauth/token','/oauth/revoke','/oauth/account/token','/api/viewer-performance',
    '/api/v1/apply_project_edits','/api/homes/select','/api/projects/harbor/render-view/a','/api/projects/harbor/edits','/api/rooms'];
  for (const headers of [
    {Origin:sibling},{Origin:'https://preview.app.example'},{Origin:'https://app.example:444'},
    {Origin:'null'},{Origin:'https://app.example.invalid'},{Origin:site+', '+sibling},
    {'Sec-Fetch-Site':'same-site'},{Referer:sibling+'/app'},{'Sec-Fetch-Site':'same-site',Origin:site},
    {Origin:sibling,'Sec-Fetch-Site':'same-origin'},{'Sec-Fetch-Site':'cross-site'},
  ]) {
    for (const [method,targets] of [['GET',paths],['POST',writePaths],['OPTIONS',['/api/homes']],['HEAD',['/api/mcp']]]) {
      for (const path of targets) {
        const r=await send(path,{Cookie:cookie,...headers},method);
        assert.equal(r.status,403,method+' '+path+' '+JSON.stringify(headers));
        assert.match(r.headers.get('Cache-Control'),/no-store/);
        assert.equal(r.headers.has('Set-Cookie'),false);
        assert.equal(r.headers.has('Access-Control-Allow-Origin'),false);
      }
    }
  }
  for (const path of ['/api/rooms/ws','/api/projects/harbor/presence','/api/projects/harbor/branches/main/subscribe']) {
    for (const headers of [{Origin:sibling},{'Sec-Fetch-Site':'same-site'},{Cookie:cookie}])
      assert.equal((await send(path,{Upgrade:'websocket',...headers})).status,403);
  }
  assert.deepEqual(calls,[]);
});

test('navigation is limited to pages, and browser mutations require exact positive evidence', async()=>{
  const {send,calls}=fixture();
  for (const path of ['/api/project-export','/api/projects/harbor/session','/mcp','/auth/reviewer/home','/oauth/token']) {
    assert.equal((await send(path,{...navigation,'Sec-Fetch-Site':'same-site'})).status,403);
  }
  for (const headers of [{Cookie:cookie},{'Sec-Fetch-Site':'none'}, {Referer:site+'/'}, {Origin:site,Referer:sibling+'/'}])
    assert.equal((await send('/api/unmapped',headers,'POST')).status,403);
  assert.deepEqual(calls,[]);
  for(const path of ['/oauth/authorize','/edit']) {
    const r=await send(path,{...navigation,Referer:'https://chat.example/', 'Sec-Fetch-Site':'cross-site'});
    assert.equal(r.status,200);
    assert.equal((await send(path,{...navigation,'Sec-Fetch-Dest':'iframe','Sec-Fetch-Site':'same-site'})).status,403);
  }
  assert.equal((await send('/api/editor/sign-out',{Origin:site,Cookie:cookie,'Sec-Fetch-Site':'same-origin'},'POST')).status,200);
  for (const path of ['/api/mcp','/oauth/token','/oauth/register','/oauth/revoke'])
    assert.equal((await send(path,{Authorization:'Bearer synthetic'},'POST')).status,200);
});

test('only the legacy sign-in form may return from the configured Google provider',async()=>{
  const {send,calls}=fixture();
  const form={...navigation,'Content-Type':'application/x-www-form-urlencoded','Sec-Fetch-Site':'cross-site'};
  const url='/api/editor/sign-in', Origin='https://accounts.google.com';
  for(const headers of [{...form,Origin:sibling},{...form,Origin,'Sec-Fetch-Site':'same-site'},
      {...form,Origin,Upgrade:'websocket'},{...form,Origin,'Content-Type':'application/json'},
      {...form,Origin:'null',Referer:sibling+'/'}])
    assert.equal((await send(url,headers,'POST')).status,403);
  assert.equal((await send('/api/editor/sign-out',{...form,Origin},'POST')).status,403);
  assert.deepEqual(calls,[]);
  assert.equal((await send(url,{...form,Origin},'POST')).status,200);
  assert.equal((await send(url,{...form,Origin:'null'},'POST')).status,200);
});

test('external account and project links allow document redirects without allowing sibling reads',async()=>{
  const {rejectHostedRequest}=await import('../server/hosted-request.mjs');
  const {routeProjectRequest}=await import('../server/project-coordinator.mjs');
  const cross={...navigation,'Sec-Fetch-Site':'cross-site',Referer:'https://chat.example/',Cookie:cookie};
  const app={application:true};
  const link=(path,headers=cross)=>new Request(site+path,{headers});
  const digest='a'.repeat(64);
  const docs=['/api/projects/harbor/source-previews/'+digest+'/index.html'];
  const published='/api/public/harbor/preview/'+digest+'/index.html';
  for (const path of ['/oauth/account/authorize','/auth/reviewer','/auth/google',
    '/auth/google/callback','/auth/confirm-home-deletion',published,...docs]) {
    assert.equal(rejectHostedRequest(link(path),app),null,path);
    for(const overrides of [{'Sec-Fetch-Mode':'cors'},{'Sec-Fetch-Dest':'iframe'},
      {Origin:sibling},{Upgrade:'websocket'}])
      assert.equal(rejectHostedRequest(link(path,{...cross,...overrides}),app)?.status,403,path);
  }
  for (const path of ['/auth/reviewer','/auth/google','/auth/google?returnTo=/edit','/auth/confirm-home-deletion','/edit','/future','/forks/app.example/disconnect',published,...docs])
    assert.equal(rejectHostedRequest(link(path,{...cross,'Sec-Fetch-Site':'same-site'}),app)?.status,403,path);
  const chooser='/forks/fork.app.example';
  const fromFork={...navigation,'Sec-Fetch-Site':'same-site',Referer:sibling+'/'};
  for(const path of [chooser,'/auth/google?returnTo='+encodeURIComponent(chooser)])
    assert.equal(rejectHostedRequest(link(path,fromFork),app),null);
  assert.equal(rejectHostedRequest(link('/edit',{...navigation,Referer:sibling+'/'}),app)?.status,403);
  const calls=[];
  const projects={idFromName:id=>id,get:id=>({fetch(){calls.push(id);return new Response()}})};
  for(const path of docs) {
    assert.equal((await routeProjectRequest(link(path),projects)).status,200);
    assert.equal((await routeProjectRequest(link(path,{...cross,'Sec-Fetch-Site':'same-site'}),projects)).status,403);
  }
  assert.deepEqual(calls,['harbor']);
});

test('only anonymous public renderer files can be fetched by the opaque sandbox',async()=>{
  const {rejectHostedRequest}=await import('../server/hosted-request.mjs');
  const base=site+'/api/public/harbor/preview/'+'c'.repeat(64)+'/';
  const sandbox={Origin:'null','Sec-Fetch-Site':'cross-site'};
  const status=(file,headers={},method='GET')=>rejectHostedRequest(
    new Request(base+file,{method,headers:{...sandbox,...headers}}),{application:true})?.status;
  for (const file of ['viewer.css','viewer.js','scene.json','blobs/'+'d'.repeat(64)]) {
    assert.equal(status(file),undefined);
    for(const headers of [{Cookie:cookie},{Authorization:'Bearer demo'},{Origin:sibling},
      {'Sec-Fetch-Site':'same-site'},{Referer:sibling+'/'},{Upgrade:'websocket'}]) assert.equal(status(file,headers),403);
    assert.equal(status(file,{},'POST'),403);
  }
  assert.equal(status('index.html'),403);
  assert.equal(status('other.json'),403);
});
