import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {BoxGeometry,Group,Mesh} from 'three';
import {build} from 'vite';
import {publicGeometry,publicProjection} from '../hosted/worker-projection.mjs';

function fixture() {
  const cabinet=new Mesh(new BoxGeometry(1,.8,.5));
  cabinet.name='Private cabinet name';
  cabinet.position.set(1,.4,-1);
  const root=new Group();
  root.add(cabinet);
  root.updateMatrixWorld();
  const built='a'.repeat(64), other='b'.repeat(64), movable='c'.repeat(64);
  const polygonMm=[[0,0],[4000,0],[4000,3000],[0,3000]];
  const {scene}=publicProjection({
    model:{schemaVersion:1,levels:[{id:'gallery',name:'Gallery',elevationMm:0},{id:'loft',name:'Loft',elevationMm:2900}],
      rooms:[{id:'workshop',name:'Workshop',levelId:'gallery',polygonMm},{id:'attic',name:'Attic',levelId:'loft',polygonMm}],
      walls:[],openings:[],meshes:[
        {id:'joinery',roomId:'workshop',positionMm:[3000,1000,0],yawDeg:90,assetRevision:built},
        {id:'storage',roomId:'attic',positionMm:[1200,1200,0],assetRevision:other}]},
    design:{schemaVersion:1,geometryRevision:'built',instances:[
      {id:'seat',roomId:'workshop',assetRevision:'oak',xMm:900,yMm:1000,zMm:0,yawDeg:0}]},
    catalog:{assets:[{id:'oak',sha256:movable,widthMm:600,depthMm:400,heightMm:450}]},
  });
  return {state:scene,built,movable,geometry:publicGeometry(root.toJSON()),chair:new Mesh(new BoxGeometry(.6,.45,.4)).toJSON()};
}

test('direct plans show fixed source bounds beneath movable pieces with and without WebGL', {
  skip:!process.env.PLAYWRIGHT_MODULE,timeout:60000,
},async t=>{
  const entry=file=>fileURLToPath(new URL('../'+file+'.mjs',import.meta.url));
  const [bundle]=await build({configFile:false,envDir:false,publicDir:false,logLevel:'silent',
    build:{write:false,lib:{entry:{review:entry('preview/house-review'),fallback:entry('hosted/browser-fallback')},
      formats:['es'],fileName:(_,key)=>key+'.js'}}});
  const files=new Map(bundle.output.map(chunk=>['/'+chunk.fileName,chunk.code]));
  const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE,args:['--enable-unsafe-swiftshader']});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:920,height:640}});
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.setDefaultTimeout(10000);
  await page.route('**/*',route=>{
    const path=new URL(route.request().url()).pathname;
    if(path==='/')return route.fulfill({contentType:'text/html',body:'<nav></nav><main style="position:relative;width:900px;height:620px"></main>'});
    return files.has(path)?route.fulfill({contentType:'text/javascript',body:files.get(path)}):route.abort();
  });
  const {built,movable,...data}=fixture();
  for(const fallback of [false,true]){
    await page.goto('http://plan.test/?view=plan&scope=room/workshop');
    await page.evaluate(async ({fallback,built,movable,state,geometry,chair})=>{
      const gate=Promise.withResolvers();
      window.release=gate.resolve;
      window.requested=[];
      const options={host:document.querySelector('main'),tools:document.querySelector('nav'),state,
        projectId:'barn',revisionId:'revision',assetUrl:hash=>hash,async fetchAsset(hash){
          requested.push(hash);
          if(hash===movable)return Response.json(chair);
          await gate.promise;
          return hash===built?Response.json(geometry):new Response(null,{status:404});
        }};
      window.app=fallback?(await import('/fallback.js')).mountFallbackReview(options)
        :await (await import('/review.js')).mountHouseReview(options);
    },{fallback,built,movable,...data});
    const seat=page.locator('[data-instance-id="seat"]'), bounds=page.locator('[data-source-footprint]');
    await seat.waitFor();
    assert.deepEqual(await page.locator('.tk-dimensions text').allTextContents(),['4000 mm','3000 mm']);
    assert.equal(await bounds.count(),0);
    assert.deepEqual(await page.evaluate(()=>requested),[built]);
    // A 3D request made while Plan is loading must share its in-flight asset.
    if(!fallback){
      await page.getByRole('button',{name:'3D',exact:true}).click();
      await page.waitForFunction(hash=>requested.includes(hash),movable);
      await page.evaluate(()=>release());
      await page.locator('.tk-review-loading').waitFor({state:'hidden'});
      assert.equal(await page.evaluate(()=>app.stage.status().complete),true);
    } else await page.evaluate(()=>release());
    await page.evaluate(()=>app.restore(new URLSearchParams('view=plan&scope=level/gallery')));
    await bounds.waitFor();
    assert.equal(await bounds.getAttribute('points'),'1750,-1500 2250,-1500 2250,-2500 1750,-2500');
    assert.equal(await bounds.getAttribute('data-instance-id'),null);
    assert.equal(await bounds.textContent(),'Model object · Read-only bounds · 500 mm × 1000 mm');
    assert.equal(await seat.count(),1);
    assert.deepEqual(await page.evaluate(()=>requested),fallback?[built]:[built,movable]);
    // A missing asset on another floor leaves the room outline usable.
    await page.getByRole('combobox',{name:'Floor'}).selectOption('loft');
    await page.getByRole('button',{name:'Attic'}).press('Enter');
    await page.locator('[data-review-scope="room/attic"]').waitFor();
    assert.equal(await bounds.count(),0);
    assert.equal(await seat.count(),0);
  }
  assert.deepEqual(errors,[]);
});
