import {dimension} from '../preview/review-geometry.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {build} from 'vite';
import {fileURLToPath} from 'node:url';
import {BoxGeometry, Group, Mesh, MeshBasicMaterial, PointLight} from 'three';
import {WebSocketServer} from 'ws';
import {createRoomService} from '../server/rooms.mjs';
import {createProjectPresence} from '../hosted/project-presence.mjs';
import {reviewPage} from '../hosted/browser-page.mjs';
import {mcpVersion} from '../server/mcp-catalog.mjs';
import {brandFonts, checkBrandHeader, checkUnbrandedHeader, checkTypography} from './fixtures/brand.mjs';
import {projectReview,savedLayoutLocation} from '../hosted/browser-review.mjs';

const options = {
  projectId:'arboretum', title:'Glass <House>', revisionId:'receipt-v3', branch:'conservatory',
  output:'/api/outputs/approved/', reviewDataUrl:'/records/v3/review.json',
};
const room = {id:'fernery',name:'Fernery',levelId:'garden',originMm:[0,0],polygonMm:[[0,0],[4000,0],[4000,3000],[0,3000]]};
const model = {schemaVersion:1,levels:[{id:'garden',name:'Garden floor',elevationMm:0}], rooms:[room],
  walls:[{id:'long-wall',roomIds:['fernery'],startMm:[0,0],endMm:[4000,0],heightMm:2400,thicknessMm:0}],openings:[]};
const descriptor = {schemaVersion:1,fixturesUrl:'fixtures.json',lengthUnit:'in',
  wallRooms:{fernery:{levelId:'garden',walls:[{featureId:'long-wall',id:'W8',label:'W8',landmark:'Plant shelf'}]}}};

test('the browser page pins the project and escapes its presentation and local paths', async () => {
  const req = new Request('https://viewer.example/?room=fernery');
  const result = reviewPage(req, options);
  const html = await result.text();
  assert.match(html,/Glass &lt;House&gt;/);
  assert.match(html,/projectId=arboretum&amp;branch=conservatory&amp;revision=receipt-v3&amp;room=fernery&amp;pane=versions/);
  assert.match(html,/data-review-data="\/records\/v3\/review.json"/);
  assert.match(html,/rel="preload" as="fetch" href="\/api\/outputs\/approved\/scene.json\?render=9" crossorigin="anonymous"/);
  assert.match(html,/rel="preload" as="fetch" href="\/records\/v3\/review.json" crossorigin="anonymous"/);
  assert.match(html,/data-layout-api=""/);
  assert.equal(result.headers.get('vary'),'Cookie');
  assert.throws(() => reviewPage(req, {...options,scriptUrl:'https://outsider.example/app.js'}),/same-origin/);
  assert.throws(() => reviewPage(req, {...options,workspaceUrl:'https://viewer.example//outsider.example/'}),/same-origin/);
  assert.throws(() => reviewPage(req, {...options,renderUrl:'https://outsider.example/image'}),/same-origin/);
  assert.match(await reviewPage(req,{...options,renderUrl:'/preview?revision=v3&quality=low'}).text(),
    /data-render-url="\/preview\?revision=v3&amp;quality=low"/);
  assert.equal(await reviewPage(new Request(req,{method:'HEAD'}), options).text(),'');
});

test('wall aliases and fixtures follow the exact model and saved links preserve the view', () => {
  const state = projectReview({model, reviewFixtures:{abc:['current']}},
    {...descriptor,fixtures:{abc:['older'],def:['door']}});
  const face = state.review.wallRooms.fernery.walls[0];
  assert.deepEqual([face.id,face.heightMm,face.landmark],['W8',2400,'Plant shelf']);
  assert.deepEqual(state.reviewFixtures,{abc:['current'],def:['door']});
  const latest = projectReview({model:{...model,walls:[{...model.walls[0],heightMm:2800}]}},descriptor);
  assert.equal(latest.review.wallRooms.fernery.walls[0].heightMm,2800);
  const saved = savedLayoutLocation('https://fixture.example/?scope=wall/fernery/W8&designBranch=old&projectCheckpoint=stale#room=xx&token=secret',
    {revisionId:'v4',branch:'next'});
  assert.equal(saved.searchParams.get('revision'),'v4');
  assert.equal(saved.searchParams.get('scope'),'wall/fernery/W8');
  assert.equal(saved.searchParams.get('branch'),'next');
  assert.equal(saved.searchParams.has('projectCheckpoint'),false);
  assert.equal(saved.hash,'');
});

const presenceApi = '/api/projects/arboretum/presence';
async function serveFixture(t,renderUrl,rooms,members,memberIcons) {
  const root = fileURLToPath(new URL('../',import.meta.url));
  const bundled = await build({root,configFile:false,envFile:false,publicDir:false,logLevel:'silent',
    build:{write:false,lib:{entry:root+'hosted/browser.mjs',formats:['es'],fileName:()=>'house-review.js'}}});
  const scripts = (Array.isArray(bundled)?bundled:[bundled]).flatMap(result=>result.output);
  const sceneModel = rooms ? {...model, walls:[
    {...model.walls[0],thicknessMm:140},
    {...model.walls[0],id:'side-wall',endMm:[0,3000],thicknessMm:140},
  ]} : model;
  const assets = new Map([
    ...scripts.map(file=>['/app/'+file.fileName,['text/javascript', file.code]]),
    ['/app/house.css',['text/css',await readFile(new URL('../hosted/browser.css',import.meta.url))]],
    ...await Promise.all(brandFonts.map(async name=>[
      '/app/brand/'+name,['font/woff2',await readFile(root+'preview/brand/'+name)],
    ])),
    ['/app/brand.css',['text/css',await readFile(new URL('../preview/brand.css',import.meta.url))]],
    ...await Promise.all(['mark','icon-light','icon-dark','lockup'].map(async name=>[
      '/app/brand/'+name+'.svg',['image/svg+xml',await readFile(new URL('../preview/brand/'+name+'.svg',import.meta.url))],
    ])),
    [options.reviewDataUrl,['application/json',JSON.stringify(descriptor)]],
    ['/records/v3/fixtures.json',['application/json','{}']],
    ['/api/outputs/approved/scene.json',['application/json',JSON.stringify({model:sceneModel,design:{schemaVersion:1,geometryRevision:'m1',instances:[]},catalog:{assets:[]}})]],
  ]);
  let mainHead = 'receipt-v4';
  let displayName, icon = '';
  const hits = [];
  const server = createServer(async (req,res) => {
    const url = new URL(req.url, 'http://'+req.headers.host);
    if (rooms && url.pathname==='/api/rooms') return rooms.handleHttp(req,res);
    if (['/','/arboretum','/member','/public','/legacy'].includes(url.pathname)) {
      const main = url.searchParams.get('branch') === 'main';
      const memberName = members?.get(req.headers.cookie) ?? displayName;
      const memberIcon = typeof memberName === 'string' ? memberIcons?.get(req.headers.cookie) ?? icon : undefined;
      const response = reviewPage(new Request(url),url.pathname === '/' ? {...options,workspaceUrl:'/design.html?custom=1'} : {
        ...options, renderUrl, mainRevisionId:mainHead, ...(main ? {revisionId:mainHead, branch:'main'} : {}),
        member:url.pathname!=='/public', homes:url.pathname==='/public'?null:[{id:options.projectId,name:options.title}],
        signOutUrl:url.pathname==='/public'?undefined:'/auth/sign-out',
        displayName:url.pathname==='/public'?undefined:memberName,
        icon:url.pathname==='/public'?undefined:memberIcon,
        presenceApi:members?.has(req.headers.cookie) ? presenceApi : undefined,
        ...(url.pathname==='/legacy' ? {homes:undefined,signOutUrl:undefined,displayName:undefined,icon:undefined} : {}),
        ...(url.pathname==='/arboretum' ? {layoutApi:'', roomsApi:''} : {}),
      });
      res.writeHead(200,Object.fromEntries(response.headers));res.end(await response.text());
      return;
    }
    if (url.pathname === '/api/projects/arboretum/branches') {
      res.writeHead(200,{'Content-Type':'application/json'});
      res.end(JSON.stringify({branches:[{name:'main',headRevisionId:mainHead}]}));
      return;
    }
    const asset = assets.get(url.pathname);
    if (!asset) { res.writeHead(404).end();return; }
    hits.push(url.pathname);
    res.writeHead(200,{'Content-Type':asset[0]});res.end(asset[1]);
  });
  if (rooms) server.on('upgrade',rooms.handleUpgrade);
  if (members) {
    const presence = createProjectPresence();
    const sockets = new WebSocketServer({noServer:true});
    t.after(()=>sockets.close());
    server.on('upgrade',(req,socket,head)=>{
      const url = new URL(req.url, 'http://'+req.headers.host);
      if (url.pathname !== presenceApi) return;
      const account = req.headers.cookie, name = members.get(account);
      const revision = url.searchParams.get('revision');
      if (!name || revision !== (url.searchParams.get('branch')==='main' ? mainHead : options.revisionId))
        return socket.destroy();
      sockets.handleUpgrade(req,socket,head,ws=>presence.attach(ws,{account,name,revision,icon:memberIcons?.get(account)}));
    });
  }
  await new Promise((resolve,reject)=>server.listen(0,'127.0.0.1',resolve).once('error',reject));
  t.after(()=>server.close());
  return {server,hits,setMain:head=>{mainHead=head;},setDisplayName:name=>{displayName=name;},setIcon:value=>{icon=value;}};
}

async function openProject(page) {
  const toggle = page.locator('#project-menu-toggle');
  if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
  await page.locator('.project-panel').waitFor();
}

async function closeProject(page) {
  if (await page.locator('.project-panel').isVisible()) await page.locator('#project-menu-toggle').click();
}

async function openViews(page) {
  // A long project menu can cover the view button on narrow phones.
  await closeProject(page);
  const toggle = page.getByRole('button',{name:'View controls',exact:true});
  if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
  await page.locator('.tk-review-tools').waitFor();
}

async function chooseView(page, name) {
  await openViews(page);
  await page.getByRole('button',{name,exact:true}).click();
}

test('the saved Account profile supports keyboard icon selection and leaves one-off names editable', {
  skip:!process.env.PLAYWRIGHT_MODULE,timeout:90000,
}, async t => {
  const {server,setDisplayName,setIcon} = await serveFixture(t);
  const origin = 'http://127.0.0.1:'+server.address().port;
  setDisplayName('');
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:960,height:720}});
  page.setDefaultTimeout(15000);
  const saves = [], icons = [], joins = [];
  let starts = 0;
  await page.route(origin+'/api/account/profile',async route=>{
    const request = route.request();
    assert.equal(request.method(),'POST');
    const data = request.postDataJSON();
    if (Object.hasOwn(data,'icon')) {
      assert.deepEqual(Object.keys(data),['icon']);
      if (data.icon === 'tiger') return route.fulfill({status:503,json:{error:'Fixture icon save unavailable.'}});
      icons.push(data.icon);
      setIcon(data.icon);
      return route.fulfill({json:{icon:data.icon}});
    }
    const displayName = data.displayName.trim();
    saves.push(displayName);
    setDisplayName(displayName);
    await route.fulfill({json:{displayName}});
  });
  await page.route(origin+'/api/rooms',async route=>{
    assert.equal(route.request().method(),'POST');
    starts++;
    await route.fulfill({json:{room:'garden-review',token:'fixture-invite'}});
  });
  await page.routeWebSocket('**/api/rooms/ws?room=garden-review',socket=>{
    socket.onMessage(data=>{
      const message = JSON.parse(data);
      if (message.type!=='join') return;
      const {name,icon} = message;
      joins.push({name,icon});
      const peer = {peerId:'fixture-peer',role:'host',name,icon};
      socket.send(JSON.stringify({type:'joined',...peer,peers:[peer]}));
    });
  });

  const account = page.locator('.account-menu > summary');
  const profileName = page.getByLabel('Display name',{exact:true});
  const iconPicker = page.getByRole('group',{name:'Collaborator icon'});
  const iconChoice = name=>iconPicker.getByRole('radio',{name,exact:true});
  const reviewName = page.getByLabel('Your name',{exact:true});
  const button = name=>page.getByRole('button',{name,exact:true});
  const collaborate = page.getByText('Collaborate',{exact:true});
  async function saveName(name) {
    await account.click();
    await profileName.fill(name);
    const save = button('Save name');
    await save.press('Enter');
    await page.getByText('Name saved.',{exact:true}).waitFor();
    assert.equal(await save.evaluate(element=>element===document.activeElement),true);
    await page.keyboard.press('Escape');
    assert.equal(await account.evaluate(element=>element===document.activeElement),true);
  }
  async function connect(action,name) {
    await button(action).click();
    if (action==='Join review') {
      await page.locator('.tk-peer[data-self]').waitFor();
      assert.equal(await button('Leave review').isVisible(),false);
      await page.locator('.project-panel').waitFor({state:'hidden'});
      await openProject(page);
      await collaborate.click();
    }
    await page.locator('#review-tools output').filter({hasText:name}).waitFor();
    assert.deepEqual(joins.at(-1),{name,icon:'fox'});
    await page.locator('.tk-peer[data-self] svg[data-account-icon="fox"]').waitFor();
    await button('Leave review').click();
  }

  await page.goto(origin+'/member');
  await openProject(page);
  await collaborate.click();
  assert.equal(await reviewName.inputValue(),'');
  await account.click();
  assert.equal(await iconPicker.getByRole('radio').count(),13);
  for (const name of ['Cat','Dog','Fox','Rabbit','Bear','Owl','Frog','Panda','Tiger','Elephant','Pig','Penguin']) {
    assert.equal(await iconChoice(name).count(),1);
    assert.equal(await iconPicker.locator(`svg[data-account-icon="${name.toLowerCase()}"]`).count(),1);
  }
  assert.equal(await iconChoice('Initials').isChecked(),true);
  await profileName.fill('Unsaved draft');
  await profileName.press('ArrowLeft');
  assert.equal(await iconChoice('Initials').isChecked(),true);
  assert.deepEqual(icons,[]);
  const save = button('Save name');
  assert.equal(await save.evaluate(element=>getComputedStyle(element).backgroundColor !== 'rgba(0, 0, 0, 0)'),true);
  await page.keyboard.press('Tab');
  assert.equal(await save.evaluate(element=>element===document.activeElement),true);
  await page.keyboard.press('Tab');
  assert.equal(await iconChoice('Initials').evaluate(element=>element===document.activeElement),true);
  await page.keyboard.press('ArrowLeft');
  await page.getByText('Icon saved.',{exact:true}).waitFor();
  assert.equal(await iconChoice('Penguin').isChecked(),true);
  await iconChoice('Fox').press('Space');
  await page.getByText('Icon saved.',{exact:true}).waitFor();
  assert.equal(await iconChoice('Fox').isChecked(),true);
  await iconChoice('Tiger').press('Space');
  await iconPicker.getByRole('alert').filter({hasText:'Fixture icon save unavailable.'}).waitFor();
  assert.equal(await iconChoice('Fox').isChecked(),true);
  assert.equal(await profileName.inputValue(),'Unsaved draft');
  assert.deepEqual(saves,[]);
  await page.keyboard.press('Escape');
  assert.equal(await account.evaluate(element=>element===document.activeElement),true);
  await saveName('  Avery Quinn  ');
  await collaborate.click();
  assert.equal(await reviewName.inputValue(),'Avery Quinn');
  await connect('Start review','Avery Quinn');

  await reviewName.fill('Review alias');
  await saveName('Morgan Vale');
  await collaborate.click();
  assert.equal(await reviewName.inputValue(),'Review alias');
  await connect('Start review','Review alias');

  await page.goto(origin+'/member#room=garden-review&token=fixture-invite');
  await page.reload();
  await button('Join review').waitFor();
  assert.equal(await reviewName.inputValue(),'Morgan Vale');
  await account.click();
  assert.equal(await iconChoice('Fox').isChecked(),true);
  await page.keyboard.press('Escape');
  await collaborate.click();
  await connect('Join review','Morgan Vale');
  assert.deepEqual(saves,['Avery Quinn','Morgan Vale']);
  assert.deepEqual(icons,['penguin','fox']);
  assert.deepEqual(joins,['Avery Quinn','Review alias','Morgan Vale'].map(name=>({name,icon:'fox'})));
  assert.equal(starts,2);

  await page.goto(origin+'/public#room=garden-review&token=fixture-invite');
  await button('Join review').waitFor();
  assert.equal(await profileName.count(),0);
  assert.equal(await iconPicker.count(),0);
  assert.equal(await reviewName.inputValue(),'');
});

test('the hosted browser loads a different project with no house checkout and reopens the pinned wall', {
  skip:!process.env.PLAYWRIGHT_MODULE,timeout:90000,
}, async t => {
  const {server,hits,setMain} = await serveFixture(t,'/preview?revision=receipt-v3');
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(()=>browser.close());
  const page = await browser.newPage({hasTouch:true});
  await page.goto('http://127.0.0.1:'+server.address().port+'/?scope=wall/fernery/W8&revision=receipt-v3');
  await page.getByLabel('From left (in)').waitFor({timeout:10000}).catch(async err => { throw Error(await page.locator('body').innerText(),{cause:err}); });
  assert.equal(await page.getByRole('heading',{name:options.title}).isVisible(),true);
  await checkBrandHeader(page,true);
  await openProject(page);
  await checkTypography(page,{'h1':'Barlow Semi Condensed', '.tk-review-nav select':'Barlow',
    '.house-record':'IBM Plex Mono', '.tk-dimensions text':'IBM Plex Mono'});
  assert.match(await page.locator('#house-counts').textContent(),/1 room . 1 level/i);
  assert.match(await page.locator('.house-record').textContent(),/Rev receipt-v3 . conservatory/);
  assert.deepEqual(await page.locator('.tk-dimensions text').allTextContents(),[dimension(4000),dimension(2400)]);
  assert.ok(hits.includes('/records/v3/fixtures.json'));
  assert.equal(new URL(await page.getByRole('link',{name:'Sign in to arrange furniture'}).getAttribute('href')).pathname,'/edit');
  await page.getByRole('button',{name:'Up to Fernery'}).click();
  await page.waitForURL(url => url.searchParams.get('scope')==='room/fernery');
  assert.equal(await page.locator('#project-versions').getAttribute('href'),'/design.html?custom=1');
  await page.goBack();
  await page.getByLabel('From left (in)').waitFor();
  assert.equal(new URL(page.url()).searchParams.get('revision'),'receipt-v3');
  await page.reload();
  await page.getByLabel('From left (in)').waitFor();
  await page.setViewportSize({width:375,height:740});
  await page.goto(new URL('/arboretum?scope=wall/fernery/W8&checkpoint=early#room=old&token=secret',page.url()).href);
  await page.locator('#review-status').waitFor({state:'hidden'});
  assert.equal(await page.locator('#review-tools').isVisible(),false);
  assert.ok((await page.locator('.house-header').boundingBox()).height < 60);
  await checkUnbrandedHeader(page);
  const latest = page.getByRole('link',{name:'Latest main',exact:true});
  const viewLatest = page.getByRole('link',{name:'View latest',exact:true});
  const message = page.getByText('New design available',{exact:true});
  const panel = page.locator('.project-panel');
  const current = panel.getByRole('status').filter({hasText:'✓ Latest main'});
  async function checkAction(link) {
    await link.tap({trial:true,timeout:5000});
    assert.ok(await panel.isHidden());
    const box = await link.boundingBox();
    const {width,height} = page.viewportSize();
    assert.ok(box.width>=44 && box.height>=44);
    assert.ok(box.x>=0 && box.y>=0 && box.x+box.width<=width && box.y+box.height<=height);
  }
  async function checkCurrentMain() {
    assert.equal(await page.locator('#latest-main').count(),0);
    assert.ok(await message.isHidden());
    assert.equal(new URL(page.url()).searchParams.get('scope'),'wall/fernery/W8');
    await openProject(page);
    assert.equal(await latest.count(),0);
    assert.ok(await current.isVisible());
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await closeProject(page);
  }
  const shortcutBackground = await latest.evaluate(el=>getComputedStyle(el).backgroundColor);
  await checkAction(latest);
  assert.ok(await message.isHidden());
  assert.equal(await viewLatest.count(),0);
  const versions = page.getByRole('link',{name:'Project versions'});
  const destination = async link => new URL(await link.getAttribute('href'),page.url());
  assert.equal((await destination(latest)).searchParams.get('scope'),'wall/fernery/W8');
  await openProject(page);
  assert.equal(await page.getByRole('button',{name:'Switch project'}).isVisible(),true);
  assert.equal(await current.count(),0);
  assert.equal((await destination(versions)).searchParams.get('pane'),'versions');
  assert.equal((await destination(versions)).searchParams.get('room'),'fernery');
  await page.getByRole('button',{name:'Up to Fernery'}).click();
  await page.waitForURL(url => url.searchParams.get('scope')==='room/fernery');
  assert.equal(await page.locator('#review-stage > canvas').isVisible(),true);
  await openViews(page);
  assert.equal(await page.getByRole('button',{name:'3D preview'}).count(),0);
  await page.keyboard.press('Escape');
  assert.deepEqual(Object.fromEntries((await destination(latest)).searchParams),{branch:'main',scope:'room/fernery'});
  assert.equal((await destination(latest)).hash,'');
  await page.goBack();
  await page.getByLabel('From left (in)').waitFor();
  assert.equal((await destination(latest)).searchParams.get('scope'),'wall/fernery/W8');
  await latest.focus();
  await page.keyboard.press('Enter');
  await page.waitForURL(url => url.searchParams.get('revision')==='receipt-v4');
  await checkCurrentMain();
  await page.locator('#project-menu-toggle').focus();
  setMain('receipt-v5');
  await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  await viewLatest.waitFor({timeout:5000});
  assert.ok(await page.locator('#project-menu-toggle').evaluate(el=>el.matches(':focus')));
  assert.equal(await page.locator('#current-main').count(),0);
  assert.equal(await latest.count(),0);
  assert.notEqual(await viewLatest.evaluate(el=>getComputedStyle(el).backgroundColor),shortcutBackground);
  assert.equal((await destination(viewLatest)).searchParams.get('scope'),'wall/fernery/W8');
  assert.equal(new URL(page.url()).searchParams.get('revision'),'receipt-v4');
  for (const viewport of [{width:951,height:585},page.viewportSize()]) {
    await page.setViewportSize(viewport);
    await checkAction(viewLatest);
    assert.ok(await message.isVisible());
    // A clipped live-region label can have a bounding box but still be unreadable.
    assert.equal(await message.evaluate(el=>getComputedStyle(el).clipPath),'none');
    const box = await message.boundingBox();
    assert.ok(box.x>=0 && box.y>=0 && box.x+box.width<=viewport.width && box.y+box.height<=viewport.height);
  }
  await viewLatest.tap();
  await page.waitForURL(url => url.searchParams.get('revision')==='receipt-v5');
  await checkCurrentMain();
});

test('the hosted walkthrough address tracks the camera on the pinned revision', {
  skip:!process.env.PLAYWRIGHT_MODULE,timeout:60000,
}, async t => {
  const rooms = createRoomService();
  t.after(()=>rooms.close());
  const {server} = await serveFixture(t,undefined,rooms);
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:375,height:740},reducedMotion:'reduce'});
  page.setDefaultTimeout(15000);
  await page.route('**/records/v3/review.json', route => route.fulfill({json:{ ...descriptor, evidenceUrl:'evidence.json' }}));
  await page.route('**/records/v3/evidence.json', route => route.fulfill({json:{
    schemaVersion:1, sourceRevision:'receipt-v1', images:[],
    models:[{id:'original', scope:'level/garden', title:'Original floor'}],
  }}));
  await page.route('**/api/projects/arboretum/history?*', route => route.fulfill({json:{revisions:[]}}));
  await page.goto('http://127.0.0.1:'+server.address().port+'/arboretum?scope=level/garden&view=plan');
  const plan = page.getByRole('img',{name:'Plan of Garden floor'});
  await page.locator('#review-status').waitFor({state:'hidden'});
  assert.equal(new URL(page.url()).searchParams.has('branch'),false);
  await chooseView(page,'Walk through');
  await plan.locator('[data-room="fernery"]').click();
  const senderExit = page.getByRole('button',{name:'Exit walkthrough'});
  await senderExit.waitFor();
  await page.waitForURL(url => new URLSearchParams(url.hash.slice(1)).has('walkthrough'));
  async function turn(target) {
    const historyLength = await target.evaluate(()=>history.length);
    const before = new URL(target.url()).hash;
    await target.locator('#review-stage > canvas').press('ArrowRight');
    await target.waitForURL(url => url.hash && url.hash !== before);
    assert.equal(await target.evaluate(()=>history.length),historyLength);
    return new URL(target.url());
  }
  const entered = await turn(page);
  await openProject(page);
  await page.getByRole('button',{name:'Visual review',exact:true}).click();
  for (const [name, history, previews] of [
    ['Changes in this view','on',null],
    ['Photos & previews',null,'on'],
    ['Compare',null,null],
  ]) {
    await page.getByRole('button',{name,exact:true}).click();
    await page.waitForURL(url => url.searchParams.get('history') === history && url.searchParams.get('previews') === previews);
    assert.equal(new URL(page.url()).hash,entered.hash,name);
    assert.equal(await senderExit.isVisible(),true,name);
  }
  const shared = await turn(page);
  assert.equal(await page.getByRole('button',{name:'Copy walkthrough link'}).count(),0);
  assert.equal(shared.pathname,'/arboretum');
  assert.equal(shared.searchParams.get('branch'),'conservatory');
  assert.equal(shared.searchParams.get('revision'),'receipt-v3');
  assert.equal(shared.searchParams.get('scope'),'level/garden');
  assert.ok(new URLSearchParams(shared.hash.slice(1)).get('walkthrough'));
  await page.goBack();
  await page.waitForURL(url => url.searchParams.get('previews') === 'on' && url.hash === shared.hash);
  assert.equal(await senderExit.isVisible(),true);
  await page.goForward();
  await page.waitForURL(url => !url.searchParams.has('previews') && url.hash === shared.hash);
  assert.equal(await senderExit.isVisible(),true);
  await page.locator('.tk-review-evidence > summary').press('Escape');
  await page.locator('#project-menu-toggle:focus').waitFor();
  assert.ok(await senderExit.isVisible(),'dismissing Visual review keeps the walkthrough open');
  const recipient = await browser.newPage({viewport:{width:1000,height:750},reducedMotion:'reduce'});
  recipient.setDefaultTimeout(15000);
  try {
    await recipient.goto(page.url());
    const exit = recipient.getByRole('button',{name:'Exit walkthrough'});
    await exit.waitFor();
    assert.equal(new URL(recipient.url()).hash,shared.hash);
    const turned = await turn(recipient);
    const position = url => JSON.parse(new URLSearchParams(url.hash.slice(1)).get('walkthrough')).slice(0,3);
    assert.deepEqual(position(turned),position(shared));
    await exit.press('Space');
    await exit.waitFor({state:'hidden'});
    assert.equal(new URL(recipient.url()).hash,'');
    await openProject(recipient);
    assert.equal(await recipient.getByLabel('Floor',{exact:true}).inputValue(),'garden');
  } finally {
    await recipient.close();
  }
});

test('without WebGL the hosted review measures SVG plans and shows only current, revision-pinned stills', {
  skip:!process.env.PLAYWRIGHT_MODULE,timeout:90000,
}, async t => {
  const renderUrl = '/preview?revision=receipt-v3';
  const {server} = await serveFixture(t,renderUrl);
  const origin = 'http://127.0.0.1:'+server.address().port;
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--disable-webgl']});
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:375,height:740}});
  page.setDefaultTimeout(5000);
  const errors = [], requests = [];
  page.on('pageerror',error=>errors.push(error.message));
  const jpeg = await page.screenshot({type:'jpeg',clip:{x:0,y:0,width:360,height:270}});
  let next = 'ok';
  const slow = Promise.withResolvers();
  await page.route(origin+renderUrl,async route=>{
    const req = route.request();
    requests.push([req.method(),req.postDataJSON()]);
    const mode = next;
    next = 'ok';
    if (mode === 'slow') await slow.promise;
    if (mode === 'fail') return route.fulfill({status:503});
    await route.fulfill({contentType:'image/jpeg',body:jpeg});
  });
  const button = name=>page.getByRole('button',{name,exact:true});
  const query = key=>new URL(page.url()).searchParams.get(key);
  const image = page.getByRole('img',{name:/3D preview of/});
  const plan = page.getByRole('img',{name:'Plan of Garden floor'});
  await page.goto(origin+'/?room=fernery');
  assert.equal(await page.evaluate(()=>!!document.createElement('canvas').getContext('webgl2')),false);
  await plan.waitFor();
  assert.equal(query('view'),'plan');
  assert.equal(query('scope'),'room/fernery');
  await openViews(page);
  assert.equal(await button('3D').count()+await button('3D preview').count()+await button('Walk through').count(),0);
  assert.ok((await button('Measure distance').boundingBox()).width >= 100);
  await button('Measure distance').click();
  await openViews(page);
  await page.keyboard.press('Escape');
  assert.equal(await button('View controls').getAttribute('aria-expanded'),'false');
  assert.equal(await button('Measure distance').getAttribute('aria-pressed'),'true');
  assert.equal(query('scope'),'room/fernery');
  await plan.click({position:{x:75,y:100}});
  await plan.click({position:{x:170,y:100}});
  assert.ok((await plan.boundingBox()).width >= 340);
  assert.match(await page.locator('.tk-review-reading').innerText(),/^Distance /);
  await page.keyboard.press('Escape');
  assert.equal(await button('Measure distance').isVisible(),false);
  await openProject(page);
  await page.getByLabel('Wall elevation').selectOption('W8');
  await page.getByLabel('From left (in)').waitFor();
  assert.equal(query('scope'),'wall/fernery/W8');
  await page.goBack();
  await plan.waitFor();

  await page.goto(origin+'/arboretum?scope=room/fernery&view=plan');
  await plan.waitFor();
  assert.equal(requests.length,0);
  await chooseView(page,'3D preview');
  await image.waitFor();
  assert.deepEqual(requests[0],['POST',{scope:'room/fernery',angle:0,zoom:1,width:640}]);
  assert.equal(query('view'),null);
  assert.equal(query('revision'),'receipt-v3');
  await openViews(page);
  assert.equal(await button('Measure distance').count(),0);
  await button('Rotate left').click();
  await image.waitFor();
  assert.equal(requests.at(-1)[1].angle,315);
  await page.getByLabel('Zoom').selectOption('1.5');
  await image.waitFor();
  await page.getByLabel('Image width').selectOption('1280');
  await image.waitFor();
  assert.deepEqual(requests.at(-1)[1],{scope:'room/fernery',angle:315,zoom:1.5,width:1280});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  next = 'fail';
  await button('Rotate right').click();
  await page.keyboard.press('Escape');
  await button('Retry preview').waitFor();
  assert.equal(await image.count(),0);
  await button('Retry preview').click();
  await image.waitFor();
  assert.equal(requests.at(-1)[1].angle,0);
  next = 'slow';
  const pending = page.waitForRequest(origin+renderUrl);
  const cancelled = page.waitForEvent('requestfailed',req=>req.url()===origin+renderUrl);
  await openProject(page);
  await button('Up to Garden floor').click();
  await pending;
  assert.equal(requests.at(-1)[1].scope,'level/garden');
  await openProject(page);
  await button('Up to Whole house').click();
  await cancelled;
  await image.waitFor();
  slow.resolve();
  assert.equal(requests.at(-1)[1].scope,'house');
  assert.match(await image.getAttribute('alt'),/Whole house/);
  await page.goBack();
  await image.waitFor();
  assert.equal(requests.at(-1)[1].scope,'level/garden');
  // Some hosts actively reject context creation instead of returning null.
  await page.addInitScript(() => {
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function(type,...args) {
      if (type === 'webgl2') throw new DOMException('Denied by host','SecurityError');
      return original.call(this,type,...args);
    };
  });
  await page.goto(origin+'/arboretum?room=fernery');
  await image.waitFor();
  assert.deepEqual(requests.at(-1)[1],{scope:'room/fernery',angle:0,zoom:1,width:640});
  await page.goto(origin+'/member?view=plan');
  await plan.waitFor();
  assert.ok((await page.locator('.house-header').boundingBox()).height < 60);
  await openProject(page);
  assert.equal(await page.locator('#review-tools').isVisible(),false);
  // Even without a project switcher the model title updates and Home stays available.
  await page.route(origin+options.reviewDataUrl,route=>route.fulfill({json:{...descriptor,title:'Garden workshop'}}));
  await page.goto(origin+'/legacy');
  await openProject(page);
  await page.locator('#project-menu-toggle').filter({hasText:'Garden workshop'}).waitFor();
  const home = page.getByRole('link',{name:'Home',exact:true});
  assert.equal(await home.getAttribute('href'),'/');
  await checkUnbrandedHeader(page);
  assert.deepEqual(errors,[]);
});

function lampFixture() {
  const hash = 'b'.repeat(64);
  const lamp = new Group().add(new Mesh(new BoxGeometry(1,1,1),new MeshBasicMaterial({color:0xff0000})),new PointLight());
  const mesh = {id:'grow-light',roomId:room.id,positionMm:[2000,1500,1400],assetRevision:hash,editableParameters:[]};
  const scene = {model:{...model,walls:[{...model.walls[0],thicknessMm:100}],meshes:[mesh]},
    design:{schemaVersion:1,geometryRevision:'m1',instances:[]},catalog:{assets:[]}};
  const fixtures = {[hash]:[{id:'light',kind:'light',label:'grow light',targets:[[0]],lights:[[1]]}]};
  return {hash,lamp,scene,fixtures};
}

test('late hosted review controls leave the 3D canvas in place and menus usable on a phone', {
  skip:!process.env.PLAYWRIGHT_MODULE,timeout:90000,
}, async t => {
  const {server} = await serveFixture(t);
  const origin = 'http://127.0.0.1:'+server.address().port;
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(()=>browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const {hash,lamp,scene,fixtures} = lampFixture();
  await page.route('**/scene.json*',route=>route.fulfill({json:scene}));
  await page.route('**/blobs/'+hash+'*',route=>route.fulfill({json:lamp.toJSON()}));
  let lights;
  t.after(()=>lights?.resolve());
  await page.route('**/fixtures.json',async route=>{
    await lights.promise;
    return route.fulfill({json:fixtures});
  });
  const canvas = page.locator('#review-stage > canvas');
  for (const width of [1280,960,390,320]) for (const path of ['/public','/member','/arboretum']) {
    lights = Promise.withResolvers();
    await page.setViewportSize({width,height:740});
    await page.goto(origin+path+'?branch=main',{waitUntil:'domcontentloaded'});
    await page.locator('#review-status').waitFor({state:'hidden'});
    await canvas.waitFor();
    const before = await canvas.boundingBox();
    assert.deepEqual(before,{x:0,y:0,width,height:740},path+' canvas fills the window at '+width);
    assert.equal(await page.locator('.project-panel').isVisible(),false);
    assert.equal(await page.locator('.tk-review-tools').isVisible(),false);
    await openProject(page);
    assert.equal(await page.locator('#review-tools').isVisible(),false);
    lights.resolve();
    const menu = page.getByText('Doors and lights',{exact:true});
    await menu.waitFor();
    if (path==='/public') await page.getByRole('link',{name:'Sign in to arrange furniture'}).waitFor();
    if (path==='/member') await page.getByRole('button',{name:'Furniture',exact:true}).waitFor();
    if (path==='/public') await checkBrandHeader(page,true);
    else {
      await checkUnbrandedHeader(page);
      const toggle = await page.locator('#project-menu-toggle').boundingBox();
      assert.ok(toggle.x > 0 && toggle.y > 0 && toggle.x + toggle.width < width,
        'The floating project menu stays inside the viewport at '+width+'px');
      const switcher = await page.locator('.home-switcher > button').boundingBox();
      assert.ok(switcher.width >= 44, path+' project switcher at '+width+'px has only '+switcher.width+'px');
      const account = await page.locator('.account-menu > summary').boundingBox();
      assert.ok(account.x >= 0 && account.x + account.width <= width);
    }
    assert.deepEqual(await canvas.boundingBox(),before,path+' at '+width);
    await menu.click();
    await page.getByRole('button',{name:'Turn on grow light'}).click();
    await page.getByRole('button',{name:'Turn off grow light'}).waitFor();
    assert.deepEqual(await canvas.boundingBox(),before,path+' menu at '+width);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  }
});

test('member viewer reports bounded load and active motion summaries without design data', {
  skip:!process.env.PLAYWRIGHT_MODULE,timeout:90000,
}, async t => {
  const {server} = await serveFixture(t);
  const origin = 'http://127.0.0.1:'+server.address().port;
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(()=>browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const endpoint = origin+'/api/viewer-performance', events = [], errors = [];
  page.on('pageerror',error=>errors.push(error.message));
  page.on('request',req=>{ if (req.url() === endpoint) events.push(req); });
  await page.route(endpoint,route=>route.abort()); // Reporting must never block the viewer.
  let member = true, failure;
  await page.route(origin+'/measure*',async route=>{
    const response = reviewPage(new Request(route.request().url()),{...options, member,
      performanceVersion:mcpVersion,layoutApi:'',roomsApi:'',homes:[]});
    await route.fulfill({headers:Object.fromEntries(response.headers),body:await response.text()});
  });
  const {hash,lamp,scene} = lampFixture();
  const mesh = Promise.withResolvers();
  let review = Promise.withResolvers();
  t.after(()=>{mesh.resolve();review.resolve();});
  await page.route('**/scene.json*',route=>failure==='scene'?route.fulfill({status:503}):route.fulfill({json:scene}));
  await page.route('**/blobs/'+hash+'*',async route=>{
    await mesh.promise;
    return failure==='mesh'?route.fulfill({status:404}):route.fulfill({json:lamp.toJSON()});
  });
  await page.route(origin+options.reviewDataUrl,async route=>{
    await review.promise;
    return route.fulfill({json:descriptor});
  });
  const visit = (query='') => page.goto(origin+'/measure?private=secret'+query,{waitUntil:'domcontentloaded'});
  const next = () => page.waitForRequest(endpoint).then(req=>req.postDataJSON());
  const initial = next();
  await visit();
  await page.locator('#review-status').waitFor({state:'hidden'});
  assert.equal(events.length,0,'shell is usable before geometry arrives');
  mesh.resolve();
  await page.getByText('Loading details…').waitFor({state:'detached'});
  assert.equal(events.length,0,'review controls still loading');
  review.resolve();
  const load = await initial;
  const {sceneMs,firstViewMs,geometryMs,toolsMs,elapsedMs} = load;
  assert.deepEqual(load,{version:mcpVersion,kind:'load',view:'3d',outcome:'complete',
    sceneMs,firstViewMs,geometryMs,toolsMs,elapsedMs});
  assert.ok(sceneMs <= firstViewMs && firstViewMs < geometryMs && geometryMs <= toolsMs && toolsMs <= elapsedMs);
  assert.equal(events[0].headers().referer,undefined);
  assert.equal(events[0].headers().origin,origin);
  assert.equal(events[0].headers()['content-type'],'application/json');
  assert.equal(events[0].method(),'POST');
  assert.ok(events[0].postDataBuffer().length < 512);

  await openProject(page);
  await page.getByLabel('Floor',{exact:true}).selectOption('garden');
  await page.waitForURL(url=>url.searchParams.get('scope')==='level/garden');
  await page.evaluate(async()=>{for(let i=0;i<5;i++) await new Promise(requestAnimationFrame);});
  const motion = next();
  await page.evaluate(()=>{dispatchEvent(new Event('pagehide'));dispatchEvent(new Event('pagehide'));});
  const {frames,slowFrames,maxGapMs} = await motion;
  assert.deepEqual(await motion,{version:mcpVersion,kind:'motion',frames,slowFrames,maxGapMs});
  assert.ok(frames > 0 && frames <= 120 && slowFrames <= frames && maxGapMs >= 0);
  assert.equal(events.length,2);
  for (const [fault,outcome] of [['mesh','incomplete'],['scene','failed']]) {
    failure = fault;
    const result = next();
    await visit();
    assert.equal((await result).outcome,outcome);
    assert.equal((await result).geometryMs,undefined);
  }
  failure = undefined;
  const sheet = next();
  await visit('&view=plan');
  assert.equal((await sheet).view,'sheet');
  assert.equal((await sheet).geometryMs,undefined);
  review = Promise.withResolvers();
  const aborted = next();
  await visit();
  await page.locator('#review-status').waitFor({state:'hidden'});
  await page.evaluate(()=>dispatchEvent(new Event('pagehide')));
  assert.equal((await aborted).outcome,'aborted');
  assert.equal((await aborted).toolsMs,undefined);
  review.resolve();

  await page.addInitScript(()=>{
    const get = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function(type,...args) {
      return type==='webgl2'?null:get.call(this,type,...args);
    };
  });
  const fallback = next();
  await visit();
  assert.equal((await fallback).outcome,'fallback');
  member = false;
  await visit();
  await page.locator('#review-status').waitFor({state:'hidden'});
  await page.evaluate(()=>dispatchEvent(new Event('pagehide')));
  assert.equal(events.length,7,'no public visitor event');
  assert.deepEqual(errors,[]);
});

test('hosted 3D renders retained meshes and accepts navigation before review data and lights arrive', {
  skip:!process.env.PLAYWRIGHT_MODULE,timeout:90000,
}, async t => {
  const {server} = await serveFixture(t);
  const origin = 'http://127.0.0.1:'+server.address().port;
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(()=>browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror',error=>errors.push(error.message));
  const {hash,lamp,scene,fixtures} = lampFixture();
  const review = Promise.withResolvers(), lights = Promise.withResolvers();
  t.after(()=>{review.resolve();lights.resolve();});
  let failure;
  await page.route('**/scene.json*',route=>route.fulfill({json:scene}));
  await page.route('**/blobs/'+hash+'*',route=>route.fulfill({json:lamp.toJSON()}));
  await page.route(origin+options.reviewDataUrl,async route=>{
    await review.promise;
    return failure==='review'?route.fulfill({status:503}):route.fulfill({json:descriptor});
  });
  await page.route('**/fixtures.json',async route=>{
    await lights.promise;
    return failure==='lights'?route.fulfill({status:503}):route.fulfill({json:fixtures});
  });
  await page.goto(origin+'/arboretum?branch=main',{waitUntil:'domcontentloaded'});
  await page.locator('#review-status').waitFor({state:'hidden'});
  // Only the retained mesh contains the red lamp.
  await page.waitForFunction(()=>{
    const sample = document.createElement('canvas').getContext('2d');
    sample.drawImage(document.querySelector('#review-stage > canvas'),0,0,80,60);
    return sample.getImageData(0,0,80,60).data.some((value,i,pixels)=>
      i%4===0 && value>240 && pixels[i+1]<15 && pixels[i+2]<15);
  });
  review.resolve();
  await openProject(page);
  await page.getByLabel('Floor',{exact:true}).selectOption('garden');
  await openProject(page);
  await page.getByLabel('Room',{exact:true}).selectOption('fernery');
  await page.waitForURL(url=>url.searchParams.get('scope')==='room/fernery');
  assert.equal(new URL(page.url()).searchParams.get('revision'),'receipt-v4');
  await page.goBack();
  await page.locator('#review-stage[data-review-scope="level/garden"]').waitFor();
  await page.goForward();
  await page.locator('#review-stage[data-review-scope="room/fernery"]').waitFor();
  lights.resolve();
  await openProject(page);
  await page.getByText('Doors and lights',{exact:true}).click();
  await page.getByRole('button',{name:'Turn on grow light'}).click();
  await page.getByRole('button',{name:'Turn off grow light'}).waitFor();
  await page.getByLabel('Wall elevation').selectOption('W8');
  await page.getByLabel('From left (in)').waitFor();
  failure='lights';
  await page.reload();
  await page.getByText('Door and light controls unavailable.').waitFor();
  await page.getByLabel('From left (in)').waitFor();
  failure='review';
  await page.goto(origin+'/arboretum?branch=main');
  await page.getByText('Review information unavailable.').waitFor();
  await chooseView(page,'Plan');
  await page.getByRole('img',{name:'Plan of Garden floor'}).waitFor();
  assert.deepEqual(errors,[]);
});

test('live review bubbles switch cameras independently of room steering', {
  skip:!process.env.PLAYWRIGHT_MODULE, timeout:90000,
}, async t => {
  const rooms = createRoomService();
  t.after(()=>rooms.close());
  const {server} = await serveFixture(t,undefined,rooms);
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(()=>browser.close());
  const errors = [];
  const button = (page,name) => page.getByRole('button',{name,exact:true});
  const menu = page => page.getByText('Collaborate',{exact:true});
  async function join(url,name,width) {
    const page = await browser.newPage({viewport:{width,height:780},reducedMotion:'reduce'});
    page.setDefaultTimeout(10000);
    page.on('pageerror',e=>errors.push(e.message));
    await page.goto(url);
    if (!url.includes('#')) {
      await openProject(page);
      await menu(page).click();
    }
    await page.getByLabel('Your name',{exact:true}).fill(name);
    await button(page,url.includes('#')?'Join review':'Start review').click();
    await page.locator('.tk-peer[data-self]').waitFor();
    await closeProject(page);
    return page;
  }
  const host = await join('http://127.0.0.1:'+server.address().port+'/member','Avery Quinn',1100);
  const invite = await host.getByLabel('Review invitation').inputValue();
  const second = await join(invite,'Mira Park',1100);
  const guest = await join(invite,'Jules Lewis',390);
  const view = (page,mode) => page.locator('#review-stage[data-review-view="'+mode+'"]').waitFor();
  assert.equal(await guest.locator('.tk-peer').count(),3);
  assert.equal(await guest.locator('.tk-following').isVisible(),false);
  assert.equal(await guest.locator('.tk-review-reading').textContent(),'');
  const follow = button(guest,'Follow Avery Quinn');
  const avatarPositions = () => guest.locator('.tk-peer').evaluateAll(peers => peers.map(peer => {
    const {x,y} = peer.getBoundingClientRect();
    return [x,y];
  }));
  const positions = await avatarPositions();
  async function checkDock() {
    const sheet = await guest.locator('.tk-review-sheet').first().boundingBox();
    const dock = await button(guest,'View controls').boundingBox();
    assert.ok(sheet.y + sheet.height <= dock.y, 'the drawing clears the view controls');
  }
  async function checkBadge(name) {
    const badge = button(guest,'Stop following '+name);
    await badge.waitFor();
    assert.equal(await badge.innerText(),name);
    assert.ok(await badge.locator('svg[aria-hidden="true"]').isVisible(),'the eye replaces the visible action label');
    const frame = await guest.locator('.tk-presence').boundingBox();
    const bounds = await badge.boundingBox();
    const participants = await guest.locator('.review-header .tk-peers').boundingBox();
    assert.ok(bounds.y >= frame.y && bounds.x+bounds.width<=frame.x+frame.width,
      'the badge stays inside the frame');
    assert.ok(participants.x>frame.width/2 && participants.y+participants.height<=bounds.y,
      'the participants float above the badge on the right');
    assert.deepEqual(await avatarPositions(),positions,'following keeps the avatars in place');
  }
  await follow.press('Enter');
  await checkBadge('Avery Quinn');
  assert.equal(await follow.getAttribute('aria-pressed'),'true');
  const pixels = () => document.querySelector('#review-stage > canvas').toDataURL();
  const initial = await guest.evaluate(pixels);
  const canvas = await host.locator('#review-stage > canvas').boundingBox();
  await host.mouse.move(canvas.x+canvas.width/2,canvas.y+canvas.height/2);
  const pointer = guest.locator('.review-pointer').filter({hasText:'Avery Quinn'});
  await pointer.waitFor();
  await host.mouse.wheel(0,-180);
  await guest.waitForFunction(before=>document.querySelector('#review-stage > canvas').toDataURL()!==before,initial);
  await chooseView(host,'Plan');
  await view(guest,'plan');
  await pointer.waitFor({state:'detached'});
  await checkDock();
  await view(second,'3d');
  // Both the border and the badge use the selected participant's color.
  assert.ok(await follow.evaluate(el=>{
    const frame = document.querySelector('#review-stage .tk-presence');
    const color = getComputedStyle(el).backgroundColor;
    const nav = document.querySelector('#project-menu-toggle').getBoundingClientRect();
    const badge = frame.querySelector('.tk-following').getBoundingClientRect();
    return getComputedStyle(frame).boxShadow.includes(color) &&
      getComputedStyle(frame.querySelector('.tk-following')).backgroundColor===color &&
      (nav.right<=badge.left || nav.bottom<=badge.top) && document.documentElement.scrollWidth<=innerWidth;
  }));
  await button(guest,'Follow Mira Park').click();
  await view(guest,'3d');
  await checkBadge('Mira Park');
  // Room presentation stays separate from an explicit camera selection.
  await openProject(host);
  await menu(host).click();
  await button(host,'Take control').click();
  await view(second,'plan');
  // Mira can still explore locally during the presentation. Jules follows Mira.
  await view(guest,'plan');
  await chooseView(second,'3D');
  await view(guest,'3d');
  await button(guest,'Stop following Mira Park').press('Space');
  await guest.getByText('Avery Quinn is steering',{exact:true}).waitFor();
  await button(host,'Release control').click();
  await guest.locator('.tk-presence[data-led]').waitFor({state:'detached'});
  await follow.click();
  await view(guest,'plan');
  await chooseView(guest,'3D');
  await guest.locator('.tk-presence[data-led]').waitFor({state:'detached'});
  await follow.press('Space');
  await view(guest,'plan');
  await guest.setViewportSize({width:320,height:780});
  await openProject(guest);
  assert.ok(await menu(guest).evaluate(el => {
    const row = el.closest('.project-panel').getBoundingClientRect();
    const button = el.getBoundingClientRect();
    return button.left >= row.left && button.right <= row.right + 1 && row.right <= innerWidth;
  }), 'the collaboration menu stays fully visible on narrow phones');
  // The desktop furniture panel occupies the right edge. The badge should
  // leave the panel controls accessible.
  await guest.setViewportSize({width:1100,height:780});
  await checkDock();
  const actions = await guest.locator('.project-panel').boundingBox();
  const people = await guest.locator('.review-header .tk-peers').boundingBox();
  assert.ok(actions.x + actions.width < people.x, 'the desktop header keeps actions clear of participants');
  await guest.route('**/api/review-layout/catalog?*',route=>route.fulfill({json:{
    design:{schemaVersion:1,geometryRevision:'m1',instances:[]},catalog:{assets:[]},
  }}));
  await button(guest,'Furniture').click();
  await guest.locator('.review-layout').waitFor();
  await guest.locator('.project-panel').waitFor({state:'hidden'});
  assert.ok(await button(guest,'Stop following Avery Quinn').evaluate(el=>{
    const badge = el.getBoundingClientRect();
    const frame = el.closest('.tk-presence').getBoundingClientRect();
    return badge.top>=frame.top && badge.right<document.querySelector('.review-layout').getBoundingClientRect().left;
  }));
  await button(host,'Leave review').click();
  await follow.waitFor({state:'detached'});
  assert.equal(await guest.locator('.tk-peer').count(),2);
  assert.equal(await guest.locator('.tk-following').isVisible(),false);
  assert.equal(await guest.locator('.tk-presence[data-led]').count(),0);
  assert.deepEqual(errors,[]);
});

test('members see other project viewers automatically and choose whose camera to follow', {
  skip:!process.env.PLAYWRIGHT_MODULE, timeout:90000,
}, async t => {
  const members = new Map([['account=avery','Avery Quinn'],['account=jules','Jules Lewis'],['account=mira','Mira Park']]);
  const icons = new Map([['account=avery','owl']]);
  const rooms = createRoomService();
  t.after(()=>rooms.close());
  const {server} = await serveFixture(t,undefined,rooms,members,icons);
  const origin = 'http://127.0.0.1:'+server.address().port;
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(()=>browser.close());
  const errors = [], starts = [];
  const button = (page,name) => page.getByRole('button',{name,exact:true});
  const view = (page,mode) => page.locator('#review-stage[data-review-view="'+mode+'"]').waitFor();
  async function open(account,path,width) {
    const page = await browser.newPage({viewport:{width,height:780},reducedMotion:'reduce'});
    page.setDefaultTimeout(10000);
    await page.context().addCookies([{name:'account',value:account,url:origin}]);
    page.on('pageerror',e=>errors.push(e.message));
    page.on('request',req=>{ if (req.method()==='POST') starts.push(req.url()); });
    await page.goto(origin+path);
    await view(page,'3d');
    return page;
  }

  // Automatic presence works even on a project with invitation rooms disabled.
  const host = await open('avery','/arboretum',1100);
  assert.equal(await host.locator('.tk-peers').isVisible(),false);
  await chooseView(host,'Plan');
  const guest = await open('jules','/member',390);
  const follow = button(guest,'Follow Avery Quinn');
  const stop = button(guest,'Stop following Avery Quinn');
  await follow.locator('svg[data-account-icon="owl"]').waitFor();
  const guestBubble = button(host,'Follow Jules Lewis');
  await guestBubble.waitFor();
  assert.equal(await guestBubble.textContent(),'JL');
  assert.equal(await host.getByText('Collaborate',{exact:true}).count(),0);
  assert.equal(await guest.locator('.review-header .tk-peer').count(),2);
  assert.equal(await guest.locator('.tk-following').isVisible(),false);
  assert.equal(await guest.locator('#review-stage').getAttribute('data-review-view'),'3d');
  await follow.press('Enter');
  await stop.waitFor();
  await view(guest,'plan');
  await chooseView(host,'3D');
  await view(guest,'3d');
  await chooseView(guest,'Plan');
  await stop.waitFor({state:'hidden'});
  await view(guest,'plan');
  await follow.click();
  await view(guest,'3d');
  await stop.press('Space');
  assert.equal(await follow.getAttribute('aria-pressed'),'false');
  await follow.click();
  await stop.waitFor();
  await openProject(guest);
  await guest.getByLabel('Floor',{exact:true}).selectOption('garden');
  await stop.waitFor({state:'hidden'});
  await guest.locator('#review-stage[data-review-scope="level/garden"]').waitFor();

  const other = await open('mira','/member?branch=main',1100);
  await guest.locator('.tk-peer:disabled[aria-label*="Mira Park"]').waitFor();
  assert.equal(await follow.isEnabled(),true);
  await other.close();
  await guest.locator('.tk-peer:disabled').waitFor({state:'detached'});
  // A page restored from the back/forward cache should appear once.
  await guest.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true})));
  await host.locator('.tk-peers').waitFor({state:'hidden'});
  await guest.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true})));
  await button(host,'Follow Jules Lewis').waitFor();
  assert.equal(await host.locator('.tk-peer').count(),2);
  assert.deepEqual(starts,[], 'opening and following viewers never starts a review room');

  // An invitation room stays separate. Leaving it resumes the project roster.
  await openProject(guest);
  await guest.getByText('Collaborate',{exact:true}).click();
  await button(guest,'Start review').click();
  await button(guest,'Leave review').waitFor();
  await host.locator('.tk-peers').waitFor({state:'hidden'});
  assert.deepEqual(starts,[origin+'/api/rooms']);
  const invite = await guest.getByLabel('Review invitation').inputValue();
  const invited = await open('mira',invite.slice(origin.length),390);
  await button(invited,'Join review').waitFor();
  assert.equal(await invited.locator('.tk-peers').isVisible(),false);
  assert.equal(await host.locator('.tk-peers').isVisible(),false);
  await invited.close();
  await follow.waitFor({state:'hidden'});
  await guest.locator('.tk-peer[data-self]').waitFor();
  await button(guest,'Leave review').click();
  await follow.waitFor();
  await guest.route(origin+'/api/account/profile',async route=>{
    const {displayName,icon} = route.request().postDataJSON();
    if (icon !== undefined) {
      icons.set('account=jules',icon);
      return route.fulfill({json:{icon}});
    }
    members.set('account=jules',displayName);
    await route.fulfill({json:{displayName}});
  });
  await guest.locator('.account-menu > summary').click();
  await guest.getByLabel('Display name',{exact:true}).fill('Jules Reed');
  await button(guest,'Save name').press('Enter');
  const renamedBubble = button(host,'Follow Jules Reed');
  await renamedBubble.waitFor();
  const fox = renamedBubble.locator('svg[data-account-icon="fox"]');
  await guest.getByRole('radio',{name:'Fox',exact:true}).press('Space');
  await guest.getByText('Icon saved.',{exact:true}).waitFor();
  await fox.waitFor();
  await guest.getByRole('radio',{name:'Initials',exact:true}).press('Space');
  await guest.getByText('Using initials.',{exact:true}).waitFor();
  await fox.waitFor({state:'detached'});
  await renamedBubble.waitFor();
  assert.equal(await renamedBubble.textContent(),'JR');
  await guest.keyboard.press('Escape');
  await follow.click();
  await stop.waitFor();
  await host.close();
  await guest.locator('.tk-peers').waitFor({state:'hidden'});
  assert.equal(await guest.locator('.tk-presence[data-led]').count(),0);
  assert.deepEqual(errors,[]);
});

test('the overview leaves the whole canvas available and dismisses menus before changing the view', {
  skip:!process.env.PLAYWRIGHT_MODULE,timeout:60000,
}, async t => {
  const {server} = await serveFixture(t);
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(()=>browser.close());
  const page = await browser.newPage({hasTouch:true,reducedMotion:'reduce'});
  page.setDefaultTimeout(6000);
  await page.goto('http://127.0.0.1:'+server.address().port+'/member');
  const canvas = page.locator('#review-stage > canvas');
  const project = page.locator('#project-menu-toggle');
  const views = page.getByRole('button',{name:'View controls',exact:true});
  const panel = page.locator('.project-panel');
  const dock = page.locator('.tk-review-tools');
  const location = page.locator('#review-location');
  await views.waitFor();
  await page.evaluate(()=>document.fonts.ready);
  assert.equal(await location.innerText(),'Whole house');
  for (const [width,height] of [[951,585],[382,580],[420,760],[1180,720],[667,320]]) {
    await page.setViewportSize({width,height});
    const viewport = {x:0,y:0,width,height};
    assert.deepEqual(await canvas.boundingBox(),viewport);
    assert.equal(await panel.isVisible(),false);
    assert.equal(await dock.isVisible(),false);
    assert.equal(await page.getByRole('button',{name:'Furniture'}).isVisible(),false);
    await page.getByRole('link',{name:'Latest main'}).tap({trial:true});
    for (const [button,menu] of [[project,panel],[views,dock]]) {
      const size = await button.boundingBox();
      assert.ok(size.width>=44 && size.height>=44);
      await button.tap();
      const box = await menu.boundingBox();
      assert.ok(box.x>=0 && box.y>=0 && box.x+box.width<=width && box.y+box.height<=height);
      assert.deepEqual(await canvas.boundingBox(),viewport);
      await button.tap();
      assert.equal(await menu.isVisible(),false);
    }
  }

  await project.press('Enter');
  await page.getByLabel('Floor',{exact:true}).selectOption('garden');
  assert.equal(await location.innerText(),'Garden floor');
  assert.equal(await panel.isVisible(),false);
  await project.press('Space');
  const switcher = page.getByRole('button',{name:'Switch project'});
  await switcher.press('Enter');
  await page.keyboard.press('Escape');
  assert.ok(await switcher.evaluate(el=>el.matches(':focus')));
  assert.ok(await panel.isVisible());
  await page.keyboard.press('Escape');
  assert.equal(await panel.isVisible(),false);
  assert.ok(await project.evaluate(el=>el.matches(':focus')));
  assert.equal(await location.innerText(),'Garden floor');
  await views.press('Enter');
  await page.keyboard.press('Tab');
  assert.equal(await page.locator(':focus').innerText(),'3D');
  await page.keyboard.press('Escape');
  assert.equal(await dock.isVisible(),false);
  assert.ok(await views.evaluate(el=>el.matches(':focus')));
  assert.equal(await location.innerText(),'Garden floor');

  await chooseView(page,'Measure distance');
  const measure = page.getByRole('button',{name:'Measure distance'});
  assert.equal(await measure.getAttribute('aria-pressed'),'true');
  await views.press('Space');
  await page.keyboard.press('Escape');
  assert.equal(await measure.getAttribute('aria-pressed'),'true','first Escape closes the menu');
  await page.keyboard.press('Escape');
  assert.ok(await measure.isHidden(),'second Escape ends measurement');
  assert.equal(await location.innerText(),'Garden floor');
  await page.keyboard.press('Escape');
  assert.equal(await location.innerText(),'Whole house');
});

test('members open the renovation plan from the project menu and control their calendar subscription', {
  skip:!process.env.PLAYWRIGHT_MODULE,timeout:60000,
}, async t => {
  const {server} = await serveFixture(t);
  const local = 'http://127.0.0.1:'+server.address().port;
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:960,height:700}});
  page.setDefaultTimeout(10000);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));

  // Carry the loopback browser's same-origin requests into a real hosted
  // directory and coordinator. Only the fixture knows the member cookie.
  const {homeApp,origin} = await import('./fixtures/home-app.mjs');
  const {directory,env,request,login} = homeApp(t);
  const project = {id:options.projectId,slug:options.projectId,name:'Glass House'};
  directory.registerHome({...project,members:[{subject:'planner',role:'owner'}]});
  env.PROJECTS.get(env.PROJECTS.idFromName(project.id)).provisionProject(project);
  const Cookie = await login('planner');
  const path = '/api/projects/'+project.id+'/renovation';
  const tasks = [{id:'shelf',title:'Install shelf',kind:'work',start:'2030-02-01',days:2}];
  const seeded = await request(path,{method:'POST',headers:{Cookie,Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({tasks,expectedVersion:0,operationId:'initial'})});
  assert.equal(seeded.status,200);
  await page.route(local+path+'**',async route=>{
    const req=route.request(), url=new URL(req.url());
    const headers={Cookie};
    if (req.method()==='POST') {
      assert.equal(req.headers().origin,local);
      Object.assign(headers,{Origin:origin,'Content-Type':req.headers()['content-type']});
    }
    const response=await request(url.pathname+url.search,{method:req.method(),headers,body:req.postData()});
    await route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:await response.text()});
  });

  const button=name=>page.getByRole('button',{name,exact:true});
  await page.goto(local+'/public');
  await openProject(page);
  assert.equal(await button('Renovation plan').count(),0);
  await page.goto(local+'/member?scope=room/fernery');
  await page.locator('#review-status').waitFor({state:'hidden'});
  await openProject(page);
  await button('Renovation plan').press('Enter');
  const planner=page.getByRole('dialog',{name:'Renovation plan'});
  await planner.waitFor();
  assert.ok(await page.locator('#project-panel').isHidden());
  await button('Calendar').press('Enter');
  const create=button('Create subscription link');
  await create.press('Space');
  const link=page.getByRole('textbox',{name:'Subscription URL'});
  await link.waitFor();
  const feed=new URL(await link.inputValue());
  assert.equal(feed.origin,local);
  assert.equal(feed.pathname,path+'/calendar/schedule.ics');
  const subscribe=()=>request(feed.pathname+feed.search);
  assert.match(await (await subscribe()).text(),/SUMMARY:Install shelf/);
  // Removing the create or revoke button must not cede Escape to room navigation.
  const calendar=page.getByRole('dialog',{name:'Calendar'});
  const focused=calendar.locator(':focus');
  assert.equal(await focused.count(),1);
  await page.keyboard.press('Escape');
  await link.waitFor({state:'hidden'});
  assert.ok(await planner.isVisible());
  await page.locator('[data-tk-shortcut="renovation.close"]:not([data-learned])').waitFor({state:'attached'});
  await button('Calendar').press('Enter');
  await calendar.locator('[data-tk-shortcut="renovation.detail-close"][data-learned]').waitFor({state:'attached'});
  const revoke=button('Revoke link');
  await revoke.waitFor();
  assert.equal(await link.count(),0,'the private URL is displayed only on creation');
  page.once('dialog',dialog=>dialog.accept());
  await revoke.click();
  await create.waitFor();
  assert.equal((await subscribe()).status,404);
  assert.equal(await focused.count(),1);
  await page.keyboard.press('Escape');
  await create.waitFor({state:'hidden'});
  await page.keyboard.press('Escape');
  await planner.waitFor({state:'hidden'});
  assert.equal(new URL(page.url()).searchParams.get('scope'),'room/fernery');
  assert.deepEqual(errors,[]);
});
