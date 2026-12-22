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
const geometry = preview+'geometry/v6/';
const browserTest = {skip:!process.env.PLAYWRIGHT_MODULE, timeout:90000};

async function fixture(t,{outlying=false}={}) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const bundle = await build({root, configFile:false, envFile:false, publicDir:false, logLevel:'silent',
    build:{write:false, lib:{entry:root+'hosted/browser.mjs', formats:['es'], fileName:()=>'house-review.js'}}});
  const app = new Map((Array.isArray(bundle) ? bundle : [bundle]).flatMap(result=>result.output)
    .map(file=>['/app/'+file.fileName, file.code]));
  app.set('/app/house.css', await readFile(root+'hosted/browser.css'));
  app.set('/app/brand.css', await readFile(root+'preview/brand.css'));
  for (const icon of ['icon-light','icon-dark','lockup']) {
    app.set('/app/brand/'+icon+'.svg', await readFile(root+'preview/brand/'+icon+'.svg'));
  }
  const worker = createHostedWorker(null, {fetch(request) {
    const path = new URL(request.url).pathname;
    return new Response(app.get(path), {status:app.has(path)?200:404,
      headers:{'Content-Type':path.endsWith('.svg')?'image/svg+xml':path.endsWith('.css')?'text/css':'text/javascript'}});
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
      privateReads.push({path:req.url,validator:req.headers['if-none-match'],status:reply.status,etag:reply.headers.get('ETag')});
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
  hold.resolve();
  await check('first');
  advance();
  await page.goto(latest);
  await check('second');
  const first = outputs.get('first'), second = outputs.get('second');
  assert.deepEqual(requests.map(([url])=>url).filter(url=>url.includes('/scene.json')),
    [preview+first+'/scene.json?render=6',preview+second+'/scene.json?render=6']);
  await page.reload();
  await check('second');
  await page.goBack();
  await check('first');
  assert.deepEqual(requests.filter(([url])=>!url.includes('/scene.json')).sort(),[
    [geometry+fixed+'/'+fixed,first], [geometry+retained+'/'+red,first], [geometry+retained+'/'+blue,second],
  ].sort());
});

test('private reload revalidates scene and meshes, sign-out evicts them and revoked access blocks reuse', browserTest, async t=>{
  const {page, latest, env, coordinator, privateReads, outputs, fixed} = await fixture(t);
  const token = 'b'.repeat(64), hash = await digest(Buffer.from(token));
  const cookieName = '__Host-turnkey-editor';
  const signIn = () => page.context().addCookies([{name:cookieName,value:token,
    domain:new URL(latest).hostname,path:'/',secure:true,httpOnly:true}]);
  let active = true;
  const sessions = {
    getEditorSession(key) { return active && key === hash ? {subject:'orchard-editor'} : null; },
    fetch() {
      active = false;
      return new Response(null, {status:303,headers:{Location:'/',
        'Set-Cookie':cookieName+'=; Secure; HttpOnly; Path=/; Max-Age=0'}});
    },
  };
  env.IDENTITY_ORIGIN = new URL(latest).origin;
  env.SESSION_DIRECTORY = {idFromName:id=>id,get:()=>sessions};
  coordinator.publicBrowserOutput = () => false;
  async function load(reload) {
    if (reload) await page.reload();
    else await page.goto(latest);
    await waitForFrame(page,'first');
    return privateReads.splice(0);
  }
  await signIn();
  const first = await load(false);
  assert.equal(first.length,3);
  assert.equal(first.filter(r=>r.path.includes('/scene.json')).length,1);
  assert.ok(first.every(r=>r.status === 200 && r.etag && !r.validator));
  const tags = new Map(first.map(r=>[r.path,r.etag]));
  const warm = await load(true);
  assert.equal(warm.length,3);
  assert.ok(warm.every(r=>r.status === 304 && r.validator === tags.get(r.path)));
  assert.equal(await page.evaluate(()=>localStorage.getItem('turnkey:framing:v1')),null);

  await page.evaluate(()=>fetch('/api/editor/sign-out',{method:'POST',redirect:'manual'}).then(r=>r.type));
  assert.equal(active,false);
  assert.equal((await page.context().cookies()).some(c=>c.name===cookieName),false);
  // Reuse the same fixture cookie so Vary: Cookie cannot hide a failed eviction.
  active = true;
  await signIn();
  const after = await load(true);
  assert.equal(after.length,3);
  assert.ok(after.every(r=>r.status === 200 && !r.validator));

  // A server-side revocation leaves the cookie and cached bytes in place.
  active = false;
  const output = outputs.get('first');
  const paths = [first.find(r=>r.path.includes('/scene.json')).path, first.find(r=>r.path.endsWith('/'+fixed)).path];
  const statuses = await page.evaluate(({paths,output})=>Promise.all(paths.map(async path=>{
    const headers = {'X-Turnkey-Revision':'first','X-Turnkey-Output':output};
    return (await fetch(path,{headers})).status;
  })),{paths,output});
  assert.deepEqual(statuses,[403,403]);
  assert.equal(privateReads.length,2);
  assert.ok(privateReads.every(r=>r.validator === tags.get(r.path)));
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
  assert.equal(await page.evaluate(()=>localStorage.getItem('turnkey:framing:v1')),null);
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
    await page.waitForFunction(()=>JSON.parse(localStorage.getItem('turnkey:framing:v1') ?? '[]')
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
