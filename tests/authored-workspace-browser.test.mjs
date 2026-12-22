import test from 'node:test';
import {PerspectiveCamera,Vector3} from 'three';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startLocalProject} from '../server/local-project.mjs';

test('the workspace opens exact authored room pixels and saves placements and references through verified builds', {
  skip:!process.env.PLAYWRIGHT_MODULE, timeout:120000,
}, async t => {
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE);
  const directory = await mkdtemp(join(tmpdir(),'turnkey-authored-ui-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const checkout = join(directory,'input');
  const git=(...args)=>execFileSync('git',args,{cwd:directory,stdio:'pipe'});
  git('init','-b','main',checkout);
  const rooms = ['atrium','reading'].map((id,n)=>({
    id,name:id==='atrium'?'Atrium':'Reading room',levelId:'mezzanine',originMm:[n*4500,0],
    polygonMm:[[0,0],[4000,0],[4000,3700],[0,3700]].map(([x,y])=>[x+n*4500,y]),
  }));
  const colors = ['#ff0000','#0000ff'];
  for (const [index,room] of rooms.entries()) {
    const path = join(checkout,'rooms',room.id,'model');
    await mkdir(path,{recursive:true});
    await writeFile(join(path,'build.mjs'),`export function buildRoom({THREE,state,roomId}) {
      const reference = state.boards.pins?.find(pin => pin.title === 'Blue sculpture reference');
      const chosen = reference && state.boards.memberships?.some(row => row.pinId === reference.id && row.roomId === roomId);
      const sculpture = new THREE.Mesh(new THREE.BoxGeometry(1.5,2,1.5),new THREE.MeshBasicMaterial({color:chosen ? '#0000ff' : '${colors[index]}'}));
      sculpture.position.set(1.5,1,-1.5);
      if (${index}===0) sculpture.userData.turnkeyObject={id:'plinth',label:'Gallery sculpture',kind:'sculpture'};
      return new THREE.Group().add(sculpture);
    }`);
  }
  await mkdir(join(checkout,'assets'),{recursive:true});
  await writeFile(join(checkout,'assets','stool.mjs'),"export function buildAsset({THREE}) {const mesh=new THREE.Mesh(new THREE.BoxGeometry(.3,.5,.3),new THREE.MeshStandardMaterial()); mesh.position.y=.25;return mesh;}");
  await writeFile(join(checkout,'turnkey.source.json'),JSON.stringify({assets:{stool:'assets/stool.mjs'}}));
  git('-C',checkout,'add','rooms','assets','turnkey.source.json');
  git('-C',checkout,'-c','user.email=test@example.test','-c','user.name=Test','commit','-m','Sculptures');
  git('clone','--bare',checkout,join(directory,'source.git'));
  const app = await startLocalProject({directory,projectId:'pavilion',port:0});
  t.after(()=>app.close());
  const api=app.url+'/api/projects/pavilion';
  async function http(path,body) {
    const response=await fetch(api+path,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:undefined);
    const result=await response.json(); assert.ok(response.ok,JSON.stringify(result)); return result;
  }
  async function mcp(name,args) {
    const response=await fetch(api+'/mcp',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:{projectId:'pavilion',...args}}})});
    const data=await response.json();assert.equal(data.result?.isError,false,JSON.stringify(data).slice(0,1600)); return data.result.structuredContent;
  }
  const image=await (await fetch(api+'/assets',{method:'POST',headers:{'Content-Type':'image/png'},body:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==','base64')})).json();
  const base=await http('/setup',{branch:'main',operationId:'setup',state:{
    catalog:{assets:[{id:'stool',name:'Stool',placementEnvelope:{support:'floor',minMm:[-150,-150,0],maxMm:[150,150,500]}}]},
    viewer:{version:'fixture'},design:{schemaVersion:1,geometryRevision:'frame',instances:[]},
    model:{schemaVersion:1,levels:[{id:'mezzanine',name:'Mezzanine',elevationMm:0}],rooms,walls:[{
      id:'entry',roomIds:['atrium'],startMm:[0,0],endMm:[4000,0],heightMm:2600,thicknessMm:120}],openings:[]}},
    floorPlan:{id:'floor',assetId:image.id,rooms:rooms.map((r,i)=>({id:r.id,name:r.name,polygon:[[i/2,0],[(i+1)/2,0],[(i+1)/2,1],[i/2,1]]}))}});
  async function commitCopy(branch,fromRevisionId,edit) {
    let wc=await mcp('open_working_copy',{branch,fromRevisionId,operationId:crypto.randomUUID()});
    if(edit) wc=await mcp('edit_working_files',{workingCopyId:wc.workingCopyId,expectedDraftVersion:wc.draftVersion,edits:[edit],operationId:crypto.randomUUID()});
    const report=await mcp('review_working_copy',{workingCopyId:wc.workingCopyId,draftVersion:wc.draftVersion});
    return mcp('commit_working_copy',{workingCopyId:wc.workingCopyId,expectedDraftVersion:wc.draftVersion,
      expectedHeadRevisionId:fromRevisionId,reportId:report.reportId,operationId:crypto.randomUUID(),intent:'Study the atrium sculpture',
      summaries:[...report.roomIds,...(report.shared?[null]:[])].map(roomId=>({roomId,text:'Review the modeled sculpture.'}))});
  }
  const initial=await commitCopy('main',base.revisionId);
  const context=await mcp('get_room_context',{revisionId:initial.revisionId,roomId:'atrium'});
  assert.equal(context.sourceObjectStatus,'available');
  const [sculpture]=context.sourceObjects;
  assert.equal(sculpture.sourceId,'plinth');
  assert.equal(sculpture.editMode,'source');
  assert.equal(sculpture.sourcePath,'rooms/atrium/model/build.mjs');
  assert.deepEqual(sculpture.footprintMm,[[750,750],[2250,750],[2250,2250],[750,2250]]);
  const fallback=await mcp('get_room_context',{revisionId:initial.revisionId,roomId:'reading'});
  assert.equal(fallback.sourceObjects[0].identity,'mesh');
  assert.equal(fallback.sourceObjects[0].sourcePath,'rooms/reading/model/build.mjs');
  const inspection=await mcp('open_working_copy',{branch:'main',fromRevisionId:initial.revisionId,operationId:'inspect-render'});
  if(process.env.TURNKEY_SOURCE_BROWSER) {
    const response=await fetch(api+'/mcp',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'preview_working_copy',arguments:{
        projectId:'pavilion',workingCopyId:inspection.workingCopyId,draftVersion:0,view:{roomId:'reading',includeStill:true}}}})});
    const result=(await response.json()).result;
    assert.equal(result.structuredContent.status,'ready',JSON.stringify(result.structuredContent.diagnostics));
    assert.ok(result.structuredContent.viewerUrl.startsWith(app.url+'/'));
    assert.equal(new URL(result.structuredContent.viewerUrl).searchParams.get('scope'),'room/reading');
    assert.ok(result.content.some(item=>item.type==='image' && item.mimeType==='image/jpeg' && item.data.length>2000));
  }
  await mcp('create_branch',{name:'green',fromRevisionId:initial.revisionId,operationId:'green'});
  const option=await commitCopy('green',initial.revisionId,{op:'replace',path:sculpture.sourcePath,oldText:'#ff0000',newText:'#00ff00'});
  const branchList=await mcp('list_branches',{includeComparison:true});
  assert.deepEqual(branchList.branches.find(b=>b.name==='green').comparison.roomIds,['atrium']);
  const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1300,height:850}});
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  const entry=app.url+'/design.html?projectId=pavilion&room=atrium';
  await page.addInitScript(()=>window.addEventListener('message',e=>{if(e.data?.type==='turnkey.compare.camera') window.lastComparisonPose=e.data.pose;}));
  await page.goto(entry);
  async function renderedColor(frameSelector, color) {
    const frame=page.frameLocator(frameSelector);
    await frame.locator('canvas').waitFor();
    // Read the displayed GPU canvas, including the project-specific material.
    await frame.locator('#status').waitFor({state:'hidden'});
    const count=await frame.locator('canvas').evaluate((canvas,c)=>{
      const copy=document.createElement('canvas');copy.width=canvas.width;copy.height=canvas.height;
      const ctx=copy.getContext('2d');ctx.drawImage(canvas,0,0);
      const pixels=ctx.getImageData(0,0,copy.width,copy.height).data;
      let count=0;for(let i=0;i<pixels.length;i+=4) if(pixels[i+c]>150 && pixels[i+(c+1)%3]<65 && pixels[i+(c+2)%3]<65) count++;
      return count;
    },color);
    assert.ok(count>25,'Expected authored color '+color+' in '+frameSelector+', got '+count);
  }
  await renderedColor('#authored-stage iframe',0);
  await page.locator('#room').selectOption('reading');
  await renderedColor('#authored-stage iframe',2);
  await page.locator('#room').selectOption('atrium');
  await page.getByRole('button',{name:'Compare options'}).click();
  await renderedColor('.comparison-card:nth-child(1) iframe',0);
  await renderedColor('.comparison-card:nth-child(2) iframe',1);
  await page.getByRole('button',{name:'Close comparison'}).click();
  await renderedColor('#authored-stage iframe',0);
  assert.equal(await page.locator('#window-edit').isVisible(),false);
  const place=page.getByRole('button',{name:'Place on a surface in 3D'});
  await place.click();
  const cancel=page.getByRole('button',{name:'Cancel placement'});
  await cancel.locator('kbd').waitFor();
  await page.keyboard.press('Shift+Escape');
  assert.equal(await cancel.isVisible(),true,'modified Escape leaves the pending placement alone');
  await page.keyboard.press('Escape');
  await cancel.waitFor({state:'hidden'});
  await place.click();
  await cancel.waitFor();
  assert.equal(await cancel.locator('kbd').isVisible(),false);
  const view=page.frameLocator('#authored-stage iframe').locator('canvas');
  const rect=await view.boundingBox();
  const pose=await page.evaluate(()=>window.lastComparisonPose);
  const camera=new PerspectiveCamera(40,rect.width/rect.height,.01,1000);
  camera.position.fromArray(pose.position);camera.lookAt(new Vector3(...pose.target));camera.updateMatrixWorld();
  const pixel=new Vector3(2.9,0,-1.7).project(camera);
  await view.click({position:{x:(pixel.x+1)*rect.width/2,y:(1-pixel.y)*rect.height/2}});
  await page.getByText('Placement previewed. Save edits to keep it.',{exact:true}).first().waitFor();
  await page.getByRole('button',{name:'Rotate 5°'}).click();
  await page.waitForFunction(()=>document.querySelector('form[aria-label="Move or rotate furniture"] input[name="yawDeg"]')?.value==='5');
  await page.getByRole('button',{name:'Review edits',exact:true}).click();
  await page.locator('#source-review').waitFor();
  await page.locator('#source-review').getByLabel('Design intent').fill('Place the reading stool');
  await page.getByRole('button',{name:'Save reviewed design'}).click();
  await page.getByText('Verified design saved to main.').waitFor();
  const saved=(await http('/branches/main/snapshot')).revision;
  assert.equal(saved.state.model.openings.length,0);
  const placed=saved.state.design.instances[0];
  assert.equal(placed.assetRevision,'stool');assert.equal(placed.roomId,'atrium');assert.equal(placed.zMm,0);assert.equal(placed.yawDeg,5);
  assert.ok(Math.abs(placed.xMm-2900)<50 && Math.abs(placed.yMm-1700)<50,JSON.stringify(placed));
  assert.equal(saved.state.source.commit,initial.sourceCommit);
  assert.equal(saved.intent,'Place the reading stool');
  assert.ok(saved.summaries.some(row=>row.roomId==='atrium'));
  await page.setViewportSize({width:390,height:844});
  await page.goto(entry+'&revision='+option.revisionId);
  await renderedColor('#authored-stage iframe',1);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  const draft=await mcp('open_working_copy',{branch:'main',fromRevisionId:saved.id,operationId:'hover-inspection'});
  const workingCopyId=draft.workingCopyId;
  async function moveStool(draftVersion,zMm,xMm) {
    return mcp('edit_working_model',{workingCopyId,expectedDraftVersion:draftVersion,operationId:'move-'+draftVersion,
      edits:[{type:'move_furniture',id:placed.id,pose:{zMm,xMm}}]});
  }
  const invalid=await moveStool(0,300,2500);
  const pinned={workingCopyId,draftVersion:invalid.draftVersion};
  // Exercise the same default view formerly shared by preview and review caches.
  const draftImage=await mcp('preview_working_copy',pinned);
  assert.equal(draftImage.status,'ready');
  assert(draftImage.diagnostics.some(d=>d.kind==='floor_contact' && d.gapMm===300));
  await page.goto(draftImage.viewerUrl);
  await page.locator('#status').waitFor({state:'hidden'});
  await page.getByText('1 placement issue',{exact:true}).click();
  assert.match(await page.locator('.placement-issues li').textContent(),/floor/i);
  await assert.rejects(mcp('review_working_copy',pinned),/floor_contact/);
  await assert.rejects(mcp('commit_working_copy',{workingCopyId,expectedDraftVersion:invalid.draftVersion,expectedHeadRevisionId:saved.id,
    reportId:draftImage.previewId,intent:'Review placement',summaries:[],operationId:'reject-hover'}),/floor_contact/);
  assert.equal((await http('/branches/main/snapshot')).revision.id,saved.id);
  const corrected=await moveStool(invalid.draftVersion,0,2500);
  const report=await mcp('review_working_copy',{workingCopyId,draftVersion:corrected.draftVersion});
  assert.deepEqual(report.diagnostics,[]);
  const accepted=await mcp('commit_working_copy',{workingCopyId,expectedDraftVersion:corrected.draftVersion,expectedHeadRevisionId:saved.id,
    reportId:report.reportId,intent:'Set the stool on the floor',summaries:report.roomIds.map(roomId=>({roomId,text:'Moved the stool on the floor.'})),operationId:'accept-repaired'});
  const beforePin=(await http('/branches/main/snapshot')).revision;
  assert.equal(beforePin.id,accepted.revisionId);

  await page.setViewportSize({width:1300,height:850});
  await page.goto(entry);
  await renderedColor('#authored-stage iframe',0);
  await page.getByRole('button',{name:'References',exact:true}).click();
  const board=page.locator('#room-boards');
  await board.locator('summary').filter({hasText:'Add reference'}).click();
  await board.getByRole('textbox',{name:'Title',exact:true}).fill('Blue sculpture reference');
  await board.getByRole('textbox',{name:'Source URL',exact:true}).fill('https://example.test/sculpture');
  const [pinResponse]=await Promise.all([
    page.waitForResponse(response=>response.url()===api+'/tools/save_pins' && response.request().method()==='POST'),
    board.getByRole('button',{name:'Save reference',exact:true}).click(),
  ]);
  assert.equal(pinResponse.status(),200,await pinResponse.text());
  await board.getByRole('status').getByText('Saved',{exact:true}).waitFor();

  const withPin=(await http('/branches/main/snapshot')).revision;
  assert.deepEqual(withPin.parentRevisionIds,[accepted.revisionId]);
  assert.equal(withPin.state.source.commit,initial.sourceCommit);
  const outputId=withPin.state.source.build.outputId;
  assert.notEqual(outputId,beforePin.state.source.build.outputId);
  assert.equal(withPin.state.boards.pins[0].title,'Blue sculpture reference');
  assert.equal(withPin.state.boards.memberships[0].roomId,'atrium');
  await page.getByRole('button',{name:'Model',exact:true}).click();
  await renderedColor(`#authored-stage iframe[src*="${outputId}"]`,2);
  await page.goto(entry+'&revision='+accepted.revisionId);
  await renderedColor('#authored-stage iframe',0);
  assert.deepEqual(errors,[]);
});
