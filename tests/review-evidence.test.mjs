import assert from 'node:assert/strict';
import test from 'node:test';
import {createServer} from 'node:http';
import {fileURLToPath} from 'node:url';
import {gzipSync} from 'node:zlib';
import {BoxGeometry, Group, Mesh, MeshBasicMaterial} from 'three';
import {build} from 'vite';
import {reviewReferenceModels, reviewScopeMatch} from '../preview/review-evidence.mjs';
import {historicalReviewLocation, reviewLocation} from '../preview/review-location.mjs';

const rooms=[{id:'workshop',levelId:'ground'},{id:'loft',levelId:'roof'}];
test('a historical link keeps the host route and project but leaves the previous revision and review session',()=>{
  const original=new URL('https://viewer.example/embed/house?projectId=fixture&site=north&branch=one&checkpoint=first&revision=old&scope=room/other&view=plan#room=qa&token=invite');
  for(const key of ['room','projectRevision','designVersion','version','projectBranch','designBranch','projectCheckpoint','designCheckpoint','projectMergePlan','compare','compareTo','side','camera','previews','history','token','sessionId'])
    original.searchParams.set(key,'stale');
  const next=historicalReviewLocation(original,'v2:roof','level/roof');
  assert.equal(next.pathname,'/embed/house');
  assert.deepEqual(Object.fromEntries(next.searchParams),{projectId:'fixture',site:'north',scope:'level/roof',revision:'v2:roof'});
  assert.equal(next.hash,'');
  const onRoot=historicalReviewLocation('https://viewer.example/','v2','house');
  assert.equal(onRoot.pathname,'/');
  assert.deepEqual(Object.fromEntries(onRoot.searchParams),{scope:'house',revision:'v2'});
  const sameRevision=reviewLocation(original,new URLSearchParams({scope:'house'}),'old');
  assert.equal(sameRevision.hash,original.hash);
  assert.equal(sameRevision.searchParams.get('branch'),'one');
});
test('review evidence belongs to the selected floor, room and wall',()=>{
  assert.ok(reviewScopeMatch('level/ground','room/workshop',rooms));
  assert.ok(reviewScopeMatch('wall/workshop/W1','room/workshop',rooms));
  assert.equal(reviewScopeMatch('level/roof','room/workshop',rooms),false);
  const rows=['room/workshop','level/ground','level/roof'].map(scope=>({scope,id:'before'}));
  assert.deepEqual(reviewReferenceModels(rows,'house','before'),rows.slice(1));
  assert.deepEqual(reviewReferenceModels(rows,'room/workshop','before'),rows.slice(0,1));
  assert.deepEqual(reviewReferenceModels(rows,'wall/workshop/W1','before'),[]);
});
async function reviewScript(entry,name) {
  const bundled=await build({configFile:false,logLevel:'silent',build:{write:false,lib:{
    entry:fileURLToPath(new URL('../preview/'+entry+'.mjs',import.meta.url)),name,formats:['iife']}}});
  return bundled[0].output.find(x=>x.type==='chunk').code;
}
async function reviewEvidencePreview(t, pageOptions) {
  const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
  const script=await reviewScript('review-evidence','ReviewEvidence');
  const file='a'.repeat(64)+'.json.gz',pic='b'.repeat(64)+'.png',study='c'.repeat(64)+'.png';
  const group=new Group();group.add(new Mesh(new BoxGeometry(1,1,1),new MeshBasicMaterial()));
  const revision='survey-week-15',scope='room/workshop';
  const manifest={sourceRevision:revision,schemaVersion:1,
    images:[
      {scope,kind:'original',title:'Original workshop',caption:'Workshop before the desk and roof were changed.',file:pic},
      {scope,kind:'study',title:'Workshop lighting study',caption:'An archived study of light over the workbench.',file:study},
    ],
    panoramas:[{scope,title:'Workshop panorama',views:[{title:'Study',file:pic}]}],
    models:[{scope,id:'before',title:'Before renovation',file,plan:pic,bounds:[50,60,200,300]}],
    history:[{title:'Workshop enlarged',scopes:[scope],date:'2026-11-11',revision:'git:'+revision}]};
  const fixtureImage=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+cHZsAAAAASUVORK5CYII=','base64');
  const data=new Map([['/client.js',['text/javascript; charset=utf-8',script]],['/collection.json',['application/json',JSON.stringify(manifest)]],
    ['/'+file,['application/octet-stream',gzipSync(JSON.stringify(group.toJSON()))]],
    ['/'+pic,['image/png',fixtureImage]],['/'+study,['image/png',fixtureImage]]]);
  const pose={position:[7,6,5],target:[1,2,3],zoom:1.8};
  data.set('/api/projects/fixture/branches',['application/json',JSON.stringify({branches:[
    {name:'main',headRevisionId:'new-main',comparison:{createdAt:'2026-05-03',roomIds:['loft']}},
    {name:'Archive',headRevisionId:'archive',completeness:'source-only',comparison:{createdAt:'2026-05-02',roomIds:['workshop']}},
    {name:'Blue wood',headRevisionId:'blue-point',comparison:{createdAt:'2026-05-01',roomIds:['workshop']}}]})]);
  data.set('/api/projects/fixture/history',['application/json',JSON.stringify({revisions:[
    {id:'blue-point',message:'Changed workshop desk',summaries:[{roomId:'workshop',text:'Desk'}]},
    {id:'git:checked',message:'Reviewed workshop roof',summaries:[{roomId:'workshop'}]},
    {id:'unrendered',completeness:'source-only',message:'Unrendered room',summaries:[{roomId:'workshop'}]}],nextCursor:null})]);
  for(const id of ['current-point','blue-point']){
    data.set('/api/projects/fixture/revisions/'+id,['application/json',JSON.stringify({id,state:{source:{build:{viewerUrl:'/source/'+id}}}})]);
    data.set('/source/'+id,['text/html',`<script>
      parent.postMessage({type:'turnkey.compare.camera',ready:true,pose:{position:[0,0,1],target:[0,0,0],zoom:1}},'*');
      onmessage=e=>{if(e.data?.type==='turnkey.compare.setCamera')document.body.dataset.received=JSON.stringify(e.data.pose);};
    </script>`]);
  }
  const server=createServer((req,res)=>{
    const item=data.get(new URL(req.url,'http://localhost').pathname);
    res.setHeader('Content-Type',item?.[0]||'text/html; charset=utf-8');
    res.end(item?.[1]||`<meta name="viewport" content="width=device-width, initial-scale=1">
      <style>body{margin:0}main{position:relative;height:100dvh;overflow:hidden}</style>
      <main><section class="tk-review-sheet"><svg data-level-id="ground" viewBox="10 20 300 400"></svg></section></main>
      <script src="/client.js"></script><script>const host=document.querySelector('main');
      const pose=${JSON.stringify(pose)}; const stage={readPose:()=>pose,applyPose(p){window.applied=p;},setReviewReference(o){window.reference=o?.children.length??0;}};
      window.ready=ReviewEvidence.mountReviewEvidence({host,stage,state:{model:{rooms:[{id:'workshop',levelId:'ground'}]}},projectId:'fixture',params:new URLSearchParams('scope=room/workshop&previews=on'),revisionId:'current-point',manifestUrl:'/collection.json'});</script>`);
  });
  t.after(()=>server.close());
  await new Promise((ok,fail)=>server.once('error',fail).listen(0,'127.0.0.1',ok));
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE,headless:true,
    args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(()=>browser.close());
  const page=await browser.newPage(pageOptions);
  page.setDefaultTimeout(10000);
  await page.goto('http://127.0.0.1:'+server.address().port+'/projects/house/view?tenant=fixture&branch=main&checkpoint=latest&view=plan#room=qa&token=invite');
  return {page,pose,revision,scope};
}

test('a read-only embedded pair can switch synchronized previews without a photo collection', {skip:!process.env.PLAYWRIGHT_MODULE}, async t=>{
  const {page,pose}=await reviewEvidencePreview(t,{viewport:{width:375,height:640}});
  const camera={...pose,zoom:2.5};
  await page.route('**/api/projects/fixture/branches*',route=>route.fulfill({status:403}));
  await page.addScriptTag({content:await reviewScript('house-review','HouseReview')});
  await page.evaluate(async camera=>{
    (await window.ready).dispose();
    host.replaceChildren();
    const params=new URLSearchParams({room:'workshop',revision:'current-point',compareTo:'blue-point',side:'b',camera:JSON.stringify(camera)});
    const state={model:{schemaVersion:1,levels:[{id:'ground',name:'Ground floor',elevationMm:0}],
      rooms:[{id:'workshop',name:'Workshop',levelId:'ground',polygonMm:[[0,0],[4500,0],[4500,3300],[0,3300]]}],
      walls:[],openings:[]},design:{schemaVersion:1,geometryRevision:'saved',instances:[]}};
    const tools=document.createElement('nav');
    host.before(tools);
    window.ready=HouseReview.mountHouseReview({host,tools,state,projectId:'fixture',params,revisionId:'current-point'});
    await window.ready;
  },camera);
  const flip=page.locator('.tk-comparison-switch');
  const active=page.locator('.comparison-card:not([inert])');
  const body=i=>page.locator('iframe').nth(i).contentFrame().locator('body[data-received]');
  await flip.waitFor();
  await active.getByRole('link',{name:'Open revision blue-point'}).waitFor();
  await body(1).waitFor();
  assert.deepEqual(JSON.parse(await body(1).getAttribute('data-received')),camera);
  await page.keyboard.press('Space');
  await active.getByRole('link',{name:'Open revision current-poin'}).waitFor();
  await body(0).waitFor();
  assert.deepEqual(JSON.parse(await body(0).getAttribute('data-received')),camera);
  assert.equal(await page.locator('#compare-room').inputValue(),'workshop');
  await page.keyboard.press('Space');
  await active.getByRole('link',{name:'Open revision blue-point'}).waitFor();
  await body(1).evaluate((_,pose)=>parent.postMessage({type:'turnkey.compare.camera',pose},'*'),pose);
  await flip.click();
  await body(0).waitFor();
  assert.deepEqual(JSON.parse(await body(0).getAttribute('data-received')),pose);
  assert.equal(await page.locator('.tk-review-versions').evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  await page.evaluate(async()=>(await window.ready).dispose());
  assert.equal(await page.locator('.tk-review-versions').count(),0);
});

test('room evidence and plans select exact historical assets without replacing the current camera', {skip:!process.env.PLAYWRIGHT_MODULE}, async t=>{
  const {page,pose,revision,scope}=await reviewEvidencePreview(t);
  async function expectProjectLink(label,revisionId){
    const url=new URL(await page.getByRole('link',{name:label}).getAttribute('href'));
    assert.equal(url.pathname,'/projects/house/view');
    assert.deepEqual(Object.fromEntries(url.searchParams),{tenant:'fixture',scope,revision:revisionId});
    assert.equal(url.hash,'');
  }
  await page.getByAltText('Original workshop').waitFor();
  const compare=page.getByRole('button',{name:'Compare',exact:true});
  await compare.click();
  await page.getByLabel('Compare design').selectOption('before');
  await page.waitForFunction(()=>window.reference>0);
  await page.getByRole('button',{name:'Exit comparison'}).click();
  await page.waitForFunction(()=>window.reference===0);
  await page.getByRole('button',{name:'Compare side by side'}).click();
  await expectProjectLink('Open revision current-poin','current-point');
  assert.equal(await page.getByLabel('Option 2').inputValue(),'Blue wood');
  assert.equal(await page.locator('select optgroup[label="History only"] option[value="Archive"]').count(),2);
  const candidate=page.frameLocator('iframe[title="Design preview for Blue wood"]');
  await candidate.locator('body[data-received]').waitFor();
  await expectProjectLink('Open revision blue-point','blue-point');
  assert.deepEqual(JSON.parse(await candidate.locator('body').getAttribute('data-received')),pose);
  await page.getByRole('button',{name:'Close',exact:true}).click();
  await page.waitForFunction(()=>window.applied);
  assert.deepEqual(await page.evaluate(()=>window.applied),pose);
  await page.getByRole('button',{name:'Changes in this view'}).click();
  await page.getByRole('link',{name:'Changed workshop desk'}).waitFor();
  await expectProjectLink('Workshop enlarged','git:'+revision);
  await expectProjectLink('Reviewed workshop roof','git:checked');
  assert.equal(await page.getByRole('link',{name:'Unrendered room'}).count(),0);
  await page.evaluate(async()=>{(await window.ready).refresh(new URLSearchParams('scope=room/workshop&view=plan&compare=before'));});
  assert.equal(await page.locator('.tk-reference-image').getAttribute('x'),'50');
  assert.equal(await page.locator('svg').getAttribute('viewBox'),'10 20 300 400');
  await page.evaluate(async()=>(await window.ready).dispose());
  assert.equal(await page.locator('[data-review-reference-sheet]').count(),0);
  await page.route('**/api/projects/fixture/**',route=>route.fulfill({status:403,body:'Sign in'}));
  await page.reload();
  await page.getByAltText('Original workshop').waitFor();
  await page.getByRole('button',{name:'Changes in this view'}).click();
  await page.getByRole('link',{name:'Workshop enlarged'}).waitFor();
  assert.equal(await page.getByRole('link',{name:'Changed workshop desk'}).count(),0);
  await compare.click();
  await page.getByRole('button',{name:'Compare side by side'}).click();
  await page.getByText('Sign in to compare project branches.').waitFor();
  assert.equal(await page.locator('dialog[open]').count(),0);
});

test('visual review fits a phone and preserves keyboard focus through evidence interactions', {skip:!process.env.PLAYWRIGHT_MODULE}, async t=>{
  const viewport={width:375,height:640};
  const {page}=await reviewEvidencePreview(t,{viewport});
  const panel=page.locator('.tk-review-evidence');
  const compare=page.getByRole('button',{name:'Compare',exact:true});
  const photos=page.getByRole('button',{name:'Photos & previews'});
  const picker=page.getByLabel('Jump to preview');
  const focused=page.locator(':focus');
  await page.getByAltText('Original workshop').waitFor();
  const bounds=await panel.boundingBox();
  assert.ok(bounds.x>=0 && bounds.x+bounds.width<=viewport.width);
  assert.ok(bounds.y>=0 && bounds.y+bounds.height<=viewport.height);

  await compare.focus();
  await compare.press('Enter');
  await picker.waitFor({state:'hidden'});
  assert.equal(await compare.and(focused).count(),1);
  await photos.focus();
  await photos.press('Enter');
  await picker.waitFor();
  assert.equal(await photos.and(focused).count(),1);
  await picker.focus();
  await picker.selectOption({label:'Workshop lighting study'});
  await page.getByAltText('Workshop lighting study').waitFor();
  assert.equal(await picker.and(focused).count(),1);
  await picker.press('Escape');
  assert.equal(await panel.locator('summary kbd').isVisible(),true,'Escape in a native selector leaves the panel alone');

  const enlarge=page.getByRole('button',{name:'Enlarge photo'});
  await enlarge.focus();
  await enlarge.press('Enter');
  const photoDialog=page.getByRole('dialog',{name:'Workshop lighting study'});
  const close=photoDialog.getByRole('button',{name:'Close',exact:true});
  await close.locator('kbd').waitFor();
  assert.equal(await panel.locator('summary kbd').isVisible(),false,'the modal owns Escape');
  await page.keyboard.press('Escape');
  await photoDialog.waitFor({state:'hidden'});
  assert.equal(await enlarge.and(focused).count(),1);
  await enlarge.press('Enter');
  await close.waitFor();
  assert.equal(await close.locator('kbd').isVisible(),false,'the photo close command was learned');
  await close.click();
  assert.equal(await panel.locator('summary kbd').isVisible(),true,'Escape in the photo does not teach closing the panel');

  await page.getByRole('button',{name:'Workshop panorama'}).click();
  const panorama=page.locator('.tk-panorama-view');
  await panorama.locator('kbd').waitFor();
  await page.locator('.tk-evidence-panorama output').waitFor({state:'hidden'});
  await panorama.locator('canvas').press('Shift+ArrowRight');
  assert.equal(await panorama.locator('kbd').isVisible(),true,'modified arrows leave the panorama alone');
  await panorama.locator('canvas').press('ArrowRight');
  await panorama.locator('kbd').waitFor({state:'hidden'});
  await page.getByRole('button',{name:'Back to photos'}).click();

  await compare.click();
  const comparison=page.getByLabel('Compare design');
  await comparison.selectOption('before');
  await page.waitForFunction(()=>window.reference>0);
  const exit=page.getByRole('button',{name:'Exit comparison'});
  await exit.focus();
  await exit.press('Enter');
  await exit.waitFor({state:'hidden'});
  assert.equal(await comparison.and(focused).count(),1);

  const failFirstRequest=Promise.withResolvers();
  t.after(()=>failFirstRequest.resolve());
  let requests=0;
  await page.route(url=>url.pathname==='/api/projects/fixture/history',async route=>{
    if(++requests===1){
      await failFirstRequest.promise;
      return route.fulfill({status:503,body:'Try again'});
    }
    return route.continue();
  });
  const history=page.getByRole('button',{name:'Changes in this view'});
  const archive=page.getByRole('link',{name:'Workshop enlarged'});
  await history.focus();
  await history.press('Enter');
  await page.getByText('Loading changes…',{exact:true}).waitFor();
  await archive.waitFor();
  assert.equal(await history.and(focused).count(),1);
  failFirstRequest.resolve();
  await page.getByText('Couldn’t load project changes.',{exact:true}).waitFor();
  assert.equal(await archive.isVisible(),true);
  await page.getByRole('button',{name:'Retry loading changes'}).click();
  await page.getByRole('link',{name:'Changed workshop desk'}).waitFor();
  assert.equal(await archive.isVisible(),true);
  assert.equal(requests,2);
  const toggle=panel.locator('summary');
  await toggle.press('Escape');
  await archive.waitFor({state:'hidden'});
  await toggle.click();
  await archive.waitFor();
  assert.equal(await toggle.locator('kbd').isVisible(),false);
});
