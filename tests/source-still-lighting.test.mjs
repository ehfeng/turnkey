import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {Group,Mesh,MeshStandardMaterial,SphereGeometry} from 'three';
import {captureSourceStill,prepareStillLighting} from '../server/authoring-still.mjs';
import {sourcePreviewOutput} from '../server/authoring-output.mjs';
import {lightingCache,lightingPath,stillLighting} from '../server/still-lighting.mjs';
import {lightingBytes} from '../preview/still-lighting.mjs';

test('reflection preparation shares one bounded result, retries failures and rejects truncated data',async()=>{
  let attempts=0;
  const pixels=Buffer.alloc(lightingBytes);
  const load=lightingCache(async()=>{
    attempts++;
    if (attempts===1) throw Error('abandoned browser');
    if (attempts===2) return pixels.subarray(1);
    return pixels;
  });
  assert.deepEqual(await Promise.all([load(),load()]),[undefined,undefined]);
  assert.equal(attempts,1);
  assert.equal(await load(),undefined);
  assert.equal(await load(),pixels);
  assert.equal(await load(),pixels);
  assert.equal(attempts,3);
});

test('the optional lighting hint considers only a matching rig and starts one preparation',()=>{
  const hint=sigma=>Buffer.from(JSON.stringify({userData:{turnkeyRoomEnvironment:{matteScale:.4,sigma}}}));
  let attempts=0;
  const load=launch=>{assert.equal(typeof launch,'function');attempts++;};
  prepareStillLighting([Buffer.from('{}'),hint(.041)],load);
  assert.equal(attempts,0);
  prepareStillLighting([hint(.09),hint(.04),hint(.04)],load);
  assert.equal(attempts,1);
});

async function fixture(sigma) {
  const rig=new Group();
  rig.userData.turnkeyRoomEnvironment={sigma,matteScale:.4,reflectiveMetalness:.3};
  for (let i=0;i<3;i++) {
    const ball=new Mesh(new SphereGeometry(.6,24,12),
      new MeshStandardMaterial({color:0xddbb88,metalness:i/2,roughness:.12+i*.32}));
    ball.position.set(1+i*1.5,.65,-1-i*.5);
    rig.add(ball);
  }
  rig.updateMatrixWorld(true);
  const bytes=Buffer.from(JSON.stringify(rig.toJSON()));
  const assetRevision=createHash('sha256').update(bytes).digest('hex');
  const state={model:{schemaVersion:1,levels:[{id:'deck',name:'Deck',elevationMm:0}],
    rooms:[{id:'booth',name:'Booth',levelId:'deck',polygonMm:[[0,0],[5000,0],[5000,3000],[0,3000]]}],
    walls:[],openings:[],meshes:[{id:'samples',roomId:'booth',assetRevision,editableParameters:[]}]},
    design:{schemaVersion:1,geometryRevision:'display',instances:[]}};
  return (await sourcePreviewOutput({state,blobs:new Map([[assetRevision,bytes]])})).files;
}

test('a fitted still draws once and preserves exact pixels with generated, cached and unavailable lighting',{
  skip:!process.env.TURNKEY_SOURCE_BROWSER,timeout:120000,
},async t=>{
  const {chromium}=await import('playwright-core');
  const browser=await chromium.launch({headless:true,chromiumSandbox:true,executablePath:process.env.TURNKEY_SOURCE_BROWSER,
    args:['--enable-unsafe-swiftshader','--use-angle=swiftshader','--disable-background-networking']});
  t.after(()=>browser.close());
  const origin='https://turnkey-render.invalid';
  const files=await fixture(.04);
  async function draw({still=false,short=false,input=files}={}) {
    const page=await browser.newPage({viewport:{width:640,height:480},serviceWorkers:'block'});
    let requests=0;
    try {
      await page.addInitScript(()=>{
        const metrics=window.metrics={frames:0,environment:0};
        window.__THREE_DEVTOOLS__=new EventTarget();
        window.__THREE_DEVTOOLS__.addEventListener('observe',({detail:renderer})=>{
          if(!renderer.isWebGLRenderer)return;
          const render=renderer.render;
          renderer.render=function(...args){
            if (this.getRenderTarget()) metrics.environment++;
            else metrics.frames++;
            return render.apply(this,args);
          };
        });
      });
      await page.route('**/*',async route=>{
        const url=new URL(route.request().url()),name=url.pathname.slice(1);
        if (url.origin!==origin) return route.abort();
        if (url.pathname===lightingPath) {
          requests++;
          const body=short?Buffer.alloc(1):await stillLighting(browser);
          return body ? route.fulfill({body,contentType:'application/octet-stream'}) : route.abort();
        }
        if (!input.has(name)) return route.abort();
        const contentType={'index.html':'text/html','viewer.js':'text/javascript','viewer.css':'text/css'}[name]??'application/json';
        return route.fulfill({body:input.get(name),contentType});
      });
      await page.goto(origin+'/index.html?scope=room%2Fbooth&orbitDeg=90'+(still?'&still=1':''));
      await page.locator('#status').waitFor({state:'hidden'});
      const result=await page.evaluate(async()=>{
        const copy=document.createElement('canvas');
        copy.width=640;copy.height=480;
        const ctx=copy.getContext('2d');
        ctx.drawImage(document.querySelector('canvas'),0,0);
        const bytes=ctx.getImageData(0,0,640,480).data;
        const digest=await crypto.subtle.digest('SHA-256',bytes);
        return {...window.metrics,pixels:Array.from(new Uint8Array(digest))};
      });
      return {...result,requests};
    } finally {await page.close();}
  }
  const interactive=await draw();
  assert.equal(interactive.requests,0);
  assert.ok(interactive.frames>=2 && interactive.environment>0);
  const pending=prepareStillLighting(files);
  assert.ok(pending);
  assert.equal((await pending).length,lightingBytes);
  assert.equal(stillLighting(browser),pending);
  const prepared=await draw({still:true});
  assert.equal(prepared.requests,1);
  assert.equal(prepared.frames,1);
  assert.equal(prepared.environment,0);
  assert.deepEqual(prepared.pixels,interactive.pixels);
  const fallback=await draw({still:true,short:true});
  assert.equal(fallback.frames,1);
  assert.ok(fallback.environment>0);
  assert.deepEqual(fallback.pixels,interactive.pixels);
  const different=await draw({still:true,input:await fixture(.09)});
  assert.equal(different.requests,0);
  assert.ok(different.environment>0);
  assert.notDeepEqual(different.pixels,interactive.pixels);
});


test('the sandbox serves the public reflection once, independent of the retained file map',{
  skip:!process.env.TURNKEY_SOURCE_BROWSER,
},async()=>{
  const script=`(async()=>{
    const get=()=>fetch('${lightingPath}').then(r=>r.arrayBuffer()).then(b=>b.byteLength).catch(()=>0);
    const bytes=await get(), second=await get();
    if(bytes!==${lightingBytes}||second) {
      document.querySelector('#status').textContent='Preview unavailable.';
      return;
    }
    document.querySelector('canvas').getContext('2d').fillRect(0,0,640,480);
    document.querySelector('#status').hidden=true;
  })();`;
  const html='<main><canvas width="640" height="480"></canvas></main><p id="status">Loading</p><script src="viewer.js"></script>';
  const files=new Map([['index.html',html],['viewer.js',script],[lightingPath.slice(1),'replacement']]);
  assert.equal((await captureSourceStill(files)).mimeType,'image/jpeg');
});
