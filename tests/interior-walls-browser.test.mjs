import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial } from 'three';
import { validateProjectModel } from '../shared/project-model.mjs';
import { sourcePreviewOutput } from '../server/authoring-output.mjs';

export async function interiorWallPreview() {
  const rooms = [
    {id:'workshop',name:'Workshop',levelId:'mezzanine',polygonMm:[[-2000,0],[2000,0],[2000,4000],[-2000,4000]]},
    {id:'library',name:'Library',levelId:'mezzanine',polygonMm:[[-2000,4000],[2000,4000],[2000,8000],[-2000,8000]]},
  ];
  const wall = (id, startMm, endMm, roomIds, finishId) =>
    ({id,startMm,endMm,roomIds,finishId,thicknessMm:120,heightMm:2600});
  const walls = [
    wall('front',[-2000,0],[2000,0],['workshop'],'terracotta'),
    wall('partition',[-2000,4000],[2000,4000],['workshop','library'],'blue'),
    wall('back',[-2000,8000],[2000,8000],['library'],'terracotta'),
    wall('side',[-2000,0],[-2000,8000],['workshop','library'],'terracotta'),
  ];
  const blobs = new Map();
  const meshes = rooms.map((room,i) => {
    const group = new Group();
    group.userData.roomRegion = {min:[-2,0,-4*(i+1)],max:[2,2.6,-4*i]};
    const bytes = Buffer.from(JSON.stringify(group.toJSON()));
    const assetRevision = createHash('sha256').update(bytes).digest('hex');
    blobs.set(assetRevision,bytes);
    return {id:room.id+'-region',roomId:room.id,assetRevision,editableParameters:[]};
  });
  const divider = new Mesh(new BoxGeometry(4,2.6,.12),new MeshStandardMaterial({color:'#0044ff'}));
  divider.position.set(0,1.3,-4);
  const bytes=Buffer.from(JSON.stringify(divider.toJSON()));
  const assetRevision=createHash('sha256').update(bytes).digest('hex');
  blobs.set(assetRevision,bytes);
  meshes.push({id:'captured-divider',levelId:'mezzanine',assetRevision,editableParameters:[],
    replaces:{group:'walls',id:'partition',record:walls[1],openings:[]}});
  const state={
    model:{schemaVersion:1,levels:[{id:'mezzanine',name:'Mezzanine',elevationMm:0}],rooms,walls,openings:[],meshes,
      finishes:[{id:'blue',color:'#0044ff'},{id:'terracotta',color:'#ff4b00'}]},
    design:{schemaVersion:1,geometryRevision:'fixture',instances:[]},
  };
  validateProjectModel(state.model,undefined,state.design);
  return sourcePreviewOutput({state,blobs});
}

test('the rendered source preview keeps its blue partition while the camera-facing exterior cuts away', {
  skip: !process.env.PLAYWRIGHT_MODULE,
}, async t => {
  const {files} = await interiorWallPreview();
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(() => browser.close());
  const page = await browser.newPage({viewport:{width:1000,height:700},reducedMotion:'reduce'});
  const types = {'index.html':'text/html','viewer.css':'text/css','viewer.js':'text/javascript'};
  await page.route('http://turnkey-fixture.test/**', route => {
    const path = new URL(route.request().url()).pathname.slice(1);
    if (!path) return route.fulfill({contentType:'text/html',body:`<style>body{margin:0}iframe{width:100vw;height:100vh;border:0}</style>
      <script>addEventListener('message',({data})=>{
        if(data.type==='turnkey.compare.camera'&&data.ready) window.ready=true;
        if(data.type==='turnkey.preview.image') window.captured=true;
      })</script><iframe src="/index.html?compareCamera=1"></iframe>`});
    if (!files.has(path)) return route.fulfill({status:404});
    return route.fulfill({contentType:types[path]??'application/json',body:files.get(path)});
  });
  await page.goto('http://turnkey-fixture.test/');
  await page.waitForFunction(() => window.ready);
  const canvas = page.frameLocator('iframe').locator('main canvas');
  const countBlue = () => canvas.evaluate(canvas => {
    const copy=document.createElement('canvas');
    copy.width=400;copy.height=280;
    const ctx=copy.getContext('2d');
    ctx.drawImage(canvas,0,0,copy.width,copy.height);
    const {data}=ctx.getImageData(0,0,copy.width,copy.height);
    let blue=0;
    for(let i=0;i<data.length;i+=4) if(data[i+2]>data[i]+30&&data[i+2]>data[i+1]+30) blue++;
    return blue;
  });
  // At eye height the exterior wall would completely block the divider, so
  // these pixels prove both sides of the policy simultaneously.
  for (const z of [10,-18]) {
    await page.evaluate(z => {
      window.captured=false;
      const frame=document.querySelector('iframe').contentWindow;
      frame.postMessage({type:'turnkey.compare.setCamera',pose:{position:[0,1.4,z],target:[0,1.4,-4],zoom:1}},'*');
      frame.postMessage({type:'turnkey.preview.capture',id:'settled'},'*');
    },z);
    await page.waitForFunction(() => window.captured);
    assert.ok(await countBlue()>300,'the blue partition stays visible through the cutaway from either side');
  }
});
