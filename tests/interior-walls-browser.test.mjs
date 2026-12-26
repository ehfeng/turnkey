import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { BoxGeometry, Group, Mesh, MeshBasicMaterial, MeshStandardMaterial } from 'three';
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
  divider.updateMatrix();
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

async function openSourcePreview(t, {files}) {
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
  async function lookFrom(position, target, zoom=1) {
    await page.evaluate(({position,target,zoom}) => {
      window.captured=false;
      const frame=document.querySelector('iframe').contentWindow;
      frame.postMessage({type:'turnkey.compare.setCamera',pose:{position,target,zoom}},'*');
      frame.postMessage({type:'turnkey.preview.capture',id:'settled'},'*');
    },{position,target,zoom});
    await page.waitForFunction(() => window.captured);
  }
  return {canvas,lookFrom};
}

test('the rendered source preview keeps its blue partition while the camera-facing exterior cuts away', {
  skip: !process.env.PLAYWRIGHT_MODULE,
}, async t => {
  const {canvas,lookFrom} = await openSourcePreview(t, await interiorWallPreview());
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
    await lookFrom([0,1.4,z],[0,1.4,-4]);
    assert.ok(await countBlue()>300,'the blue partition stays visible through the cutaway from either side');
  }
});

function capturedMeshes(levelId) {
  const blobs = new Map();
  function captured(id, object, extra) {
    object.updateMatrixWorld(true);
    const bytes = Buffer.from(JSON.stringify(object.toJSON()));
    const assetRevision = createHash('sha256').update(bytes).digest('hex');
    blobs.set(assetRevision,bytes);
    return {id,levelId,assetRevision,editableParameters:[],...extra};
  }
  function box(size,position,color,userData) {
    const mesh = new Mesh(new BoxGeometry(...size),new MeshBasicMaterial({color}));
    mesh.position.set(...position);
    if (userData) mesh.userData = userData;
    return mesh;
  }
  return {blobs,captured,box};
}

function colors(canvas) {
  return canvas.evaluate(source => {
    const copy = document.createElement('canvas');
    copy.width = 400;
    copy.height = 280;
    const ctx = copy.getContext('2d');
    ctx.drawImage(source,0,0,copy.width,copy.height);
    const {data} = ctx.getImageData(0,0,copy.width,copy.height);
    const result = {leftRed:0,rightRed:0,blue:0,cyan:0,magenta:0,yellow:0};
    for (let i=0; i<data.length; i+=4) {
      const [r,g,b] = [data[i],data[i+1],data[i+2]];
      if (r>180 && g<40 && b<40) result[i/4%copy.width<copy.width/2 ? 'leftRed' : 'rightRed']++;
      if (b>180 && g<120 && r<40) result.blue++;
      if (g>180 && b>100 && r<40) result.cyan++;
      if (r>180 && b>100 && g<40) result.magenta++;
      if (r>180 && g>180 && b<40) result.yellow++;
    }
    return result;
  });
}

test('a captured mixed wall preserves its partition and fades cladding, glazing and fixtures', {
  skip: !process.env.PLAYWRIGHT_MODULE,
}, async t => {
  const levelId = 'gallery-floor';
  const rooms = [
    {id:'gallery',name:'Gallery',levelId,polygonMm:[[-4000,0],[4000,0],[4000,4000],[-4000,4000]]},
    {id:'archive',name:'Archive',levelId,polygonMm:[[0,-3000],[4000,-3000],[4000,0],[0,0]]},
    {id:'veranda',name:'Veranda',levelId,outdoor:true,polygonMm:[[-4000,-3000],[0,-3000],[0,0],[-4000,0]]},
  ];
  const wall = {id:'gallery-crosswall',startMm:[-4000,0],endMm:[4000,0],levelId,roomIds:rooms.map(room=>room.id),
    finishId:'paint',thicknessMm:120,heightMm:2600};
  const glazing = {id:'veranda-window',kind:'window',wallId:wall.id,offsetMm:1600,widthMm:800,sillMm:150,heightMm:500};
  const {startMm,endMm,thicknessMm} = wall;
  const wallFrame = {startMm,endMm,thicknessMm};
  const {blobs,captured,box} = capturedMeshes(levelId);
  const surface = box([8,2.6,.12],[0,1.3,0],'#ff1000');
  const cladding = box([1.8,.6,.04],[-2,1,.25],'#00ffaa',{wallId:wall.id});
  const fixture = box([1.2,.6,.12],[-2,1.9,.65],'#ff00dd',{wallId:wall.id,itemId:'portrait-lamp'});
  const pane = box([.8,.5,.04],[-2,.4,.08],'#ffee00');
  const backdrop = box([3.8,2.6,.12],[-2,1.3,-1.2],'#0055ff');
  const ceiling = box([8,.12,4],[0,2.66,-2],'#eee6d6',{ceiling:true});
  const meshes = [
    captured('captured-crosswall',surface,{replaces:{group:'walls',id:wall.id,record:wall,openings:[glazing]}}),
    captured('captured-window',pane,{replaces:{group:'openings',id:glazing.id,record:glazing,wallFrame}}),
    captured('detached-cladding',cladding), captured('detached-lamp',fixture), captured('gallery-backdrop',backdrop),
    captured('gallery-ceiling',ceiling),
  ];
  const state = {
    model:{schemaVersion:1,levels:[{id:levelId,name:'Gallery floor',elevationMm:0}],rooms,walls:[wall],
      openings:[glazing],meshes,finishes:[{id:'paint',color:'#ff1000'}]},
    design:{schemaVersion:1,geometryRevision:'fixture',instances:[]},
  };
  validateProjectModel(state.model,undefined,state.design);
  const {canvas,lookFrom} = await openSourcePreview(t, await sourcePreviewOutput({state,blobs}));
  await lookFrom([0,1.3,10],[0,1.3,0]);
  const outside = await colors(canvas);
  assert.ok(outside.rightRed>1000, 'the archive partition stays opaque');
  assert.ok(outside.blue>1000, 'the gallery is visible through its porch-facing wall span');
  assert.equal(outside.leftRed,0,'the exterior span no longer draws opaque red');
  assert.equal(outside.cyan,0,'detached cladding fades with its canonical wall');
  assert.equal(outside.magenta,0,'the detached fixture fades with its canonical wall');
  assert.equal(outside.yellow,0,'the retained window fades with its canonical wall');

  await lookFrom([0,1.3,-10],[0,1.3,0]);
  const inside = await colors(canvas);
  assert.ok(inside.leftRed>1000, 'the archive partition remains opaque from the opposite side');
});

test('zooming and orbiting a recessed kitchen keeps the far wall and its cabinet visible', {
  skip: !process.env.PLAYWRIGHT_MODULE,
}, async t => {
  const levelId = 'garden-floor';
  const room = (id, east, y) => ({id,name:id,levelId,
    polygonMm:[[-2000,y],[east,y],[east,y+4000],[-2000,y+4000]]});
  const rooms = [room('kitchen',2000,-2000), room('study',3300,2000), room('den',3300,-6000)];
  const wall = (id,roomId,startMm,endMm) => ({id,levelId,roomIds:[roomId],startMm,endMm,
    thicknessMm:120,heightMm:2600});
  const walls = [
    wall('west','kitchen',[-2000,-2000],[-2000,2000]),
    wall('east','kitchen',[2000,2000],[2000,-2000]),
    wall('north-return','study',[2000,2000],[3300,2000]),
    wall('south-return','den',[2000,-2000],[3300,-2000]),
  ];
  const {blobs,captured,box} = capturedMeshes(levelId);
  const face = (record,mesh) => captured(record.id+'-face',mesh,
    {replaces:{group:'walls',id:record.id,record,openings:[]}});
  const meshes = [
    face(walls[0],box([.12,2.6,4],[-2,1.3,0],'#0055ff')),
    face(walls[1],box([.12,2.6,4],[2,1.3,0],'#ff1000')),
    face(walls[2],box([1.3,2.6,.12],[2.65,1.3,-2],'#00ffaa')),
    face(walls[3],box([1.3,2.6,.12],[2.65,1.3,2],'#ffee00')),
    captured('cabinet',box([.4,1,1.6],[1.7,1.3,0],'#ff00dd',{wallId:'east',itemId:'cabinet'})),
  ];
  const state = {
    model:{schemaVersion:1,levels:[{id:levelId,name:'Garden',elevationMm:0}],rooms,walls,openings:[],meshes,finishes:[]},
    design:{schemaVersion:1,geometryRevision:'fixture',instances:[]},
  };
  validateProjectModel(state.model,undefined,state.design);
  const {canvas,lookFrom} = await openSourcePreview(t, await sourcePreviewOutput({state,blobs}));
  async function fromEast(label) {
    const {blue,leftRed,rightRed,magenta} = await colors(canvas);
    assert.ok(blue>300, label+' shows the west wall');
    assert.equal(leftRed+rightRed+magenta,0,label+' cuts away the east wall and cabinet');
  }
  await fromEast('initial fit');
  const target = [0,1.3,0];
  // A tight crop excludes the projecting corners. Widen, then orbit so each
  // neighbor in turn contributes rays that exit through the kitchen wall.
  for (const [z,zoom] of [[0,3],[0,1],[-3,1],[3,1],[0,3]]) {
    await lookFrom([-7,1.3,z],target,zoom);
    const {blue,leftRed,rightRed,magenta} = await colors(canvas);
    assert.equal(blue,0,'the west wall clears');
    assert.ok(leftRed+rightRed>1000,`the east wall stays visible at z=${z}, zoom=${zoom}`);
    assert.ok(magenta>300,`the cabinet stays visible at z=${z}, zoom=${zoom}`);
  }
  for (const [x,z] of [[7,0],[3.2,-1.9],[3.2,1.9],[2.08,0]]) {
    await lookFrom([x,1.3,z],target);
    await fromEast('court view '+x+','+z);
  }
  await lookFrom([1.92,1.3,1],[2.1,1.3,1]);
  assert.ok((await colors(canvas)).leftRed>1000,'just inside the east wall its inner face stays visible');
  // Looking out of a neighboring room, its own return is a far wall.
  for (const [z,color] of [[-2.1,'cyan'],[2.1,'yellow']]) {
    await lookFrom([3.2,1.3,z],target);
    assert.ok((await colors(canvas))[color]>1000,'the return stays opaque beyond the courtyard corner');
  }
});
