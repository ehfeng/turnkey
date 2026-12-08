import assert from 'node:assert/strict';
import test from 'node:test';
import {createServer} from 'node:http';
import {fileURLToPath} from 'node:url';
import {build} from 'vite';
import {BoxGeometry,Mesh,MeshStandardMaterial} from 'three';
import {createHash} from 'node:crypto';

test('place, turn, duplicate, undo, recover and reconcile a hand-placed layout', {
  skip:!process.env.PLAYWRIGHT_MODULE, timeout:90000,
},async t=>{
  const mesh=new Mesh(new BoxGeometry(.8,.5,.35),new MeshStandardMaterial());
  const bytes=JSON.stringify(mesh.toJSON()), hash=createHash('sha256').update(bytes).digest('hex');
  const state={model:{schemaVersion:1,levels:[{id:'wharf',name:'Wharf floor',elevationMm:0}],
    rooms:[{id:'studio',name:'Studio',levelId:'wharf',originMm:[1000,2000],yawDeg:90,
      polygonMm:[[1000,2000],[1000,6000],[-2000,6000],[-2000,2000]]}],walls:[],openings:[]},
    catalog:{schemaVersion:1,assets:[{id:'bench-v1',name:'Window bench',widthMm:800,depthMm:350,heightMm:500,
      sha256:hash,format:'three-object-json',placementEnvelope:{support:'floor',minMm:[-400,-175,0],maxMm:[400,175,500]}}]},
    design:{schemaVersion:1,geometryRevision:'version-a',instances:[]},records:{}};
  const out=await build({configFile:false,publicDir:false,logLevel:'silent',build:{write:false,minify:false,
    lib:{entry:fileURLToPath(new URL('../preview/house-review.mjs',import.meta.url)),formats:['es'],fileName:'review'},
    rolldownOptions:{output:{codeSplitting:false}}}});
  const bundle=out[0].output.find(x=>x.type==='chunk').code;
  const html=`<style>body{margin:0}main{position:relative;width:75vw;height:76vh}.review-layout{position:fixed;top:30px;right:0;width:23vw;z-index:8} .review-layout label{display:block}</style>
    <nav></nav><main></main><script type="module">
    import {mountHouseReview} from '/runtime.js';
    const state=${JSON.stringify(state)},base=structuredClone({design:state.design,catalog:state.catalog});
    window.saved=[];window.state=state;
    const service={editorId:'owner',load:async()=>base,review:async payload=>({summary:'Reviewed',payload}),
      save:async result=>{saved.push(result.payload);return{};},openSaved(){}};
    // Capture the public furniture-controller boundary while retaining all real
    // navigation, canvas and Plan controls; the room transport has its own test.
    import {mountReviewFurniture} from '/furniture.js';
    const app=await mountHouseReview({host:document.querySelector('main'),tools:document.querySelector('nav'),
      state,assetBase:'/blobs/',revisionId:'version-a',branch:'main',params:new URLSearchParams('scope=room/studio&view=plan')});
    let furniture;
    furniture=mountReviewFurniture({host:document.querySelector('main'),tools:document.querySelector('nav'),state,
      stage:app.stage,revisionId:'version-a',branch:'main',service,getParams:()=>app.navigation.getParams(),
      navigate:async p=>{await app.navigation.navigate(p);furniture.refresh();},onDraft:()=>{}});
    window.furniture=furniture;
    </script>`;
  const furnitureBuild=await build({configFile:false,publicDir:false,logLevel:'silent',build:{write:false,minify:false,
    lib:{entry:fileURLToPath(new URL('../preview/review-furniture.mjs',import.meta.url)),formats:['es'],fileName:'furniture'},
    rolldownOptions:{output:{codeSplitting:false}}}});
  const furnitureJS=furnitureBuild[0].output.find(x=>x.type==='chunk').code;
  const server=createServer((req,res)=>{
    const scripts={'/runtime.js':bundle,'/furniture.js':furnitureJS};
    if(scripts[req.url]){res.setHeader('Content-Type','application/javascript');res.end(scripts[req.url]);}
    else if(req.url==='/blobs/'+hash){res.setHeader('Content-Type','application/json');res.end(bytes);}
    else{res.setHeader('Content-Type','text/html');res.end(html);}
  });
  await new Promise((o,e)=>server.listen(0,'127.0.0.1',o).once('error',e));
  t.after(()=>server.close());
  const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE,headless:true,
    args:['--enable-unsafe-swiftshader','--use-angle=swiftshader']});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1200,height:800}});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto('http://127.0.0.1:'+server.address().port);
  const btn=(name)=>page.getByRole('button',{name,exact:true});
  async function at(x,y){
    return page.locator('svg[data-level-id="wharf"]').evaluate((el,[x,y])=>{
      const p=new DOMPoint(x,-y).matrixTransform(el.getScreenCTM());return {x:p.x,y:p.y};
    },[x,y]);
  }
  async function act(name,x,y,angle=0){
    await btn(name).click();await page.waitForSelector('main[data-review-placing]');
    const pt=await at(x,y);await page.mouse.move(pt.x,pt.y);
    const ghost=page.locator('svg polygon[stroke="#075f48"]');await ghost.waitFor();
    const before=await ghost.getAttribute('points');
    if(angle){await page.mouse.wheel(0,angle);await page.waitForFunction(v=>document.querySelector('svg polygon[stroke="#075f48"]').getAttribute('points')!==v,before);}
    await page.mouse.click(pt.x,pt.y);await page.waitForFunction(()=>!document.querySelector('main').hasAttribute('data-review-placing'));
    await page.waitForFunction(()=>!document.querySelector('.review-layout').hasAttribute('aria-busy'));
  }
  await btn('Furniture').click();await act('Place',-500,4000,60);
  let items=await page.evaluate(()=>state.design.instances);assert.equal(items.length,1);
  assert.equal(items[0].yawDeg,15);assert.ok(Math.abs(items[0].xMm-2000)<15);assert.ok(Math.abs(items[0].yMm-1500)<15);
  const id=items[0].id;
  await act('Duplicate',-500,5300,-60);items=await page.evaluate(()=>state.design.instances);
  assert.equal(items.length,2,await page.locator('.review-layout>output').innerText());assert.notEqual(items[1].id,id);assert.equal(items[1].yawDeg,0);
  await btn('Undo').click();await page.waitForFunction(()=>state.design.instances.length===1);
  await btn('Move').click();await page.keyboard.press('Escape');assert.equal(await page.locator('main[data-review-placing]').count(),0);
  await act('Move',-600,4200);assert.equal(await page.evaluate(()=>state.design.instances[0].id),id);
  await page.reload();await btn('Furniture').click();await page.waitForFunction(()=>state.design.instances[0]?.id===undefined?false:true);
  assert.equal(await page.evaluate(()=>state.design.instances[0].id),id);
  await page.getByLabel('Share layout draft with this review').check();
  const local=await page.evaluate(()=>furniture.sharedDraft());
  const alternative=structuredClone(local);alternative.edits[1].pose.xMm=350;
  await page.evaluate(d=>furniture.receiveDraft(d),alternative);
  await btn('Keep my draft').click();
  assert.deepEqual(await page.evaluate(()=>furniture.sharedDraft()),local);
  alternative.edits[1].pose.xMm=450;
  await page.evaluate(d=>furniture.receiveDraft(d),alternative);await btn('Use shared draft').click();
  await page.waitForFunction(()=>state.design.instances[0].xMm===450);
  await page.getByLabel('Save as alternative').fill('Window option');
  await btn('Review layout').click();await btn('Save reviewed layout').click();
  await page.waitForFunction(()=>saved.length===1);
  assert.equal(await page.evaluate(()=>saved[0].alternative),'Window option');
  assert.equal(await page.evaluate(()=>saved[0].edits[1].pose.xMm),450);
  assert.deepEqual(errors,[]);
});
