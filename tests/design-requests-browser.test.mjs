import assert from 'node:assert/strict';
import test from 'node:test';
import {createServer} from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {readFile} from 'node:fs/promises';
import {createDesignRequests} from '../server/design-requests.mjs';
import {createProjectStore} from '../server/project-store.mjs';

const original = {
  model:{schemaVersion:1,levels:[
    {id:'foundation',name:'Foundation',elevationMm:0},
    {id:'loft',name:'Loft',elevationMm:2600},
  ], rooms:[
    {id:'entry',name:'Entry',levelId:'foundation',polygonMm:[[0,0],[4000,0],[4000,3000],[0,3000]]},
    {id:'atelier',name:'Atelier',levelId:'loft',polygonMm:[[0,0],[5000,0],[5000,4000],[0,4000]]},
  ],walls:[
    {id:'north',name:'North wall',roomIds:['atelier'],startMm:[0,4000],endMm:[5000,4000],heightMm:2450,thicknessMm:115},
  ],openings:[
    {id:'entrance',kind:'door',wallId:'north',offsetMm:800,widthMm:850,sillMm:0,heightMm:2050},
  ]},
  design:{schemaVersion:1,geometryRevision:'fixture-original',instances:[
    {id:'seat',roomId:'atelier',assetRevision:'seat-model',xMm:1200,yMm:1400,zMm:0,yawDeg:0},
  ]},
  catalog:{schemaVersion:1,assets:[{id:'seat-model',name:'Birch chair',widthMm:500,depthMm:450,heightMm:800}]},
  records:{},boards:{},viewer:{},
};

test('the browser forks a different house, reviews a subset and merges through owner controls', {
  skip:!process.env.PLAYWRIGHT_MODULE,timeout:65000,
},async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const sql={exec:(query,...args)=>db.prepare(query).all(...args)};
  let depth=0;
  function transaction(work) {
    const savepoint='test'+(++depth);
    db.exec('SAVEPOINT '+savepoint);
    try {
      const result=work();
      db.exec('RELEASE '+savepoint);
      return result;
    } catch (error) {
      db.exec('ROLLBACK TO '+savepoint);
      db.exec('RELEASE '+savepoint);
      throw error;
    } finally { depth--; }
  }
  const store=createProjectStore({projectId:'weaver',sql,transaction});
  const initial=store.initializeProject({operationId:'initial',actor:{id:'owner'},state:original}).revisionId;
  const head=()=>store.getRevision(store.listBranches()[0].headRevisionId);
  const calls=[];
  const service=createDesignRequests({sql,transaction,store});

  const pageHtml = actor=>`<!doctype html>
    <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <link rel="stylesheet" href="/preview/brand.css">
    <link rel="stylesheet" href="/preview/design-requests.css">
    <main data-brand-logo="/app/brand/lockup.svg"${actor==='owner'?' data-home-url="/weaver"':''}></main>
    <script type="module">
      import {mountDesignRequests} from '/preview/design-requests.mjs';
      const actor = ${JSON.stringify(actor)};
      mountDesignRequests({host:document.querySelector('main'),projectId:'weaver',signedIn:!!actor,owner:actor==='owner',
        async call(name, args) {
          const response=await fetch('/operations/'+name,{method:'POST',headers:{
            'Content-Type':'application/json','Fixture-Actor':actor||'',
          },body:JSON.stringify(args)});
          const result=await response.json();
          if (!response.ok) throw Object.assign(new Error(result.message),result);
          return result;
        }});
    </script>`;

  const server=createServer(async (req,res)=>{
    const url=new URL(req.url,'http://test.invalid');
    if (url.pathname==='/design-requests') {
      res.writeHead(200,{'Content-Type':'text/html'}).end(pageHtml(req.headers.cookie?.match(/fixture=(owner|visitor)/)?.[1] ?? null));
      return;
    }
    if (req.method==='POST' && url.pathname.startsWith('/operations/')) {
      const name=url.pathname.split('/').at(-1);
      const actor=req.headers['fixture-actor'];
      try {
        const chunks=[];
        for await (const chunk of req) chunks.push(chunk);
        const args=JSON.parse(Buffer.concat(chunks));
        calls.push({name,actor,args});
        const result=await service.execute(name,args,{actor:actor?{id:actor}:undefined,owner:actor==='owner'});
        res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(result));
      } catch (error) {
        res.writeHead(error.status??500,{'Content-Type':'application/json'}).end(JSON.stringify({message:error.message,code:error.code}));
      }
      return;
    }
    if (url.pathname==='/app/brand/lockup.svg') {
      res.writeHead(200,{'Content-Type':'image/svg+xml'}).end(await readFile(new URL('../preview/brand/lockup.svg',import.meta.url)));
      return;
    }
    if (!/^\/(preview|shared)\/[a-z0-9-]+\.(mjs|css)$/.test(url.pathname)) { res.writeHead(404).end(); return; }
    try {
      const file=await readFile(new URL('..'+url.pathname,import.meta.url));
      res.writeHead(200,{'Content-Type':url.pathname.endsWith('.css')?'text/css':'text/javascript'}).end(file);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise((resolve,reject)=>server.listen(0,'127.0.0.1',resolve).once('error',reject));
  t.after(()=>server.close());
  const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
  const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE});
  t.after(()=>browser.close());
  const origin='http://127.0.0.1:'+server.address().port;
  const root=origin+'/design-requests?projectId=weaver';
  const errors=[];
  async function open(actor,viewport) {
    const context=await browser.newContext({viewport});
    if (actor) await context.addCookies([{name:'fixture',value:actor,url:origin}]);
    const page=await context.newPage();
    page.setDefaultTimeout(8500);
    page.on('pageerror',error=>errors.push(error.message));
    await page.goto(root);
    return page;
  }
  const owner=await open('owner',{width:1360,height:900});
  const logo=owner.getByRole('img',{name:'turnkey.place'});
  await logo.evaluate(node=>node.decode());
  assert.ok((await logo.boundingBox()).height>=24);
  assert.equal(await owner.locator('html').evaluate(node=>getComputedStyle(node).backgroundColor),'rgb(243, 237, 225)');
  await owner.getByRole('button',{name:'Publish design',exact:true}).click();
  await owner.getByRole('heading',{name:'Publish a forkable snapshot'}).waitFor();
  await owner.getByRole('button',{name:'Publish snapshot',exact:true}).click();
  await owner.getByRole('region',{name:'Published design'}).waitFor();
  await owner.getByRole('link',{name:'House viewer'}).waitFor();

  const anonymous=await open(null,{width:390,height:844});
  await anonymous.getByRole('link',{name:'Sign in to fork'}).waitFor();
  assert.equal(await anonymous.getByRole('link',{name:'House viewer'}).count(),0);
  assert.deepEqual(calls.filter(row=>!row.actor).map(row=>row.name),['get_public_design']);

  const visitor=await open('visitor',{width:390,height:844});
  await visitor.getByRole('button',{name:'Fork the design'}).click();
  await visitor.getByRole('heading',{name:'Your design fork'}).waitFor();
  await visitor.getByLabel('Level',{exact:true}).selectOption('loft');
  await visitor.getByLabel('Room X (mm)',{exact:true}).fill('1700');
  await visitor.getByRole('button',{name:'Save edit'}).click();
  await visitor.getByText('Moved 500 mm',{exact:false}).waitFor();
  await visitor.getByLabel('Edit',{exact:true}).selectOption('walls');
  await visitor.getByLabel('Height (mm)',{exact:true}).fill('2700');
  await visitor.getByRole('button',{name:'Save edit'}).click();
  await visitor.getByText('Height 2450 → 2700 mm',{exact:false}).waitFor();
  assert.equal(await visitor.getByLabel('Edit',{exact:true}).inputValue(),'walls');
  await visitor.getByLabel('Edit',{exact:true}).selectOption('openings');
  await visitor.getByLabel('Width (mm)',{exact:true}).fill('1000');
  await visitor.getByRole('button',{name:'Save edit'}).click();
  await visitor.getByText('Width 850 → 1000 mm',{exact:false}).waitFor();
  for (const name of ['Overlay','Side by side','Before','After','Changes only']) {
    await visitor.getByRole('button',{name,exact:true}).click();
    assert.equal(await visitor.getByRole('button',{name,exact:true}).getAttribute('aria-pressed'),'true');
  }
  assert.equal(await visitor.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await visitor.getByRole('button',{name:'Clear selection'}).click();
  assert.equal(await visitor.getByRole('button',{name:'Preview selected changes'}).isDisabled(),true);
  const seat=visitor.getByRole('checkbox',{name:'Include Birch chair'});
  await seat.focus();
  await seat.press('Space');
  assert.equal(await seat.isChecked(),true);
  assert.equal(await seat.evaluate(node=>node===document.activeElement),true);
  await visitor.getByRole('button',{name:'Preview selected changes'}).click();
  await visitor.getByRole('heading',{name:'Selected changes preview'}).waitFor();
  assert.deepEqual(calls.findLast(row=>row.name==='preview_design_request').args.changeIds,['instances:seat']);
  const toggle3D=visitor.getByRole('button',{name:'3D schematic',exact:true});
  await toggle3D.click();
  const canvas=visitor.locator('canvas[aria-keyshortcuts]');
  await canvas.waitFor();
  const startFrame=await canvas.evaluate(node=>node.toDataURL());
  await canvas.focus();
  await canvas.press('ArrowRight');
  assert.notEqual(await canvas.evaluate(node=>node.toDataURL()),startFrame);
  await visitor.getByRole('button',{name:'Side by side',exact:true}).click();
  await canvas.last().waitFor();
  assert.equal(await canvas.count(),2);
  await toggle3D.click();
  assert.equal(await canvas.count(),0);
  await visitor.getByLabel('Title',{exact:true}).fill('Give the chair a view');
  await visitor.getByLabel('Description',{exact:true}).fill('Move it toward the north light.');
  await visitor.getByRole('button',{name:'Submit request',exact:true}).click();
  await visitor.getByRole('heading',{name:'Give the chair a view'}).waitFor();
  assert.equal(await visitor.getByText('Width 850 → 1000 mm',{exact:false}).count(),0);

  const requestUrl=visitor.url();
  await owner.goto(requestUrl);
  await owner.getByRole('heading',{name:'Give the chair a view'}).waitFor();
  assert.equal(await owner.getByLabel('Level',{exact:true}).inputValue(),'loft');
  await owner.getByLabel('Comment',{exact:true}).fill('Please mention why the chair needs more clearance.');
  await owner.getByRole('button',{name:'Request changes',exact:true}).click();
  await owner.getByText('Changes requested',{exact:true}).first().waitFor();

  await visitor.reload();
  await visitor.getByRole('button',{name:'Revise your fork'}).click();
  await visitor.getByRole('heading',{name:'Revise your request'}).waitFor();
  await visitor.getByLabel('Description',{exact:true}).fill('There is more clearance when the chair faces the north wall.');
  await visitor.getByRole('button',{name:'Resubmit request',exact:true}).click();
  await visitor.getByRole('heading',{name:'Give the chair a view'}).waitFor();

  await owner.reload();
  await owner.getByRole('button',{name:'Prepare merge preview'}).click();
  await owner.getByRole('heading',{name:'Merge preview',exact:true}).waitFor();
  assert.equal(head().id,initial);
  await owner.getByRole('button',{name:'Approve and merge'}).click();
  await owner.getByText('Merged',{exact:true}).waitFor();
  assert.equal(head().state.design.instances[0].xMm,1700);
  assert.equal(head().state.model.walls[0].heightMm,2450);
  assert.equal(head().state.model.openings[0].widthMm,850);
  assert.deepEqual(errors,[]);
});
