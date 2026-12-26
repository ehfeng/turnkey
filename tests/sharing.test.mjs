import test from 'node:test';
import assert from 'node:assert/strict';
import {homeApp,connectRpc,origin} from './fixtures/home-app.mjs';
import {pngBase64,setupArguments} from './fixtures/native-home.mjs';
import {normalizeSavedView} from '../shared/saved-view.mjs';

async function sharedStudio(t) {
  const app=homeApp(t,sub=>({sub,email:sub+'@example.org',email_verified:true}));
  const {request,env,login,settle,directory}=app;
  const messages=[];
  // https://developers.cloudflare.com/email-service/api/send-emails/workers-api/
  env.EMAIL={async send(message){messages.push(message);return {messageId:'test-'+messages.length};}};
  env.SHARE_EMAIL_FROM='share@example.org';
  const owner=await login('owner'), guest=await login('guest');
  const {project:{id:projectId}}=await directory.changeHome('owner','create',{name:'Iris Cottage',slug:'iris',requestId:'iris'});
  const rpc=await connectRpc(request,owner);
  async function call(name,args){
    const response=await rpc('tools/call',{name,arguments:{projectId,...args}});
    const {result}=await response.json();
    await settle();
    return result.structuredContent;
  }
  const image=await call('upload_project_image',{imageBase64:pngBase64});
  const {revisionId}=await call('initialize_project',setupArguments(image.id,{roomId:'atrium',levelId:'garden'}));
  assert.ok(revisionId);
  const api=async (action,input={},cookie=owner)=>request('/api/sharing',{method:'POST',
    headers:{Cookie:cookie,Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({action,projectId,...input})});
  const open=(path,cookie)=>request(path,{headers:cookie?{Cookie:cookie}:{}});
  const form=(path,cookie,fields,from=origin)=>request(path,{method:'POST',
    headers:{Cookie:cookie,Origin:from},body:new URLSearchParams(fields)});
  return {...app,owner,guest,projectId,revisionId,api,open,form,call,messages};
}

const pose={position:[7,3,-5],target:[2,1,-1],zoom:1.5};
test('a private link survives sign-in and repeated requests, returning to the approved camera', async t=>{
  const {guest,owner,api,open,form,directory,projectId,revisionId,messages}=await sharedStudio(t);
  const view={revisionId,scope:'room/atrium',view:'3d',pose};
  const {shareId}=await (await api('create',{view})).json();
  assert.ok(shareId);
  const path='/s/'+shareId;
  const page=await open(path);
  assert.match(page.headers.get('Cache-Control'),/no-store/);
  const html=await page.text();
  assert.ok(html.includes('returnTo='+encodeURIComponent(path)));
  assert.doesNotMatch(html,/Iris Cottage|atrium|og:image/);
  assert.match(await (await open(path,guest)).text(),/Request access/);
  const data={action:'request',note:'Please check the cabinet.'};
  assert.equal((await form(path,guest,data,'https://external.example')).status,403);
  await Promise.all([form(path,guest,data),form(path,guest,data)]);
  assert.match(await (await open(path,guest)).text(),/Request pending/);
  await directory.alarm();
  assert.equal(messages.length,1);
  assert.match(messages[0].text,/guest@example.org.*Iris Cottage/);
  const {requests:[{requestId}]}=await (await api('list')).json();
  const ownerLink=messages[0].text.split('\n').at(-1);
  const review=await open(ownerLink,owner);
  assert.equal(new URL(review.headers.get('Location'),origin).searchParams.get('request'),requestId);
  const decision={requestId,decision:'approve',role:'contributor'};
  assert.equal((await api('decide',decision,guest)).status,404);
  assert.equal((await api('decide',decision)).status,200);
  await directory.alarm();
  assert.equal(messages.length,2);
  const granted=await open(messages[1].text.split('\n').at(-1),guest);
  const url=new URL(granted.headers.get('Location'),origin);
  assert.equal(url.pathname,'/iris');
  assert.equal(url.searchParams.get('revision'),revisionId);
  assert.equal(url.searchParams.get('scope'),'room/atrium');
  assert.deepEqual(JSON.parse(new URLSearchParams(url.hash.slice(1)).get('saved')),view);
  assert.equal(directory.membership('guest',projectId).role,'contributor');
  assert.equal((await api('remove',{subject:'guest'})).status,200);
  assert.equal((await open(url,guest)).status,404);
  assert.match(await (await open(path,guest)).text(),/Request access/);
});

test('private invites require an explicit acceptance and revoked public images stop loading',async t=>{
  const {guest,api,open,form,login,revisionId,projectId,directory,messages}=await sharedStudio(t);
  const view={revisionId,scope:'level/garden',pose,walkthrough:true};
  const {shareId}=await (await api('create',{view})).json();
  const path='/s/'+shareId;
  const input={email:'guest@example.org',role:'reviewer',shareId};
  assert.equal((await api('invite',input)).status,200);
  await directory.alarm();
  assert.equal(messages.length,1);
  assert.match(await (await open(path,guest)).text(),/Accept invitation/);
  assert.equal(directory.membership('guest',projectId),null);
  await api('cancel',{email:input.email});
  assert.equal((await form(path,guest,{action:'accept'})).status,400);
  assert.equal(directory.membership('guest',projectId),null);
  await api('invite',input);
  assert.equal((await form(path,guest,{action:'accept'})).status,303);
  const granted=new URL((await open(path,guest)).headers.get('Location'),origin);
  assert.deepEqual(JSON.parse(new URLSearchParams(granted.hash.slice(1)).get('walkthrough')),[7,3,-5,2,1,-1,1.5]);
  const visitor=await login('visitor');
  await form(path,visitor,{action:'request'});
  const {requests:[{requestId}]}=await (await api('list')).json();
  await api('decide',{requestId,decision:'decline'});
  assert.match(await (await open(path,visitor)).text(),/Request declined/);
  assert.equal(directory.membership('visitor',projectId),null);
  const image='data:image/jpeg;base64,/9j/2Q==';
  const {publicId}=await (await api('publish',{shareId,image})).json();
  const shared='/s/'+publicId;
  const body=await (await open(shared)).text();
  assert.ok(body.includes('property="og:image" content="'+origin+shared+'/view.jpg"'));
  assert.doesNotMatch(body,/Iris Cottage|garden|projectId|review-model/);
  const jpeg=await open(shared+'/view.jpg');
  assert.equal(jpeg.headers.get('Content-Type'),'image/jpeg');
  assert.deepEqual([...new Uint8Array(await jpeg.arrayBuffer())],[255,216,255,217]);
  assert.equal((await open(path+'/view.jpg',guest)).status,404);
  await api('unpublish',{shareId});
  for (const suffix of ['','/view.jpg']) assert.equal((await open(shared+suffix)).status,404);
});

test('saved sheets retain their crop and reject invalid scopes and non-finite cameras',()=>{
  const sheet={scope:'room/atrium',mode:'plan',boxes:[{id:'garden',box:[0,10,300,220]}]};
  const view={revisionId:'first',scope:sheet.scope,view:'plan',sheet};
  assert.deepEqual(normalizeSavedView(view),view);
  for (const extra of [{scope:'room/a/b'},{pose},{view:'3d'},{sheet:{boxes:[{id:'garden',box:[0,0,-1,1]}]}}])
    assert.equal(normalizeSavedView({...view,...extra}),null);
  assert.equal(normalizeSavedView({revisionId:'r',pose:{...pose,zoom:Infinity}}),null);
});

test('a forwarded link reopens the original camera after approval in the hosted viewer', {
  skip:!process.env.PLAYWRIGHT_MODULE,timeout:60000,
},async t=>{
  const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
  const {build}=await import('vite');
  const {readFile}=await import('node:fs/promises');
  const {createAppAssets}=await import('../hosted/worker-app-assets.mjs');
  const {owner,guest,request,open,revisionId,env,directory,messages}=await sharedStudio(t);
  const [bundle]=await build({configFile:false,envFile:false,publicDir:false,logLevel:'silent',
    build:{write:false,lib:{entry:'hosted/browser.mjs',formats:['es'],fileName:()=>'house-review.js'}}});
  const assets={};
  function asset(name,bytes) {
    assets['/app/'+name]={body:bytes.toString('base64'),size:bytes.length,etag:'test'};
  }
  for (const part of bundle.output) asset(part.fileName,Buffer.from(part.code));
  asset('house.css',Buffer.concat(await Promise.all(['browser','browser-share'].map(name=>readFile('hosted/'+name+'.css')))));
  asset('brand.css',await readFile('preview/brand.css'));
  env.APP_ASSETS=createAppAssets(assets);
  const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(()=>browser.close());
  const views=[],errors=[];
  async function client(cookie){
    const page=await browser.newPage({viewport:{width:1024,height:720},reducedMotion:'reduce'});
    page.setDefaultTimeout(6000);
    page.on('pageerror',e=>errors.push(e.message));
    await page.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.copied=text;}}}));
    await page.route('**/*',async route=>{
      const req=route.request(),url=new URL(req.url());
      if (url.origin!==origin) return route.abort();
      if (url.pathname==='/api/sharing' && req.postDataJSON().action==='create') views.push(req.postDataJSON().view);
      const headers={...await req.allHeaders(),cookie};
      let response=await request(url,{method:req.method(),headers,body:req.postDataBuffer() ?? undefined});
      if (response.status===303 && req.method()==='POST') response=await open(response.headers.get('Location'),cookie);
      await route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:Buffer.from(await response.arrayBuffer())});
    });
    return page;
  }
  const host=await client(owner), visitor=await client(guest);
  const share=async page=>{
    await page.locator('#share-view').click();
    await page.getByRole('button',{name:'Copy link',exact:true}).click();
    await page.waitForFunction(()=>window.copied);
    return page.evaluate(()=>window.copied);
  };
  await host.goto(origin+'/iris?scope=room%2Fatrium&revision='+revisionId);
  await host.locator('#share-view').waitFor();
  const canvas=host.locator('#review-stage > canvas');
  await canvas.press('ArrowLeft');
  const link=await share(host);
  assert.equal(views[0].scope,'room/atrium');
  await visitor.goto(link);
  await visitor.getByRole('textbox').fill('Please share the floor plan.');
  await visitor.getByRole('button',{name:'Request access'}).click();
  await visitor.getByRole('heading',{name:'Request pending'}).waitFor();
  await directory.alarm();
  async function follow(page,cookie) {
    const url=messages.at(-1).text.split('\n').at(-1);
    const response=await open(url,cookie);
    assert.equal(response.status,303);
    await page.goto(new URL(response.headers.get('Location'),origin).href);
  }
  await follow(host,owner);
  await host.getByRole('button',{name:'Approve'}).click();
  await host.getByText('Access granted.',{exact:true}).waitFor();
  await directory.alarm();
  await follow(visitor,guest);
  await share(visitor);
  assert.equal(views[1].revisionId,revisionId);
  assert.equal(views[1].scope,views[0].scope);
  for(const k of ['position','target']) for(let i=0;i<3;i++)
    assert.ok(Math.abs(views[1].pose[k][i]-views[0].pose[k][i])<1e-6);
  assert.equal(views[1].pose.zoom,views[0].pose.zoom);
  await host.getByLabel('Link access').selectOption('anyone');
  await host.getByRole('button',{name:'Create public link'}).click();
  await host.waitForFunction(()=>window.copied);
  const still=await host.evaluate(()=>window.copied);
  assert.notEqual(still,link);
  await visitor.goto(still);
  await visitor.locator('.shared-snapshot img').evaluate(img=>img.decode());
  assert.deepEqual(await visitor.locator('.shared-snapshot img').evaluate(img=>[img.naturalWidth,img.naturalHeight]),[1200,630]);
  await host.goto(origin+'/iris?scope=level%2Fgarden&view=plan&revision='+revisionId);
  const planLink=await share(host);
  const plan=views.at(-1);
  assert.equal(plan.view,'plan');
  assert.ok(plan.sheet.boxes.length);
  const reopened=await open(planLink,guest);
  await visitor.goto(new URL(reopened.headers.get('Location'),origin).href);
  await share(visitor);
  assert.deepEqual(views.at(-1).sheet,plan.sheet);
  await host.getByLabel('Link access').selectOption('anyone');
  await host.getByRole('button',{name:'Create public link'}).click();
  await host.waitForFunction(link=>window.copied!==link,planLink);
  await visitor.goto(await host.evaluate(()=>window.copied));
  await visitor.locator('.shared-snapshot img').evaluate(img=>img.decode());
  assert.deepEqual(errors,[]);
});
