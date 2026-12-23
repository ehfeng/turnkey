import {brandFonts} from './fixtures/brand.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {createHouseModelScene} from 'turnkey/house-model';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {build} from 'vite';
import {createAppAssets} from '../hosted/worker-app-assets.mjs';
import {homeApp, connectRpc, origin} from './fixtures/home-app.mjs';
import {pngBase64, setupArguments} from './fixtures/native-home.mjs';

// Exercise the account MCP service and both projections, including the actual
// viewer input after the coordinator stores the immutable native preview.
async function newHome(t, catalog) {
  const {request, directory, login, settle, env} = homeApp(t);
  const cookie = await login('fixture-owner');
  const read = path => request(path, {headers:{Cookie:cookie}});
  const {project} = await directory.changeHome('fixture-owner','create',
    {name:'Birch House',slug:'birch',requestId:'first'});
  const rpc = await connectRpc(request, cookie);
  async function call(name, args={}) {
    const response = await rpc('tools/call', {name, arguments:{projectId:project.id, ...args}});
    const {result,error} = await response.json();
    assert.ok(result, JSON.stringify(error));
    await settle();
    return result.structuredContent;
  }
  async function scene(revision) {
    const page = await read('/birch?revision='+encodeURIComponent(revision));
    assert.equal(page.headers.get('X-Turnkey-Model'), 'ready');
    const output = (await page.text()).match(/data-output="([^"]+)"/)?.[1];
    assert.ok(output);
    const response = await read(output+'scene.json');
    assert.equal(response.status, 200);
    return response.json();
  }
  const asset = await call('upload_floor_plan', {pngBase64});
  const setup = setupArguments(asset.id,{roomId:'library', levelId:'mezzanine'});
  if (catalog) setup.state.catalog = catalog;
  const {revisionId} = await call('initialize_project',setup);
  const initial = await scene(revisionId);
  assert.equal(initial.model.rooms[0].id,'library');
  return {call,scene,revisionId,env,read};
}

test('a missing furniture asset cannot replace a working native revision', async t => {
  const {call,scene,revisionId} = await newHome(t);
  const result = await call('place_furniture',{
    branch:'main',baseRevisionId:revisionId,operationId:'chair',
    instance:{id:'seat',assetRevision:'unknown-chair',roomId:'library',xMm:2100,yMm:1750,zMm:0,yawDeg:0},
  });
  const {branches} = await call('list_branches');
  const head = branches.find(branch=>branch.name==='main').headRevisionId;
  assert.equal(head,revisionId);
  assert.equal(result.error.code,'missing_catalog_asset');
  assert.equal(result.error.details.assetRevision,'unknown-chair');
  assert.deepEqual((await scene(head)).design.instances, []);
});

test('a native record revision reuses the retained scene until geometry changes', async t => {
  const {call,scene,revisionId,env} = await newHome(t);
  const writes = t.mock.method(env.SOURCE_OUTPUTS,'put');
  const measured = await call('add_measurement',{
    branch:'main',baseRevisionId:revisionId,operationId:'measure',
    record:{id:'shelf-width',roomId:'library',classification:'measured',original:{value:94,unit:'in'},normalizedMm:2387.6},
  });
  assert.ok(measured.revisionId,JSON.stringify(measured));
  assert.notEqual(measured.revisionId,revisionId);
  assert.deepEqual(await scene(measured.revisionId),await scene(revisionId));
  assert.equal(writes.mock.callCount(),0);
  const door = await call('add_door',{
    branch:'main',baseRevisionId:measured.revisionId,operationId:'open',
    id:'entry',wallId:'library-wall-0',offsetMm:1200,widthMm:900,heightMm:2050,sillMm:0,
  });
  assert.ok(writes.mock.callCount()>0);
  assert.equal((await scene(door.revisionId)).model.openings[0].id,'entry');
});

test('a saved inline door retains its facing from MCP through the hosted 3D scene', async t => {
  const {call,scene,revisionId} = await newHome(t);
  const door = await call('add_door',{
    branch:'main',baseRevisionId:revisionId,operationId:'install-door',
    id:'entry',wallId:'library-wall-0',offsetMm:1200,widthMm:1600,
    heightMm:2050,sillMm:0,doorType:'inline-sliding',faceSide:'left',
  });
  const saved = await call('get_project_revision',{revisionId:door.revisionId});
  const state = await scene(door.revisionId);
  assert.deepEqual(state.model.openings, saved.state.model.openings);
  const viewer = createHouseModelScene({THREE});
  t.after(()=>viewer.dispose());
  const object = viewer.update(state.model,state).getObjectByName('opening:entry');
  assert.ok(object.getWorldDirection(new THREE.Vector3()).z<0);
  assert.deepEqual(object.children.map(c=>c.userData.inlineSlidingLeaf),[-1,1]);
});

test('the hosted plan reloads a saved MCP move and can reopen the original placement', {
  skip:!process.env.PLAYWRIGHT_MODULE, timeout:90000,
}, async t => {
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE);
  const {call,revisionId,env,read} = await newHome(t,{schemaVersion:1,
    assets:[{id:'oak',name:'Oak bench',widthMm:800,depthMm:400,heightMm:500}]});
  const placed = await call('place_furniture',{
    branch:'main',baseRevisionId:revisionId,operationId:'place',
    instance:{id:'seat',assetRevision:'oak',roomId:'library',xMm:1200,yMm:1250,zMm:0,yawDeg:0},
  });
  assert.ok(placed.revisionId,JSON.stringify(placed));
  const root = fileURLToPath(new URL('../',import.meta.url));
  const [bundle] = await build({root,configFile:false,envDir:false,publicDir:false,logLevel:'silent',
    build:{write:false,lib:{entry:root+'hosted/browser.mjs',formats:['es'],fileName:()=>'house-review.js'}}});
  const assets = {};
  function add(name,bytes) {
    assets['/app/'+name] = {body:bytes.toString('base64'),size:bytes.length,etag:'fixture'};
  }
  for (const chunk of bundle.output) add(chunk.fileName,Buffer.from(chunk.code));
  add('house.css',await readFile(root+'hosted/browser.css'));
  for (const file of ['brand.css',...brandFonts.map(name=>'brand/'+name),'brand/lockup.svg','brand/mark.svg','brand/icon-light.svg','brand/icon-dark.svg'])
    add(file,await readFile(root+'preview/'+file));
  env.APP_ASSETS = createAppAssets(assets);
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE,args:['--enable-unsafe-swiftshader']});
  t.after(()=>browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror',error=>errors.push(error.message));
  await page.route('**/*',async route=>{
    const url = new URL(route.request().url());
    if (url.origin!==origin || route.request().method()!=='GET') return route.abort();
    const response = await read(url);
    await route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),
      body:Buffer.from(await response.arrayBuffer())});
  });
  const plan = id => origin+'/birch?view=plan&scope=room%2Flibrary&revision='+encodeURIComponent(id);
  async function seatBounds() {
    const seat = page.locator('svg [data-instance-id="seat"]');
    return seat.evaluate(node=>{
      const {x,y,width,height} = node.getBBox();
      return [x+width/2,-y-height/2,width,height];
    },undefined,{timeout:10000});
  }
  await page.goto(plan(placed.revisionId));
  assert.deepEqual(await seatBounds(),[1200,1250,800,400]);
  const moved = await call('move_furniture',{branch:'main',baseRevisionId:placed.revisionId,
    operationId:'move',id:'seat',pose:{xMm:2500,yawDeg:90}});
  assert.ok(moved.revisionId,JSON.stringify(moved));
  await page.goto(plan(moved.revisionId));
  assert.deepEqual(await seatBounds(),[2500,1250,400,800]);
  await page.reload();
  assert.deepEqual(await seatBounds(),[2500,1250,400,800]);
  await page.goto(plan(placed.revisionId));
  assert.deepEqual(await seatBounds(),[1200,1250,800,400]);
  assert.deepEqual(errors,[]);
});
