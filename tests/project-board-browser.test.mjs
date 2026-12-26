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
  await page.getByRole('button',{name:'Renovation plan'}).press('Enter');
  await page.getByText('Plan the work in order').waitFor();
  await page.keyboard.press('Escape');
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
  const library=page.getByRole('button',{name:'Library',exact:true});
  await library.press('Enter');
  await library.focus();
  const boardHints=page.locator('.board-plan .tk-key-hint');
  await boardHints.waitFor({state:'hidden'});
  const showHints=page.getByRole('button',{name:'Show hints'});
  await showHints.waitFor();
  assert.equal((await showHints.boundingBox()).y,(await page.locator('#model-info').boundingBox()).y);
  await showHints.click();
  await library.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await boardHints.waitFor();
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

test('the viewer skips superseded rooms and draws retained meshes for exact revisions', {
  skip:!process.env.PLAYWRIGHT_MODULE,
}, async t=>{
  const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
  const {startLocalProject}=await import('../server/local-project.mjs');
  const {DatabaseSync}=await import('node:sqlite');
  const {writeFile}=await import('node:fs/promises');
  const {createHash}=await import('node:crypto');
  const THREE=await import('three');
  const directory=await mkdtemp(join(tmpdir(),'turnkey-exact-mesh-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const app=await startLocalProject({directory,projectId:'studio',port:0});
  t.after(()=>app.close());
  const db=new DatabaseSync(join(directory,'project.sqlite'));
  t.after(()=>db.close());
  async function retainMesh(color) {
    const mesh=new THREE.Mesh(new THREE.BoxGeometry(1,1,1),new THREE.MeshBasicMaterial({color}));
    const data=Buffer.from(JSON.stringify(mesh.toJSON()));
    const hash=createHash('sha256').update(data).digest('hex');
    await writeFile(join(directory,'blobs',hash),data);
    db.prepare('INSERT INTO project_retained_blobs(project,sha256,mime_type,byte_length) VALUES (?,?,?,?)').run('studio',hash,'application/json',data.length);
    return hash;
  }
  const api=app.url+'/api/projects/studio';
  async function post(path,body,type='application/json') {
    const response=await fetch(api+path,{method:'POST',headers:{'Content-Type':type},body:type==='application/json'?JSON.stringify(body):body});
    const result=await response.json();assert.ok(response.ok,JSON.stringify(result));return result;
  }
  const red=await retainMesh(0xff0000),blue=await retainMesh(0x0000ff),
    yellow=await retainMesh(0xffff00),green=await retainMesh(0x00ff00);
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==','base64');
  const image=await post('/assets',png,'image/png');
  const rooms=[['studio','Studio'],['hall','Hall'],['den','Den']].map(([id,name])=>({
    id,name,levelId:'ground',polygonMm:[[-600,-600],[600,-600],[600,600],[-600,600]],
  }));
  const setup=await post('/setup',{branch:'main',operationId:'setup',floorPlan:{id:'plan',assetId:image.id,
    rooms:rooms.map(({id,name})=>({id,name,polygon:[[0,0],[1,0],[1,1]]}))},
    state:{viewer:{},design:{schemaVersion:1,geometryRevision:'reference',instances:[]},
      model:{schemaVersion:1,levels:[{id:'ground',name:'Ground',elevationMm:0}],rooms,walls:[],openings:[],
        meshes:rooms.map(({id},i)=>({id:'mesh-'+id,roomId:id,assetRevision:['catalog-mesh',yellow,green][i],editableParameters:[]}))},
      catalog:{assets:[{id:'catalog-mesh',sha256:red}]}}});
  const revision=await (await fetch(api+'/revisions/'+setup.revisionId)).json();
  const changed=structuredClone(revision.state);changed.catalog.assets[0].sha256=blue;
  await post('/commits',{branch:'main',operationId:'update-catalog',expectedHeadRevisionId:revision.id,state:changed});
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1100,height:700}});
  async function assertColor(channel) {
    await page.waitForFunction(channel=>{
      const surface=document.querySelector('#stage canvas');
      if (!surface || !surface.width || !surface.height) return false;
      const sample=document.createElement('canvas');sample.width=64;sample.height=64;
      const ctx=sample.getContext('2d');ctx.drawImage(surface,0,0,64,64);
      const pixels=ctx.getImageData(0,0,64,64).data;
      let colored=0;
      for (let i=0;i<pixels.length;i+=4) {
        if ([0,1,2].every(j=>j===channel ? pixels[i+j]>200 : pixels[i+j]<50)) colored++;
      }
      return colored>100;
    },channel,{timeout:10000});
  }
  const entry=app.url+'/design.html?projectId=studio&', requests=[];
  page.on('request',request=>requests.push(new URL(request.url()).pathname));
  const resumeStudio=Promise.withResolvers(),resumeHall=Promise.withResolvers();
  const studioMesh=api+'/blobs/'+blue,hallMesh=api+'/blobs/'+yellow,denMesh=api+'/blobs/'+green;
  await page.route(studioMesh,async route=>{await resumeStudio.promise;await route.continue();});
  await page.route(hallMesh,async route=>{await resumeHall.promise;await route.continue();});
  try {
    await page.goto(entry+'branch=main&room=studio');
    await page.getByText(/Loading model details/).waitFor();
    // The measured floor must actually appear before the exact asset arrives.
    await page.waitForFunction(()=>{
      const source=document.querySelector('#stage canvas'), sample=document.createElement('canvas');
      sample.width=sample.height=32;
      const ctx=sample.getContext('2d');ctx.drawImage(source,0,0,32,32);
      const pixels=ctx.getImageData(0,0,32,32).data;
      const background=pixels.slice(0,3);
      let visible=0;
      for(let i=0;i<pixels.length;i+=4)
        if(background.some((channel,j)=>Math.abs(channel-pixels[i+j])>3)) visible++;
      return visible>20;
    });
    assert.equal(requests.filter(path=>path.endsWith('/branches')).length,1);
    assert.equal(requests.filter(path=>path.endsWith('/checkpoints')||path.endsWith('/history')).length,0);
    await page.locator('#room').selectOption('hall');
    await page.locator('#room').selectOption('den');
    const nextMesh=page.waitForRequest(request=>[hallMesh,denMesh].includes(request.url()));
    resumeStudio.resolve();
    assert.equal((await nextMesh).url(),denMesh,'the selected room loads before any superseded room');
    await assertColor(1);
    assert.ok(!requests.includes(new URL(hallMesh).pathname),'the superseded room never starts loading');
  } finally { resumeStudio.resolve(); resumeHall.resolve(); }
  await page.locator('#room').selectOption('studio');
  await assertColor(2);
  await page.getByRole('button',{name:'Versions',exact:true}).click();
  await page.locator('#history li').first().waitFor({state:'attached'});
  assert.ok(requests.some(path=>path.endsWith('/checkpoints')));
  await page.goto(entry+'revision='+revision.id+'&room=studio');
  await assertColor(0);
  assert.match(new URL(page.url()).pathname,/\/viewers\/[a-f0-9]{64}\/design\.html$/);
});
