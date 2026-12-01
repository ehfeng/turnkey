import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startLocalProject} from '../server/local-project.mjs';

test('the workspace opens exact authored room pixels and submits typed edits through the verified build', {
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
    await writeFile(join(path,'build.mjs'),`export function buildRoom({THREE}) {
      const sculpture = new THREE.Mesh(new THREE.BoxGeometry(1.5,2,1.5),new THREE.MeshBasicMaterial({color:'${colors[index]}'}));
      sculpture.position.set(1.5,1,-1.5);
      return new THREE.Group().add(sculpture);
    }`);
  }
  git('-C',checkout,'add','rooms');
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
  await mcp('create_branch',{name:'green',fromRevisionId:initial.revisionId,operationId:'green'});
  const option=await commitCopy('green',initial.revisionId,{op:'replace',path:'rooms/atrium/model/build.mjs',oldText:'#ff0000',newText:'#00ff00'});
  const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1300,height:850}});
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  const entry=app.url+'/design.html?projectId=pavilion&room=atrium';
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
  await renderedColor('.comparison-card:nth-child(1) iframe',1);
  await renderedColor('.comparison-card:nth-child(2) iframe',0);
  await page.getByRole('button',{name:'Close comparison'}).click();
  await page.locator('#window-edit [name=offsetMm]').fill('500');
  await page.locator('#window-edit [name=widthMm]').fill('750');
  await page.locator('#window-edit [name=sillMm]').fill('850');
  await page.locator('#window-edit [name=heightMm]').fill('950');
  await page.getByRole('button',{name:'Preview window',exact:true}).click();
  await page.getByText('Local model edits',{exact:false}).waitFor();
  await page.getByRole('button',{name:'Review edits',exact:true}).click();
  await page.locator('#source-review').waitFor();
  await page.locator('#source-review').getByLabel('Design intent').fill('Bring daylight into the atrium');
  await page.getByRole('button',{name:'Save reviewed design'}).click();
  await page.getByText('Verified design saved to main.').waitFor();
  const saved=(await http('/branches/main/snapshot')).revision;
  assert.equal(saved.state.model.openings[0].widthMm,750);
  assert.equal(saved.state.source.commit,initial.sourceCommit);
  assert.equal(saved.intent,'Bring daylight into the atrium');
  assert.ok(saved.summaries.some(row=>row.roomId==='atrium'));
  await page.setViewportSize({width:390,height:844});
  await page.goto(entry+'&revision='+option.revisionId);
  await renderedColor('#authored-stage iframe',1);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  assert.deepEqual(errors,[]);
});
