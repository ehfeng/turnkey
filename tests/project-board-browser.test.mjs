import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Optional real-browser acceptance test. Set PLAYWRIGHT_MODULE to the installed
// Playwright module and CHROMIUM_EXECUTABLE if Chromium is installed separately.
test('map a new room and recover a pending reference only for its editor and branch', {
  skip:!process.env.PLAYWRIGHT_MODULE,
}, async t=>{
  const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
  const {startLocalProject}=await import('../server/local-project.mjs');
  const directory=await mkdtemp(join(tmpdir(),'turnkey-room-board-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const app=await startLocalProject({directory,projectId:'sample',port:0});
  t.after(()=>app.close());
  const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1200,height:900}});
  page.setDefaultTimeout(10000);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  const entry=app.url+'/design.html?projectId=sample', api=app.url+'/api/projects/sample';
  async function snapshot(){
    const response=await fetch(api+'/branches/main/snapshot');
    assert.equal(response.status,200);
    return (await response.json()).revision;
  }
  const openReferences=async()=>{
    await page.getByRole('button',{name:'References',exact:true}).click();
    await page.getByRole('combobox',{name:'Room board',exact:true}).waitFor();
  };
  await page.goto(entry);
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==','base64');
  await page.locator('#setup-form [name=plan]').setInputFiles({name:'floor.png',mimeType:'image/png',buffer:png});
  const image=page.getByAltText('Floor plan for room mapping');
  await image.waitFor();
  const corners=page.locator('svg[aria-label="Mark each room corner on the floor plan"]');
  const {width,height}=await image.boundingBox();
  for(const [x,y] of [[.05,.05],[.95,.05],[.95,.95],[.05,.95]]) await corners.click({position:{x:x*width,y:y*height}});
  await page.getByRole('textbox',{name:'Mapped room name'}).fill('Library');
  await page.getByRole('textbox',{name:'Mapped room ID'}).fill('library');
  await page.getByRole('button',{name:'Add or update mapped room'}).click();
  const regions=JSON.parse(await page.locator('#setup-form [name=rooms]').inputValue());
  assert.equal(regions[0].id,'library');assert.equal(regions[0].polygon.length,4);
  await page.getByRole('button',{name:'Create project'}).click();
  await openReferences();
  await page.getByRole('button',{name:'Library',exact:true}).click();
  const first=await snapshot();
  assert.deepEqual(first.state.boards.floorPlans[0].rooms,regions);
  assert.equal(first.state.model.rooms[0].polygonMm,null);
  await page.locator('summary').filter({hasText:'Add reference'}).click();
  await page.getByRole('textbox',{name:'Title',exact:true}).fill('Reading lamp');
  await page.getByRole('textbox',{name:'Source URL',exact:true}).fill('https://shop.example/lamp');

  // Drop the first response after the server has committed. The retry must use
  // the same operation ID and return the original receipt.
  let originalBody;
  const savePath='**/tools/save_pins';
  await page.route(savePath,async route=>{
    originalBody=route.request().postDataJSON();
    const response=await route.fetch();assert.equal(response.status(),200);
    await route.abort('failed');
  });
  await page.getByRole('button',{name:'Save reference'}).click();
  await page.getByRole('button',{name:'Retry pending edit'}).waitFor();
  const saved=await snapshot();
  assert.equal(saved.state.boards.pins[0].title,'Reading lamp');
  await page.unroute(savePath);

  // While the real loopback host stays signed in as its local editor, present
  // the next page with a different session identity. Its drafts must be empty.
  await page.route('**/session',async route=>{
    const response=await route.fetch();
    await route.fulfill({response,json:{...await response.json(),editorId:JSON.stringify(['fixture','another-editor'])}});
  });
  await page.reload();await openReferences();
  assert.equal(await page.getByRole('button',{name:'Retry pending edit'}).count(),0);
  await page.getByRole('button',{name:'Library',exact:true}).click();
  await page.locator('summary').filter({hasText:'Add reference'}).click();
  assert.equal(await page.getByRole('textbox',{name:'Title',exact:true}).inputValue(),'');
  await page.unroute('**/session');

  await page.goto(entry+'&revision='+first.id+'&room=library');
  await openReferences();
  assert.equal(await page.locator('article[data-pin-id]').count(),0);
  assert.equal(await page.getByRole('button',{name:'Retry pending edit'}).count(),0);
  await page.goto(entry+'&room=library');await openReferences();
  const retryRequest=page.waitForRequest(req=>req.url().endsWith('/tools/save_pins')&&req.method()==='POST');
  await page.getByRole('button',{name:'Retry pending edit'}).click();
  assert.deepEqual((await retryRequest).postDataJSON(),originalBody);
  await page.locator('.turnkey-room-board [role=status]').filter({hasText:'Saved'}).waitFor();
  await page.locator('summary').filter({hasText:'Add reference'}).click();
  assert.equal(await page.getByRole('textbox',{name:'Title',exact:true}).inputValue(),'');
  const restored=await snapshot();
  assert.equal(restored.id,saved.id);assert.equal(restored.state.boards.pins.length,1);
  assert.deepEqual(errors,[]);
});
