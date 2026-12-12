import assert from 'node:assert/strict';
import test from 'node:test';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {build} from 'vite';
import {fileURLToPath} from 'node:url';
import {reviewPage} from '../hosted/browser-page.mjs';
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
  assert.match(html,/data-layout-api=""/);
  assert.equal(result.headers.get('vary'),'Cookie');
  assert.throws(() => reviewPage(req, {...options,scriptUrl:'https://outsider.example/app.js'}),/same-origin/);
  assert.throws(() => reviewPage(req, {...options,workspaceUrl:'https://viewer.example//outsider.example/'}),/same-origin/);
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

test('the hosted browser loads a different project with no house checkout and reopens the pinned wall', {
  skip:!process.env.PLAYWRIGHT_MODULE,timeout:90000,
}, async t => {
  const root = fileURLToPath(new URL('../',import.meta.url));
  const bundled = await build({root,configFile:false,envFile:false,publicDir:false,logLevel:'silent',
    build:{write:false,lib:{entry:root+'hosted/browser.mjs',formats:['es'],fileName:()=>'house-review.js'}}});
  const scripts = (Array.isArray(bundled)?bundled:[bundled]).flatMap(result=>result.output);
  const assets = new Map([
    ...scripts.map(file=>['/app/'+file.fileName,['text/javascript', file.code]]),
    ['/app/house.css',['text/css',await readFile(new URL('../hosted/browser.css',import.meta.url))]],
    [options.reviewDataUrl,['application/json',JSON.stringify(descriptor)]],
    ['/records/v3/fixtures.json',['application/json','{}']],
    ['/api/outputs/approved/scene.json',['application/json',JSON.stringify({model,design:{schemaVersion:1,geometryRevision:'m1',instances:[]},catalog:{assets:[]}})]],
  ]);
  let mainHead = 'receipt-v4';
  const hits = [];
  const server = createServer(async (req,res) => {
    const url = new URL(req.url, 'http://'+req.headers.host);
    if (url.pathname === '/' || url.pathname === '/arboretum') {
      const main = url.searchParams.get('branch') === 'main';
      const response = reviewPage(new Request(url),url.pathname === '/' ? {...options,workspaceUrl:'/design.html?custom=1'} : {
        ...options, mainRevisionId:mainHead, ...(main ? {revisionId:mainHead, branch:'main'} : {}),
        member:true, layoutApi:'', roomsApi:'', homes:[{id:options.projectId,name:options.title}],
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
  await new Promise((resolve,reject)=>server.listen(0,'127.0.0.1',resolve).once('error',reject));
  t.after(()=>server.close());
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(()=>browser.close());
  const page = await browser.newPage();
  await page.goto('http://127.0.0.1:'+server.address().port+'/?scope=wall/fernery/W8&revision=receipt-v3');
  await page.getByLabel('From left (in)').waitFor({timeout:10000}).catch(async err => { throw Error(await page.locator('body').innerText(),{cause:err}); });
  assert.equal(await page.getByRole('heading',{name:'Glass <House>'}).isVisible(),true);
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
  assert.equal(await page.getByRole('button',{name:options.title}).isVisible(),true);
  const latest = page.getByRole('link',{name:'Latest main'});
  const current = page.getByRole('status').filter({hasText:'✓ Latest main'});
  assert.equal(await current.count(),0);
  const versions = page.getByRole('link',{name:'Project versions'});
  const destination = async link => new URL(await link.getAttribute('href'),page.url());
  assert.equal((await destination(latest)).searchParams.get('scope'),'wall/fernery/W8');
  assert.equal((await destination(versions)).searchParams.get('pane'),'versions');
  assert.equal((await destination(versions)).searchParams.get('room'),'fernery');
  assert.ok((await latest.boundingBox()).x + (await latest.boundingBox()).width <= 375);
  await page.getByRole('button',{name:'Up to Fernery'}).click();
  await page.waitForURL(url => url.searchParams.get('scope')==='room/fernery');
  assert.deepEqual(Object.fromEntries((await destination(latest)).searchParams),{branch:'main',scope:'room/fernery'});
  assert.equal((await destination(latest)).hash,'');
  await page.goBack();
  await page.getByLabel('From left (in)').waitFor();
  assert.equal((await destination(latest)).searchParams.get('scope'),'wall/fernery/W8');
  await latest.focus();
  await page.keyboard.press('Enter');
  await page.waitForURL(url => url.searchParams.get('revision')==='receipt-v4');
  assert.equal(await latest.count(),0);
  assert.equal(await current.isVisible(),true);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  assert.equal(new URL(page.url()).searchParams.get('scope'),'wall/fernery/W8');
  mainHead = 'receipt-v5';
  await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  await latest.waitFor();
  assert.equal(await current.count(),0);
  assert.equal(new URL(page.url()).searchParams.get('revision'),'receipt-v4');
  await latest.click();
  await page.waitForURL(url => url.searchParams.get('revision')==='receipt-v5');
  assert.equal(await latest.count(),0);
  assert.equal(await current.isVisible(),true);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
});
