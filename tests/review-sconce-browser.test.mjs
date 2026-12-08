import assert from 'node:assert/strict';
import test from 'node:test';
import {Mesh,BoxGeometry,MeshStandardMaterial} from 'three';
import {digest} from '../server/authoring-scene.mjs';
import {createServer} from 'node:http';
import {sourcePreviewOutput} from '../server/authoring-output.mjs';

test('a room-facing sconce reference survives a shared wall link, a Plan visit and a return', {
  skip: !process.env.PLAYWRIGHT_MODULE,
}, async t=>{
  const room={id:'reading-nook',name:'Reading nook',levelId:'garden',originMm:[2000,3000],yawDeg:90,
    polygonMm:[[2000,3000],[2000,7000],[-1000,7000],[-1000,3000]]};
  const lamp=new Mesh(new BoxGeometry(.12,.18,.085),new MeshStandardMaterial());
  lamp.position.z=-.0425;
  const bytes=Buffer.from(JSON.stringify(lamp.toJSON())),hash=digest(bytes);
  const state={model:{schemaVersion:1,levels:[{id:'garden',name:'Garden floor',elevationMm:450}],
    rooms:[room],walls:[{id:'stone-back',roomIds:[room.id],startMm:[2050,3000],endMm:[2050,7000],thicknessMm:100,heightMm:2600}],
    openings:[{id:'book-window',kind:'window',wallId:'stone-back',offsetMm:500,widthMm:500,sillMm:900,heightMm:900}]},
    design:{geometryRevision:'synthetic-r1',schemaVersion:1,instances:[{id:'task-lamp',roomId:room.id,assetRevision:'task-lamp-v2',
      xMm:3200,yMm:0,zMm:1600,yawDeg:0,wallMount:{wallId:'stone-back',side:'left'}}]},
    catalog:{assets:[{id:'task-lamp-v2',name:'Reading sconce',sha256:hash,widthMm:120,depthMm:85,heightMm:180,offsetMm:[0,42.5],
      placementEnvelope:{support:'wall',minMm:[-60,0,-90],maxMm:[60,85,90]}}]},
    review:{lengthUnit:'in',wallRooms:{[room.id]:{walls:[{id:'W7',featureId:'stone-back',alias:'G',landmark:'Reading sconces',startMm:[4000,0],endMm:[0,0],heightMm:2600,
      openings:[{id:'book-window',fromMm:3000,toMm:3500,bottomMm:900,topMm:1800}]}]}}}};
  const {files}=await sourcePreviewOutput({state,blobs:new Map([[hash,bytes]])});
  const server=createServer((req,res)=>{
    const path=new URL(req.url,'http://fixture').pathname.slice(1)||'index.html';
    const type={html:'text/html',js:'text/javascript',css:'text/css',json:'application/json'}[path.split('.').at(-1)];
    if(!files.has(path)) return res.writeHead(404).end();
    res.setHeader('content-type',type??'application/octet-stream');res.end(files.get(path));
  });
  await new Promise((ok,fail)=>server.listen(0,'127.0.0.1',ok).once('error',fail));
  t.after(()=>server.close());
  const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
  const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(()=>browser.close());
  const page=await browser.newPage({permissions:['clipboard-read','clipboard-write']});
  await page.goto('http://127.0.0.1:'+server.address().port+'/?scope=wall/reading-nook/W7&revision=synthetic-r1');
  await page.getByRole('button',{name:'Reading sconce'}).click();
  assert.equal(await page.getByLabel('Above floor (in)').inputValue(),'62.9921');
  await page.getByLabel('From left (in)').fill('31.5');
  await page.getByLabel('Above floor (in)').fill('65');
  await page.getByRole('button',{name:'Copy point reference'}).click();
  const copied=await page.evaluate(()=>navigator.clipboard.readText());
  assert.match(copied,/reading-nook.*W7/);
  assert.match(copied,/31.5.*65/);
  assert.match(copied,/synthetic-r1/);
  assert.match(copied,/stone-back/);
  await page.getByLabel('From left (in)').fill('125');
  await page.getByLabel('Above floor (in)').fill('50');
  assert.equal(await page.getByRole('button',{name:'Copy point reference'}).isDisabled(),true);
  await page.getByRole('button',{name:'Up to Reading nook'}).click();
  await page.getByRole('button',{name:'Plan',exact:true}).click();
  await page.getByRole('img',{name:'Plan of Garden floor'}).waitFor();
  await page.getByLabel('Wall elevation').selectOption('W7');
  await page.getByLabel('From left (in)').waitFor();
  await page.getByRole('button',{name:'Up to Reading nook'}).click();
  const sheet=page.getByRole('img',{name:'Plan of Garden floor'});
  await sheet.waitFor();
  const location=await sheet.evaluate(svg=>{const p=new DOMPoint(500,-4900).matrixTransform(svg.getScreenCTM());return [p.x,p.y];});
  await page.getByRole('button',{name:'Walk through',exact:true}).click();
  await page.mouse.click(...location);
  await page.getByRole('button',{name:'Exit walkthrough'}).click();
  await sheet.waitFor();
  assert.equal(new URL(page.url()).searchParams.get('scope'),'room/reading-nook');
});
