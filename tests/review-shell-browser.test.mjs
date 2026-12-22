import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {BoxGeometry, Mesh, MeshStandardMaterial} from 'three';
import {build} from 'vite';
import {publicProjection} from '../hosted/worker-projection.mjs';

// The retained blue floor replaces the green measured floor. The second
// storey is red so a whole-house flash on a deep link can be detected.
function fixture(measured) {
  const floor = new Mesh(new BoxGeometry(4,.1,4), new MeshStandardMaterial({color:'#0000ff'}));
  floor.position.set(2,-.05,-2);
  floor.updateMatrix();
  const geometry = JSON.stringify(floor.toJSON());
  const assetRevision = createHash('sha256').update(geometry).digest('hex');
  const studio = {id:'studio',name:'Studio',levelId:'terrace',finishId:'grass',
    polygonMm:measured ? [[0,0],[4000,0],[4000,4000],[0,4000]] : null};
  const {scene} = publicProjection({
    model:{schemaVersion:1,levels:[{id:'terrace',name:'Terrace',elevationMm:0},{id:'loft',name:'Loft',elevationMm:3000}],
      finishes:[{id:'grass',color:'#00ff00'},{id:'red',color:'#ff0000'}],
      rooms:[studio,{id:'study',name:'Study',levelId:'loft',finishId:'red',polygonMm:[[6000,0],[10000,0],[10000,4000],[6000,4000]]}],
      walls:[],openings:[],meshes:[{id:'slab',roomId:studio.id,assetRevision,replaces:{group:'rooms',id:studio.id,record:studio}}]},
    design:{schemaVersion:1,geometryRevision:'terrace-test',instances:[]},
  });
  return {scene,geometry};
}

const browserTest = {skip:!process.env.PLAYWRIGHT_MODULE,timeout:60000};

async function reviewPage(t) {
  const entry = name=>fileURLToPath(new URL('../preview/'+name+'.mjs',import.meta.url));
  const bundled = await build({configFile:false,envFile:false,publicDir:false,logLevel:'silent',
    build:{write:false,lib:{entry:{stage:entry('project-stage'),navigation:entry('review-navigation')},
      formats:['es'],fileName:(_,key)=>key+'.js'}}});
  const files = new Map([bundled].flat().flatMap(b=>b.output.map(f=>['/'+f.fileName,f.code])));
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:600,height:400},reducedMotion:'reduce'});
  await page.route('http://review.test/**', route=>{
    const path = new URL(route.request().url()).pathname;
    if (path==='/') return route.fulfill({contentType:'text/html',body:'<main style="width:560px;height:360px"></main>'});
    return files.has(path) ? route.fulfill({contentType:'text/javascript',body:files.get(path)}) : route.abort();
  });
  return page;
}

test('review draws measured floors before retained assets, respects deep links and keeps a changed camera', browserTest, async t=>{
  const page = await reviewPage(t);
  for (const [scope,measured] of [['house',true],['level/terrace',true],['room/studio',true],['room/studio',false],['level/terrace',false]]) {
    await page.goto('http://review.test/?scope='+scope);
    const first = await page.evaluate(async ({scene,geometry})=>{
      const {createProjectStage} = await import('/stage.js');
      const {mountReviewNavigation} = await import('/navigation.js');
      const host = document.querySelector('main');
      const gate = Promise.withResolvers();
      const events = [];
      const stage = createProjectStage(host,{authored:true,floorNavigation:true,assetBase:'./blobs/',
        async fetchAsset(){
          events.push('request');
          await gate.promise;
          return new Response(geometry);
        }});
      const canvas = document.createElement('canvas');
      canvas.width=160;canvas.height=100;
      const ctx=canvas.getContext('2d',{willReadFrequently:true});
      const frames=[];
      stage.onFrame(()=>{
        ctx.drawImage(host.querySelector('canvas'),0,0,canvas.width,canvas.height);
        const {data} = ctx.getImageData(0,0,canvas.width,canvas.height);
        let red=0,green=0,blue=0;
        for(let i=0;i<data.length;i+=4){
          if(data[i]>Math.max(data[i+1],data[i+2])+50)red++;
          if(data[i+1]>Math.max(data[i],data[i+2])+50)green++;
          if(data[i+2]>Math.max(data[i],data[i+1])+50)blue++;
        }
        frames.push({red,green,blue});
      });
      const params=new URLSearchParams(location.search);
      const nav=mountReviewNavigation({host,stage,state:scene,params,onShell:()=>events.push('shell')});
      const id=params.get('scope').startsWith('room/')?'studio':null;
      window.floorPoint=()=>stage.project([2,0,-2]);
      window.finish=async ()=>{
        const initial=stage.readPose();
        stage.orbit(-35);
        const moved=stage.readPose();
        gate.resolve();
        await nav.ready;
        return {initial,moved,final:stage.readPose(),frames,complete:stage.status().complete,capture:stage.canCapture(scene,id)};
      };
      await new Promise(resolve=>requestAnimationFrame(resolve));
      return {frames,events,capture:stage.canCapture(scene,id)};
    },fixture(measured));
    assert.deepEqual(first.events,measured?['request','shell']:['request']);
    assert.equal(first.capture,false);
    const loading=page.getByRole('status').filter({hasText:'Loading details…'});
    assert.equal(await loading.isVisible(),measured);
    if(scope==='house'){
      assert.equal(await loading.evaluate(node=>getComputedStyle(node,'::before').animationName),'none');
      // Navigation and measurement stay usable during the partial draw.
      const button=name=>page.getByRole('button',{name,exact:true});
      await button('Measure distance').click();
      assert.ok(await page.getByText('Choose two points on the same floor.').isVisible());
      assert.ok(await loading.isVisible());
      await button('Plan').click();
      assert.ok(await loading.isHidden());
      await button('3D').click();
      assert.ok(await loading.isVisible());
    }
    if(measured){
      assert.ok(first.frames[0]?.green>100,scope+' shows a measured floor');
      assert.equal(first.frames[0].red>100,scope==='house',scope);
    }else assert.equal(first.frames.length,0,'no blank shell when a view has no measurements');
    async function checkWalkEntry(available) {
      const hint=await page.locator('main canvas').getAttribute('aria-label');
      const {x,y}=await page.evaluate(()=>window.floorPoint());
      await page.mouse.click(x,y);
      const exit=page.getByRole('button',{name:'Exit walkthrough'});
      assert.equal(await exit.isVisible(),available,'walkthrough needs the retained floor');
      assert.equal(hint.includes('enter the walkthrough'),available);
    }
    if(scope==='level/terrace' && measured) await checkWalkEntry(false);
    await page.getByRole('button',{name:'Fit view',exact:true}).click();
    const last=await page.evaluate(()=>window.finish());
    await loading.waitFor({state:'hidden'});
    assert.ok(last.complete && last.capture);
    assert.ok(last.frames.at(-1).blue>100 && last.frames.at(-1).green===0,'authored floor replaces measured floor in '+scope);
    if (scope!=='house') assert.ok(last.frames.every(frame=>frame.red===0),'never shows an unrelated floor');
    if (measured) {
      assert.notDeepEqual(last.initial,last.moved);
      assert.deepEqual(last.final,last.moved,'late geometry did not reset the orbit');
    }
    if(scope==='level/terrace' && measured) await checkWalkEntry(true);
  }
});

test('returning to 3D restores the shell orbit when details finished while Plan was open', browserTest, async t=>{
  const page = await reviewPage(t);
  await page.goto('http://review.test/');
  const result = await page.evaluate(async ({scene,geometry})=>{
    const {createProjectStage} = await import('/stage.js');
    const {mountReviewNavigation} = await import('/navigation.js');
    const host = document.querySelector('main');
    const shell = Promise.withResolvers(), assets = Promise.withResolvers();
    const stage = createProjectStage(host,{authored:true,floorNavigation:true,assetBase:'./blobs/',
      async fetchAsset(){await assets.promise;return new Response(geometry);}});
    const nav = mountReviewNavigation({host,stage,state:scene,onShell:shell.resolve});
    await shell.promise;
    const initial = stage.readPose();
    stage.orbit(-35);
    const moved = stage.readPose();
    const plan = nav.navigate('scope=house&view=plan');
    assets.resolve();
    await plan;
    const planVisible = host.dataset.reviewView==='plan' && !host.querySelector('.tk-review-loading');
    await nav.navigate('scope=house');
    return {initial,moved,planVisible,final:stage.readPose(),complete:stage.status().complete && stage.canCapture(scene,null)};
  },fixture(true));
  assert.ok(result.planVisible && result.complete);
  assert.notDeepEqual(result.initial,result.moved);
  assert.deepEqual(result.final,result.moved);
  await page.locator('.tk-review-loading').waitFor({state:'hidden'});
});

test('a pointer press interrupts the initial fit and an early orbit only saves default bounds', browserTest, async t=>{
  const page = await reviewPage(t);
  await page.emulateMedia({reducedMotion:'no-preference'});
  await page.goto('http://review.test/');
  const result = await page.evaluate(async ({scene,geometry})=>{
    const {createProjectStage} = await import('/stage.js');
    const host = document.querySelector('main');
    const saved = [];
    scene.model.meshes[0].positionMm = [16000,0,0];
    const start = ()=>createProjectStage(host,{authored:true,assetBase:'./blobs/',
      framingCache:{get:()=>null,set:(room,level,aspect,frame)=>saved.push(frame)},
      fetchAsset:async()=>new Response(geometry)});
    const stage = start();
    await stage.update(scene,null,{fitView:true});
    const before = stage.readPose();
    const canvas = host.querySelector('canvas');
    // Stop before OrbitControls tries to capture this synthetic pointer.
    canvas.addEventListener('pointerdown',e=>e.stopImmediatePropagation(),{capture:true,once:true});
    canvas.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));
    for (let i=0;i<5;i++) await new Promise(requestAnimationFrame);
    const pressed = stage.readPose();
    stage.fit(null);
    const fitted = stage.readPose();
    stage.dispose();
    const next = start();
    let orbit;
    await next.update(scene,null,{fitView:true,onShell(){next.orbit(40);orbit=next.readPose();}});
    const final = next.readPose();
    next.dispose();
    return {before,pressed,fitted,orbit,final,saved};
  },fixture(true));
  assert.notDeepEqual(result.before,result.fitted,'the retained asset requires a different fit');
  assert.deepEqual(result.pressed,result.before);
  assert.deepEqual(result.final,result.orbit);
  assert.equal(result.saved.length,2);
  assert.deepEqual(result.saved[1],result.saved[0]);
  assert.ok(result.saved[1].center.every((x,i)=>Math.abs(x-result.fitted.target[i])<1e-10));
  assert.ok(!('fadedWalls' in result.saved[1]));
});
