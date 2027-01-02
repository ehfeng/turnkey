import assert from 'node:assert/strict';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {build} from 'vite';
import {comparisonRoomId, comparisonScene} from '../server/comparison-scene.mjs';

const browserTest = {skip:!process.env.PLAYWRIGHT_MODULE, timeout:60000};

async function fixture(t, deviceScaleFactor = 1) {
  const entry = fileURLToPath(new URL('../preview/comparison-stage.mjs',import.meta.url));
  const [bundle] = await build({configFile:false,publicDir:false,logLevel:'silent',
    build:{write:false,lib:{entry,name:'Comparison',formats:['iife']}}});
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:375,height:510},hasTouch:true,deviceScaleFactor});
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror',error=>errors.push(error.message));
  await page.setContent('<main style="height:320px"></main><input>');
  await page.addScriptTag({content:bundle.output.find(file=>file.type==='chunk').code});
  await page.evaluate(async () => {
    window.fetches = 0;
    window.fetch = () => { fetches++; throw Error('Unexpected asset request'); };
    window.host = document.querySelector('main');
    window.roomId = 'print-room';
    window.states = [900,3200].map(xMm=>({
      model:{schemaVersion:1,levels:[{id:'loft',name:'Loft',elevationMm:0}],
        rooms:[{id:roomId,name:'Print room',levelId:'loft',polygonMm:[[0,0],[4200,0],[4200,3000],[0,3000]]}],
        walls:[{id:'rear',roomIds:[roomId],startMm:[0,3000],endMm:[4200,3000],thicknessMm:150,heightMm:2800}],
        openings:[]},
      catalog:{assets:[{id:'press',format:'turnkey-measured-box',
        placementEnvelope:{support:'floor',minMm:[-600,-400,0],maxMm:[600,400,1000]}}]},
      design:{schemaVersion:1,geometryRevision:'loft',instances:[{
        id:'floor-press',roomId,assetRevision:'press',xMm,yMm:1400,zMm:0,yawDeg:0}]},
    }));
  });
  return {page,errors};
}

test('comparison stills release WebGL and open the selected design at the same pose', browserTest, async t => {
  const {page,errors} = await fixture(t,2);
  const original = await page.evaluate(() => states[0]);
  const {model} = original;
  model.levels[0].elevationMm = 1700;
  model.finishes = [{id:'ochre',color:'#cc6633'},{id:'blue',color:'#88bbff'}];
  model.walls = model.rooms[0].polygonMm.map((startMm,i,points) => ({
    id:'room-wall-'+i, roomIds:[model.rooms[0].id], startMm, endMm:points[(i+1)%points.length],
    thicknessMm:150, heightMm:2800, finishId:i === 2 ? 'blue' : 'ochre',
  }));
  model.openings = [{id:'street-window',kind:'window',wallId:model.walls[0].id,
    offsetMm:1350,widthMm:1500,sillMm:900,heightMm:1200}];
  const edited = structuredClone(original);
  const repainted = edited.model.walls.shift();
  edited.model.walls.push({...repainted, finishId:'blue'});
  const pair = comparisonScene({state:original}, {state:edited}, model.rooms[0].id);
  assert.equal(pair[0].model.openings[0].wallId,'wall');
  assert.equal(pair[1].model.openings[0].wallId,'wall3');
  await page.evaluate(({pair, comparisonRoomId}) => {
    window.states = pair;
    window.roomId = comparisonRoomId;
  },{pair, comparisonRoomId});
  const stills = await page.evaluate(async () => {
    const contexts = new Set();
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function(type,...args) {
      const context = getContext.call(this,type,...args);
      if (type === 'webgl2') contexts.add(context);
      return context;
    };
    window.pair = await Comparison.renderComparisonStills(states,roomId);
    HTMLCanvasElement.prototype.getContext = getContext;
    const [gl] = contexts;
    return {contexts:contexts.size, lost:gl.isContextLost(), attached:document.querySelectorAll('canvas').length,
      size:[gl.canvas.width,gl.canvas.height], distinct:pair.images[0]!==pair.images[1]};
  });
  assert.deepEqual(stills,{contexts:1,lost:true,attached:0,size:[960,640],distinct:true});
  const pose = await page.evaluate(() => pair.pose);
  assert.ok(pose.target.every((value,i) => Math.abs(value-[2.1,3.1,-.075][i]) < 1e-8));
  assert.ok(pose.position[2] < pose.target[2] && pose.position[2] > -3, 'camera faces the wall from inside the loft');
  const changedPixels = await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 960;
    canvas.height = 640;
    const ctx = canvas.getContext('2d',{willReadFrequently:true});
    const [before,after] = await Promise.all(pair.images.map(async src => {
      const image = new Image();
      image.src = src;
      await image.decode();
      ctx.drawImage(image,0,0);
      return ctx.getImageData(0,0,canvas.width,canvas.height).data;
    }));
    let count = 0;
    for (let i = 0; i < before.length; i += 4) {
      if (Math.abs(before[i]-after[i])+Math.abs(before[i+1]-after[i+1])+Math.abs(before[i+2]-after[i+2]) > 60) count++;
    }
    return count / (canvas.width * canvas.height);
  });
  assert.ok(changedPixels > .15, `wall paint changes ${Math.round(changedPixels * 100)}% of the image`);
  const same = await page.evaluate(async () => {
    host.style.width = '480px';
    window.app = await Comparison.mountComparisonStage(host,states,roomId,{selected:1,pose:pair.pose});
    const initial = app.canvas.toDataURL()===pair.images[1];
    await app.select(0);
    return [initial,app.canvas.toDataURL()===pair.images[0]];
  });
  assert.deepEqual(same,[true,true]);
  // Matching the short edge means that changing orientation keeps the same
  // camera distance when fitting the same subject.
  await page.evaluate(()=>{Object.assign(host.style,{width:'320px',height:'480px'});});
  await page.waitForFunction(()=>app.canvas.width===640 && app.canvas.height===960);
  assert.ok(await page.evaluate(()=>{
    app.reset();
    return app.readPose().position.every((value,i)=>Math.abs(value-pair.pose.position[i])<1e-8);
  }));
  await page.locator('canvas').press('Shift+ArrowLeft');
  const rotated = await page.evaluate(()=>app.readPose());
  assert.notDeepEqual(rotated,await page.evaluate(()=>pair.pose));
  await page.evaluate(()=>{Object.assign(host.style,{width:'480px',height:'320px'});});
  await page.waitForFunction(()=>app.canvas.width===960 && app.canvas.height===640);
  assert.deepEqual(await page.evaluate(()=>app.readPose()),rotated);
  assert.ok(await page.evaluate(async () => {
    const pose = app.readPose(), rotatedImage = app.canvas.toDataURL();
    app.dispose();
    const latest = await Comparison.renderComparisonStills(states,roomId,{pose});
    return latest.images[0]===rotatedImage && latest.images[1]!==pair.images[1] && fetches===0;
  }));
  assert.deepEqual(errors,[]);
});

test('a self-contained 3D comparison keeps the camera and canvas while switching saved designs', browserTest, async t => {
  const {page,errors} = await fixture(t);
  await page.evaluate(async () => {
    window.app = await Comparison.mountComparisonStage(host,states,roomId);
    const original = host.querySelector('canvas');
    window.pixels = () => original.toDataURL();
    window.initial = pixels();
  });
  const canvas = page.locator('canvas');
  assert.match(await canvas.getAttribute('aria-label'),/3D design A/);
  assert.equal(await canvas.evaluate(node=>node.style.touchAction),'none');
  await page.keyboard.press('Tab');
  await page.locator('[data-tk-shortcut="camera.pan"]').waitFor();
  for (const key of ['ArrowLeft','Shift+ArrowDown','+','-']) {
    await page.evaluate(()=>{window.before=pixels();});
    await page.keyboard.press(key);
    assert.ok(await page.evaluate(()=>pixels()!==before), key);
  }
  await page.locator('[data-tk-shortcut="camera.pan"]').waitFor({state:'hidden'});
  await page.evaluate(()=>{window.moved=pixels();});
  await page.locator('input').press('ArrowLeft');
  await page.locator('input').press('Home');
  assert.ok(await page.evaluate(()=>pixels()===moved && moved!==initial),'other controls keep their keys');
  await page.evaluate(()=>app.select(1));
  assert.match(await canvas.getAttribute('aria-label'),/3D design B/);
  assert.ok(await page.evaluate(()=>pixels()!==moved),'the furniture moved');
  await page.evaluate(()=>app.select(0));
  assert.ok(await page.evaluate(()=>pixels()===moved),'the original angle and framing survive');
  await canvas.press('Home');
  assert.ok(await page.evaluate(()=>pixels()===initial));
  await page.mouse.move(190,180);
  await page.mouse.down();
  await page.mouse.move(230,210,{steps:4});
  await page.mouse.up();
  assert.ok(await page.evaluate(()=>pixels()!==initial),'native pointer orbit');
  await page.evaluate(()=>app.reset());
  assert.ok(await page.evaluate(()=>pixels()===initial));
  await page.mouse.wheel(0,-150);
  await page.waitForFunction(()=>pixels()!==initial);
  await page.evaluate(()=>app.reset());
  const touch=await page.context().newCDPSession(page);
  const gesture=(type,points)=>touch.send('Input.dispatchTouchEvent',{type,
    touchPoints:points.map((x,id)=>({id,x,y:160}))});
  await gesture('touchStart',[120,230]);
  await gesture('touchMove',[100,250]);
  await gesture('touchMove',[80,270]);
  await gesture('touchEnd',[]);
  await touch.detach();
  await page.waitForFunction(()=>pixels()!==initial);
  await page.evaluate(async()=>{
    await Promise.all([app.select(1),app.select(0)]);
    host.addEventListener('webglcontextlost',()=>{window.lost=true;},{capture:true,once:true});
    host.querySelector('canvas').getContext('webgl2').getExtension('WEBGL_lose_context').loseContext();
  });
  assert.match(await canvas.getAttribute('aria-label'),/3D design A/);
  await page.waitForFunction(()=>window.lost);
  await page.evaluate(async()=>{
    const pending=app.select(1);
    app.dispose();
    await pending;
  });
  assert.equal(await canvas.count(),0);
  const outcomes=await page.evaluate(async()=>{
    const result=[];
    const abort=new AbortController();
    const loading=Comparison.mountComparisonStage(host,states,null,{signal:abort.signal});
    abort.abort();
    try { await loading; } catch(error) { result.push(error.name); }
    const assets=structuredClone(states);
    assets[0].catalog.assets[0].format='three-object-json';
    assets[0].catalog.assets[0].sha256='a'.repeat(64);
    try { await Comparison.mountComparisonStage(host,assets); } catch { result.push('unavailable'); }
    const context=HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext=function(type,...args) {
      return type==='webgl2'?null:context.call(this,type,...args);
    };
    try { await Comparison.mountComparisonStage(host,states); } catch(error) { result.push(error.code); }
    return [result,host.childElementCount,fetches];
  });
  assert.deepEqual(outcomes,[['AbortError','unavailable','webgl_unavailable'],0,0]);
  assert.deepEqual(errors,[]);
});
