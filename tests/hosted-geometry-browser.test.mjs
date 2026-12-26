import {brandFonts,checkBrandHeader,checkUnbrandedHeader} from './fixtures/brand.mjs';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {BoxGeometry, BufferGeometry, Mesh, MeshBasicMaterial} from 'three';
import {build} from 'vite';
import {createHostedWorker} from '../hosted/worker.mjs';
import {digest} from '../hosted/worker-storage.mjs';

const project = 'orchard';
const preview = '/api/public/'+project+'/preview/';
const geometry = preview+'geometry/v9/';
const browserTest = {skip:!process.env.PLAYWRIGHT_MODULE, timeout:90000};

async function fixture(t,{outlying=false,archive}={}) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const bundle = await build({root, configFile:false, envFile:false, publicDir:false, logLevel:'silent',
    build:{write:false, lib:{entry:root+'hosted/browser.mjs', formats:['es'], fileName:()=>'house-review.js'}}});
  const app = new Map((Array.isArray(bundle) ? bundle : [bundle]).flatMap(result=>result.output)
    .map(file=>['/app/'+file.fileName, file.code]));
  app.set('/app/house.css', await readFile(root+'hosted/browser.css'));
  for (const name of brandFonts) app.set('/app/brand/'+name,await readFile(root+'preview/brand/'+name));
  app.set('/app/brand.css', await readFile(root+'preview/brand.css'));
  for (const icon of ['mark','icon-light','icon-dark','lockup']) {
    app.set('/app/brand/'+icon+'.svg', await readFile(root+'preview/brand/'+icon+'.svg'));
  }
  if (archive) app.set('/app/private-view.js', await readFile(root+'hosted/private-view.js'));
  const worker = createHostedWorker(archive, {fetch(request) {
    const path = new URL(request.url).pathname;
    return new Response(app.get(path), {status:app.has(path)?200:404,
      headers:{'Content-Type':path.endsWith('.woff2')?'font/woff2':path.endsWith('.svg')?'image/svg+xml':path.endsWith('.css')?'text/css':'text/javascript'}});
  }});

  const objects = new Map(), prefix = 'turnkey-source/'+project+'/';
  const bucket = {get(key) {
    const bytes = objects.get(key);
    return bytes && {body:bytes, size:bytes.length, arrayBuffer:()=>bytes, json:()=>JSON.parse(bytes)};
  }};
  async function file(document) {
    const bytes = Buffer.from(JSON.stringify(document)), hash = await digest(bytes);
    objects.set(prefix+'files/'+hash, bytes);
    return hash;
  }
  const cube = color => file(new Mesh(new BoxGeometry(1,1,1), new MeshBasicMaterial({color})).toJSON());
  // Explicit vertex buffers exercise the compact projection alongside
  // unchanged parametric BoxGeometry assets.
  const mesh = new BufferGeometry().copy(new BoxGeometry(1.02,1.02,1.02,6,6,6));
  const fixed = await file(new Mesh(mesh, new MeshBasicMaterial({color:0x00ff00})).toJSON());
  const red = await cube(0xff0000), blue = await cube(0x0000ff);
  // A retained asset's logical ID can differ from the actual file in the output manifest.
  const retained = await digest(Buffer.from('retained display'));
  const outputs = new Map();
  for (const [revision, color] of [['first',red],['second',blue]]) {
    const displayX = outlying ? (revision==='first' ? 7000 : 9500) : 3800;
    const model = {schemaVersion:1, levels:[{id:'loft',name:'Loft',elevationMm:0}],
      rooms:[{id:'studio',name:'Studio',levelId:'loft',finishId:'plum',polygonMm:[[0,0],[5000,0],[5000,3000],[0,3000]]}],
      finishes:[{id:'plum',color:'#ff00ff'},{id:'lemon',color:'#ffff00'}],
      walls:[{id:'back',roomIds:['studio'],startMm:[0,3000],endMm:[5000,3000],heightMm:2400,thicknessMm:100,finishId:'lemon'}],
      openings:[], meshes:[
        {id:'fixed',levelId:'loft',positionMm:[1200,1500,500],assetRevision:fixed},
        {id:'display',levelId:'loft',positionMm:[displayX,1500,500],assetRevision:retained},
      ]};
    const scene = await file({model, design:{schemaVersion:1,geometryRevision:revision,instances:[]}});
    const files = {'scene.json':scene, ['blobs/'+fixed]:fixed, ['blobs/'+retained]:color};
    const output = await digest(Buffer.from(JSON.stringify(files)));
    objects.set(prefix+'manifests/'+output, Buffer.from(JSON.stringify({files})));
    outputs.set(revision, output);
  }
  let head = 'first';
  const coordinator = {
    browserSelection({revision=head,branch}) { return {revisionId:revision,branch,outputId:outputs.get(revision)}; },
    publicBrowserOutput(output) { return [...outputs.values()].includes(output); },
    productionBrowserRead() { return Response.json({state:{records:{evidence:[]}}}); },
  };
  const env = {PROJECT_ID:project, PROJECTS:{idFromName:id=>id,get:()=>coordinator}, SOURCE_OUTPUTS:bucket};
  const hold = Promise.withResolvers(), requests = [], privateReads = [];
  // Use a real HTTP server. Playwright request interception disables Chromium's HTTP cache.
  const server = createServer(async (req,res) => {
    const url = new URL(req.url, 'http://'+req.headers.host);
    if (url.pathname.startsWith(preview)) requests.push([req.url, req.headers['x-turnkey-output']]);
    if (url.pathname.startsWith(geometry)) await hold.promise;
    const reply = await worker.fetch(new Request(url,{method:req.method,headers:req.headers}), env);
    if (url.pathname.includes('/review-model/')) {
      privateReads.push({path:req.url,view:req.headers['x-turnkey-view'],validator:req.headers['if-none-match'],
        status:reply.status,etag:reply.headers.get('ETag')});
    }
    res.writeHead(reply.status, Object.fromEntries(reply.headers)).end(Buffer.from(await reply.arrayBuffer()));
  });
  await new Promise((resolve,reject)=>server.listen(0,'127.0.0.1',resolve).once('error',reject));
  t.after(()=>{hold.resolve();server.close();});
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({headless:true, executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:960,height:640}});
  page.setDefaultTimeout(10000);
  const latest = 'http://127.0.0.1:'+server.address().port+'/?branch=main';
  const removeAsset = hash=>objects.delete(prefix+'files/'+hash);
  return {page,latest,requests,hold,advance:()=>{head='second';},removeAsset,fixed,retained,red,blue,outputs,
    env,coordinator,privateReads};
}

// Sample actual WebGL pixels. A mounted canvas or hidden loading notice alone
// doesn't prove the measured shell or either retained asset has been drawn.
function waitForFrame(page, expected) {
  return page.waitForFunction(expected=>{
    const canvas = document.querySelector('#review-stage > canvas');
    if (!canvas) return false;
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.drawImage(canvas,0,0,160,100);
    const {data} = ctx.getImageData(0,0,160,100);
    let floor=0, wall=0, green=0, red=0, blue=0;
    for (let i=0; i<data.length; i+=4) {
      const r=data[i], g=data[i+1], b=data[i+2];
      if (r>160 && g<80 && b>160) floor++;
      if (r>160 && g>160 && b<80) wall++;
      if (r<80 && g>160 && b<80) green++;
      if (r>160 && g<80 && b<80) red++;
      if (r<80 && g<80 && b>160) blue++;
    }
    if (floor<100 || wall<100) return false;
    if (expected==='shell') return !green && !red && !blue;
    if (expected==='missing') return green>20 && !red && !blue;
    return green>20 && (expected==='first' ? red>20 && !blue : blue>20 && !red);
  },expected);
}

async function openShell(page,latest) {
  await page.goto(latest,{waitUntil:'domcontentloaded'});
  await waitForFrame(page,'shell');
  await page.getByRole('status').filter({hasText:'Loading details…'}).waitFor({state:'visible'});
  assert.equal(await page.locator('#review-status').isVisible(),false);
}

test('latest main reuses public geometry across outputs and refreshes changed files, including reload and back', browserTest, async t=>{
  const {page,latest,requests,hold,advance,fixed,retained,red,blue,outputs} = await fixture(t);
  async function check(revision) {
    await waitForFrame(page,revision);
    await page.locator('.tk-review-loading').waitFor({state:'hidden'});
    await page.waitForURL(url=>url.searchParams.get('revision')===revision);
    assert.equal(await page.locator('body').getAttribute('data-project-revision'),revision);
    assert.doesNotMatch(await page.locator('body').innerText(),/geometry is unavailable/i);
  }
  await openShell(page,latest);
  assert.equal(await page.locator('.account-menu').count(),0);
  hold.resolve();
  await check('first');
  await checkBrandHeader(page,page.viewportSize().width <= 1152);
  advance();
  await page.goto(latest);
  await check('second');
  const first = outputs.get('first'), second = outputs.get('second');
  assert.deepEqual(requests.map(([url])=>url).filter(url=>url.includes('/scene.json')),
    [preview+first+'/scene.json?render=9',preview+second+'/scene.json?render=9']);
  await page.reload();
  await check('second');
  await page.goBack();
  await check('first');
  assert.deepEqual(requests.filter(([url])=>!url.includes('/scene.json')).sort(),[
    [geometry+fixed+'/'+fixed,first], [geometry+retained+'/'+red,first], [geometry+retained+'/'+blue,second],
  ].sort());
});

async function privateFixture(t, archive) {
  const model = await fixture(t,{archive});
  const {page, latest, env, coordinator} = model;
  const cookieName = '__Host-turnkey-editor';
  let hash, checks = 0;
  async function signIn(token = 'b'.repeat(64)) {
    hash = await digest(Buffer.from(token));
    await page.context().addCookies([{name:cookieName,value:token,
      domain:new URL(latest).hostname,path:'/',secure:true,httpOnly:true}]);
  }
  const sessions = {
    getEditorSession(key) { checks++; return key === hash ? {subject:'orchard-editor'} : null; },
    fetch() {
      hash = null;
      return new Response(null, {status:303,headers:{Location:'/',
        'Set-Cookie':cookieName+'=; Secure; HttpOnly; Path=/; Max-Age=0'}});
    },
  };
  env.IDENTITY_ORIGIN = new URL(latest).origin;
  env.SESSION_DIRECTORY = {idFromName:id=>id,get:()=>sessions};
  coordinator.publicBrowserOutput = () => false;
  await signIn();
  return {...model,signIn,cookieName,checks:()=>checks,active:()=>Boolean(hash),revoke:()=>{ hash = null; }};
}

test('ordinary private API calls still revalidate scene and geometry before reuse', browserTest, async t=>{
  const {page,latest,privateReads,outputs,fixed,revoke} = await privateFixture(t);
  await page.goto(new URL('/app/house.css',latest).href);
  const output = outputs.get('first');
  const paths = ['/api/review-model/first/'+output+'/scene.json?render=9',
    '/api/projects/'+project+'/review-model/geometry/v9/'+fixed+'/'+fixed];
  async function read() {
    await page.evaluate(({paths,output})=>Promise.all(paths.map(path=>{
      const headers = {'X-Turnkey-Revision':'first','X-Turnkey-Output':output};
      return fetch(path,{headers}).then(r=>r.arrayBuffer());
    })),{paths,output});
    return privateReads.splice(0);
  }
  const first = await read();
  assert.equal(first.length,2);
  assert.ok(first.every(r=>r.status === 200 && r.etag && !r.validator && !r.view));
  const tags = new Map(first.map(r=>[r.path,r.etag]));
  const warm = await read();
  assert.equal(warm.length,2);
  assert.ok(warm.every(r=>r.status === 304 && r.validator === tags.get(r.path)));
  revoke();
  const denied = await read();
  assert.equal(denied.length,2);
  assert.ok(denied.every(r=>r.status === 403 && r.validator === tags.get(r.path)));
});

test('private reload rechecks the page once, isolates sessions and revisions, and evicts on sign-out', browserTest, async t=>{
  const {page,latest,privateReads,outputs,fixed,signIn,cookieName,checks,active,revoke} = await privateFixture(t);
  async function load(revision, reload = false) {
    const response = reload ? await page.reload() : await page.goto(latest+'&revision='+revision);
    assert.equal(response.status(),200);
    assert.match(response.headers()['cache-control'],/no-store/);
    await waitForFrame(page,revision);
    return privateReads.splice(0);
  }
  const first = await load('first');
  await checkUnbrandedHeader(page);
  assert.equal(first.length,3);
  assert.equal(first.filter(r=>r.path.includes('/scene.json')).length,1);
  assert.equal(first.filter(r=>r.path.includes('/geometry/v9/')).length,2);
  assert.ok(first.every(r=>r.status === 200 && r.view && r.etag && !r.validator));
  const before = checks();
  assert.deepEqual(await load('first',true),[]);
  assert.equal(checks(),before+1);
  assert.equal(await page.evaluate(()=>localStorage.getItem('turnkey:framing:v3')),null);

  const projectMenu = page.locator('#project-menu-toggle');
  for (const [label, id, scope] of [['Floor','loft','level/loft'], ['Room','studio','room/studio']]) {
    await projectMenu.press('Enter');
    await page.getByLabel(label,{exact:true}).selectOption(id);
    await page.waitForURL(url=>url.searchParams.get('scope')===scope);
    assert.equal(await projectMenu.getAttribute('aria-expanded'),'false');
  }
  await projectMenu.press('Space');
  const account = page.locator('.account-menu > summary');
  const signOut = page.locator('.account-menu').getByRole('button',{name:'Sign out',exact:true});
  assert.equal((await account.textContent()).trim(),'Account');
  const accountBounds = await account.boundingBox(), panel = await page.locator('.project-panel').boundingBox();
  assert.ok(accountBounds.x >= panel.x && accountBounds.x + accountBounds.width <= panel.x + panel.width);
  assert.equal(await signOut.isVisible(),false);
  await account.focus();
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('.account-menu').getByRole('link',{name:'Home'}).getAttribute('href'),'/');
  await page.keyboard.press('Tab');
  assert.equal(await signOut.evaluate(button=>button.matches(':focus-visible')),true);
  await page.keyboard.press('Escape');
  assert.equal(await signOut.isVisible(),false);
  assert.equal(await account.evaluate(summary=>summary.matches(':focus-visible')),true);
  assert.equal(await projectMenu.getAttribute('aria-expanded'),'true','Escape closes only Account');
  assert.equal(new URL(page.url()).searchParams.get('scope'),'room/studio');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  const result = page.waitForResponse(response=>new URL(response.url()).pathname==='/api/editor/sign-out');
  await page.keyboard.press('Space');
  const response = await result;
  assert.equal(response.request().method(),'POST');
  assert.equal(await response.request().headerValue('origin'),new URL(latest).origin);
  assert.equal(response.status(),303);
  assert.equal(await response.headerValue('clear-site-data'),'"cache"');
  await page.waitForURL(new URL('/',latest).href);
  assert.equal(active(),false);
  assert.equal((await page.context().cookies()).some(c=>c.name===cookieName),false);
  // Reuse the same fixture cookie so Vary: Cookie cannot hide a failed eviction.
  privateReads.length = 0;
  await signIn();
  const after = await load('first');
  assert.deepEqual(after.map(r=>r.path).sort(),first.map(r=>r.path).sort());
  assert.ok(after.every(r=>r.status === 200 && !r.validator && r.view === first[0].view));

  // Each new session or revision must reach the Worker for every file. The
  // browser can send a validator for a shared mesh whose URL hasn't changed.
  function checkSelection(reads, previous) {
    assert.equal(reads.length,3);
    const scene = reads.find(r=>r.path.includes('/scene.json'));
    assert.equal(scene.status,200);
    assert.ok(scene.view && scene.view !== previous[0].view);
    for (const read of reads) {
      assert.equal(read.view,scene.view);
      const shared = previous.find(r=>r.path === read.path);
      if (read.status === 304) {
        assert.ok(shared?.etag);
        assert.equal(read.validator,shared.etag);
        assert.equal(read.etag,shared.etag);
      } else assert.equal(read.status,200);
    }
  }
  await signIn('c'.repeat(64));
  const rotated = await load('first',true);
  checkSelection(rotated,after);
  const second = await load('second');
  checkSelection(second,rotated);
  assert.deepEqual(await load('second',true),[]);

  // An ordinary API call without the document's header cannot hit a viewer response.
  const output = outputs.get('second');
  const paths = [second.find(r=>r.path.includes('/scene.json')).path, second.find(r=>r.path.endsWith('/'+fixed)).path];
  // A server-side revocation leaves the cookie and cached bytes in place.
  revoke();
  const statuses = await page.evaluate(({paths,output})=>Promise.all(paths.map(async path=>{
    const headers = {'X-Turnkey-Revision':'second','X-Turnkey-Output':output};
    return (await fetch(path,{headers})).status;
  })),{paths,output});
  assert.deepEqual(statuses,[403,403]);
  assert.equal(privateReads.length,2);
  assert.equal((await page.reload()).status(),404);
  assert.equal(await page.locator('body[data-output],canvas').count(),0);
  assert.equal(privateReads.length,2);
});

test('private archive reload reuses the scene and direct blobs with the original module', browserTest, async t=>{
  const script = '/api/house-review-assets/'+'a'.repeat(64)+'/house-review.js';
  function archive(request) {
    const path = new URL(request.url).pathname;
    if (path === script) return new Response(`
      const {output} = document.body.dataset;
      const scene = await fetch(output+'scene.json').then(r=>r.json());
      const details = await Promise.all(scene.model.meshes.map(m=>fetch(output+'blobs/'+m.assetRevision).then(r=>r.json())));
      if (details.length === 2 && details.every(m=>m.object)) document.body.dataset.ready = 'true';
    `,{headers:{'Content-Type':'text/javascript'}});
    if (path !== '/' || !active()) return new Response(null,{status:404});
    const output = '/api/review-model/first/'+outputs.get('first')+'/';
    return new Response(`<!doctype html><html><head><script type="module" src="${script}"></script></head><body data-project-revision="first" data-branch="main" data-output="${output}" data-editor-key="editor" data-member="true"></body></html>`,
      {headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'private, no-store',Vary:'Cookie'}});
  }
  const {page,latest,outputs,privateReads,checks,active,revoke} = await privateFixture(t,archive);
  await page.goto(latest+'&revision=first');
  await page.locator('body[data-ready]').waitFor({state:'attached'});
  const first = privateReads.splice(0);
  assert.equal(first.length,3);
  assert.equal(first.filter(r=>r.path.includes('/blobs/')).length,2);
  assert.ok(first.every(r=>r.status === 200 && r.view));
  const before = checks();
  await page.reload();
  await page.locator('body[data-ready]').waitFor({state:'attached'});
  assert.equal(checks(),before+1);
  assert.deepEqual(privateReads,[]);
  // The compatibility adapter only opts in for the first GET of each file.
  revoke();
  const statuses = await page.evaluate(paths=>Promise.all(paths.map(async path=>(await fetch(path)).status)),
    first.map(r=>r.path));
  assert.deepEqual(statuses,[403,403,403]);
  assert.equal(privateReads.length,3);
  assert.ok(privateReads.every(r=>!r.view));
  assert.equal((await page.reload()).status(),404);
  assert.equal(privateReads.length,3);
});

test('a missing retained asset leaves the other details visible and replaces the loading status with a warning', browserTest, async t=>{
  const {page,latest,hold,removeAsset,retained,red} = await fixture(t);
  removeAsset(red);
  await openShell(page,latest);
  const missing = page.waitForResponse(response=>new URL(response.url()).pathname===geometry+retained+'/'+red);
  hold.resolve();
  assert.equal((await missing).status(),404);
  await waitForFrame(page,'missing');
  await page.getByRole('status').filter({hasText:'Some geometry is unavailable'}).waitFor({state:'visible'});
  await page.locator('.tk-review-loading').waitFor({state:'hidden'});
  assert.equal(await page.evaluate(()=>localStorage.getItem('turnkey:framing:v3')),null);
});

test('a repeated output opens at its detailed framing and a new extent can refit', browserTest, async t=>{
  const {page,latest,hold,advance} = await fixture(t,{outlying:true});
  await page.addInitScript(()=>{
    window.viewFrames = [];
    window.__THREE_DEVTOOLS__ = new EventTarget();
    window.__THREE_DEVTOOLS__.addEventListener('observe',({detail:renderer})=>{
      if (!renderer.isWebGLRenderer) return;
      const render = renderer.render;
      renderer.render = function(scene,camera) {
        const result = render.call(this,scene,camera);
        const triangles = this.info.render.triangles;
        if (!this.getRenderTarget() && triangles) {
          const {x,y,width,height} = this.domElement.getBoundingClientRect();
          window.viewFrames.push({triangles,view:{rect:[x,y,width,height],position:camera.position.toArray(),
            rotation:camera.quaternion.toArray(),projection:camera.projectionMatrix.toArray()}});
        }
        return result;
      };
    });
  });
  async function frames(revision) {
    await waitForFrame(page,revision);
    await page.locator('.tk-review-loading').waitFor({state:'hidden'});
    await page.waitForFunction(()=>JSON.parse(localStorage.getItem('turnkey:framing:v3') ?? '[]')
      .some(row=>row.view===document.body.dataset.output+'house' && row.fadedWalls));
    const frames = await page.evaluate(()=>window.viewFrames);
    assert.ok(frames[0].triangles < frames.at(-1).triangles,'both measured and detailed frames were drawn');
    return frames.map(frame=>frame.view);
  }
  await openShell(page,latest);
  hold.resolve();
  const first = await frames('first');
  const learned = first.at(-1);
  assert.deepEqual(first[0], first[1], 'details first appear in place before the initial refit');
  const distances = first.map(view=>view.position[0]);
  assert.ok(distances.filter(x=>x > distances[0] && x < distances.at(-1)).length >= 3,
    'the camera approaches the new fit over several frames even after a slow first draw');

  await page.reload();
  for (const view of await frames('first')) assert.deepEqual(view,learned);

  await page.emulateMedia({reducedMotion:'reduce'});
  advance();
  await page.goto(latest);
  const changed = await frames('second');
  assert.deepEqual(changed[0],first[0],'a new output starts from its own measured bounds');
  assert.notDeepEqual(changed.at(-1).position,changed[0].position);
  assert.notDeepEqual(changed.at(-1).position,learned.position);
  assert.deepEqual(changed[1],changed.at(-1),'reduced motion skips interpolation');
});
