import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

test('walkthrough bubbles follow the selected camera only while sharing the same room', {
  skip:!process.env.PLAYWRIGHT_MODULE,
}, async t=>{
  const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
  const {startLocalProject}=await import('../server/local-project.mjs');
  const directory=await mkdtemp(join(tmpdir(),'turnkey-walkthrough-presence-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const app=await startLocalProject({directory,projectId:'atelier',port:0});
  t.after(()=>app.close());
  const api=app.url+'/api/projects/atelier';
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==','base64');
  const image=await (await fetch(api+'/assets',{method:'POST',body:png,headers:{'Content-Type':'image/png'}})).json();
  const room={id:'sunroom',name:'Sunroom',levelId:'porch',polygonMm:[[0,0],[4500,0],[4500,3300],[0,3300]]};
  const setup=await fetch(api+'/setup',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
    branch:'main',operationId:'setup',floorPlan:{id:'plan',assetId:image.id,rooms:[{id:room.id,name:room.name,polygon:[[0,0],[1,0],[1,1]]}]},
    state:{viewer:{},design:{schemaVersion:1,geometryRevision:'frame',instances:[]},
      model:{schemaVersion:1,levels:[{id:'porch',name:'Porch',elevationMm:0}],rooms:[room],walls:[],openings:[]}},
  })});
  assert.ok(setup.ok,await setup.text());
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(()=>browser.close());
  const errors=[];
  async function open(name) {
    const page=await browser.newPage({viewport:{width:1100,height:720}});
    page.setDefaultTimeout(10000);
    page.on('pageerror',error=>errors.push(error.message));
    await page.goto(app.url+'/design.html?projectId=atelier&room=sunroom');
    await page.locator('#walkthrough summary').click();
    await page.locator('#presence-name').fill(name);
    await page.locator('#walkthrough summary').click();
    return page;
  }
  const leader=await open('Jo Park'),viewer=await open('Sam Reed');
  const bubble=viewer.getByRole('button',{name:'Follow Jo Park',exact:true});
  const stop=viewer.getByRole('button',{name:'Stop following Jo Park',exact:true});
  await bubble.press('Enter');
  await stop.waitFor();
  async function checkPresenceLayout() {
    const frame=await viewer.locator('#stage .tk-presence').boundingBox();
    const badge=await stop.boundingBox();
    assert.ok(Math.abs(badge.y-frame.y)<1,'the badge meets the top border');
    assert.ok(badge.x>=frame.x && badge.x+badge.width<frame.x+frame.width,'the badge clears both sides');
    const bubbles=viewer.locator('header .tk-peer');
    assert.equal(await bubbles.count(),2);
    for (const peer of await bubbles.all()) {
      const box=await peer.boundingBox();
      assert.ok(box.y+box.height<=frame.y && box.x>viewer.viewportSize().width/2 &&
        box.x+box.width<=viewer.viewportSize().width,'participants stay above the frame in the upper right');
    }
  }
  await checkPresenceLayout();
  const pixels=()=>document.querySelector('#stage canvas').toDataURL();
  const initial=await viewer.evaluate(pixels);
  const box=await leader.locator('#stage canvas').boundingBox();
  await leader.mouse.move(box.x+box.width/2,box.y+box.height/2);
  await leader.mouse.wheel(0,-180);
  await viewer.waitForFunction(before=>document.querySelector('#stage canvas').toDataURL()!==before,initial);
  assert.ok(await stop.isVisible());
  await viewer.locator('#walkthrough summary').click();
  await viewer.locator('#presence-name').press('Space');
  assert.ok(await stop.isVisible(),'typing in the name field does not toggle follow');
  await stop.click();
  await stop.waitFor({state:'hidden'});
  await bubble.press('Space');
  await stop.waitFor();
  await viewer.locator('#stage canvas').click({position:{x:10,y:10}});
  await stop.waitFor({state:'hidden'});
  await viewer.setViewportSize({width:390,height:844});
  await bubble.click();
  await stop.waitFor();
  assert.equal(await bubble.evaluate(node=>getComputedStyle(node).backgroundColor),
    await stop.evaluate(node=>getComputedStyle(node).backgroundColor),'hover preserves the leader color');
  await checkPresenceLayout();
  await leader.locator('#room').selectOption('');
  await stop.waitFor({state:'hidden'});
  assert.equal(await viewer.locator('header .tk-peer').count(),1,'only the local editor remains');
  assert.deepEqual(errors,[]);
});
