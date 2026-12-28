import assert from 'node:assert/strict';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {build} from 'vite';

test('a self-contained 3D comparison keeps the camera and canvas while switching saved designs', {
  skip:!process.env.PLAYWRIGHT_MODULE, timeout:60000,
}, async t => {
  const entry = fileURLToPath(new URL('../preview/comparison-stage.mjs',import.meta.url));
  const [bundle] = await build({configFile:false,publicDir:false,logLevel:'silent',
    build:{write:false,lib:{entry,name:'Comparison',formats:['iife']}}});
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:375,height:510},hasTouch:true});
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror',error=>errors.push(error.message));
  await page.setContent('<main style="height:320px"></main><input>');
  await page.addScriptTag({content:bundle.output.find(file=>file.type==='chunk').code});
  await page.evaluate(async () => {
    window.fetches = 0;
    window.fetch = () => { fetches++; throw Error('Unexpected asset request'); };
    window.host = document.querySelector('main');
    const roomId = 'print-room';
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
