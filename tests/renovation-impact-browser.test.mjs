import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {nodeDesignStorage} from '../server/design-plugin.mjs';
import {startLocalProject} from '../server/local-project.mjs';
import {createProjectStore} from '../server/project-store.mjs';
import {setupArguments} from './fixtures/native-home.mjs';

test('the chat card and project dialog explain the same saved site report', {
  skip:!process.env.PLAYWRIGHT_MODULE,
}, async t=>{
  const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
  const directory=await mkdtemp(join(tmpdir(),'turnkey-site-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const projectId='juniper-cottage';
  const db=new DatabaseSync(join(directory,'project.sqlite'));
  const store=createProjectStore({...nodeDesignStorage(db),projectId});
  const {state}=setupArguments('survey',{roomId:'studio',levelId:'garden'});
  store.initializeProject({actor:{id:'fixture'},operationId:'seed',state:{...state,boards:{},viewer:{}}});
  db.close();
  const app=await startLocalProject({directory,projectId,port:0});
  t.after(()=>app.close());
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1280,height:900}});
  page.setDefaultTimeout(6000);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  const capture=process.env.RENOVATION_SCREENSHOTS;
  async function rpc(method,params) {
    const res=await fetch(app.url+'/mcp',{method:'POST',headers:{'Content-Type':'application/json',
      Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
    const {result,error}=await res.json();
    assert.ok(result && !result.isError,JSON.stringify(error ?? result?.content));
    return result;
  }
  const call=(name,args={})=>rpc('tools/call',{name,arguments:{projectId,...args}});
  const {tools}=await rpc('tools/list',{});
  const uri=tools.find(tool=>tool.name==='record_site_update')._meta.ui.resourceUri;
  const {contents:[{text:html}]}=await rpc('resources/read',{uri});
  const today=(await call('get_renovation')).structuredContent.schedule.today;
  const date=n=>new Date(Date.parse(today)+(n-4)*86400000).toISOString().slice(0,10);
  const tile=(id,title,quantity,days)=>({id,title,days,start:date(1),kind:'work',owner:'Atlas Tile',
    labor:{crewId:'atlas',trade:'tile',unit:'ft²',quantity}});
  await call('save_renovation',{operationId:'setup-plan',expectedVersion:0,targetFinish:date(20),edits:[
    {...tile('entry','Entry tile',200,4),start:date(-3),done:true,completedOn:date(0),activeDays:4},
    {...tile('kitchen','Kitchen tile',300,6),uncertainty:{earlyDays:1,lateDays:2}},
    {...tile('bath','Bath tile',350,7),dependsOn:['kitchen']},
    {id:'vanity',title:'Vanity delivery',start:date(8),days:5,kind:'material',owner:'Oak & Ash',uncertainty:{earlyDays:1,lateDays:6}},
    {id:'fit',title:'Final fit-out',start:date(1),days:2,kind:'work',dependsOn:['bath','vanity']},
    {id:'check',title:'Inspection',start:date(1),days:1,kind:'permit',
      dependsOn:['fit'],openings:[15,19,22,26].map(date),bookedOn:date(19)},
    {id:'move',title:'Move-in',start:date(1),days:1,kind:'work',dependsOn:['check']},
  ]});
  const args={expectedVersion:1,update:{taskId:'kitchen',completedOn:today,activeDays:4,note:'Grout finished. <b>All clear.</b>'}};
  const preview=await call('preview_site_update',args);
  const saved=await call('record_site_update',{...args,operationId:'kitchen-report'});
  assert.equal(saved.structuredContent.impact.deltaDays,-4);
  if (capture) await writeFile(join(capture,'result.json'),JSON.stringify({html,saved}));
  // Minimal MCP Apps host. Use an opaque origin and real cross-frame messages.
  await page.route(app.url+'/test-host',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><body></body>'}));
  await page.goto(app.url+'/test-host');
  await page.evaluate(({html,preview})=>{
    const frame=document.createElement('iframe');
    frame.sandbox='allow-scripts';
    frame.style='width:620px;border:0';
    window.addEventListener('message',({source,data})=>{
      if (source!==frame.contentWindow) return;
      const send=payload=>source.postMessage({jsonrpc:'2.0',...payload},'*');
      if (data.method==='ui/initialize') send({id:data.id,result:{protocolVersion:data.params.protocolVersion,
        hostInfo:{name:'Fixture',version:'1'},hostCapabilities:{},hostContext:{theme:'light'}}});
      if (data.method==='ui/notifications/initialized') send({method:'ui/notifications/tool-result',params:preview});
      if (data.method==='ui/notifications/size-changed') frame.height=data.params.height;
    });
    frame.srcdoc=html;
    document.body.append(frame);
  },{html,preview});
  const frame=page.frameLocator('iframe');
  await frame.getByText('Preview · Unsaved').waitFor();
  await page.evaluate(params=>document.querySelector('iframe').contentWindow.postMessage(
    {jsonrpc:'2.0',method:'ui/notifications/tool-result',params},'*'),saved);
  await frame.getByText('Saved · v2').waitFor();
  await frame.getByText('4 days earlier').waitFor();
  await frame.getByRole('button',{name:/Bath tile/}).press('Enter');
  await frame.locator('.fr-line').first().waitFor();
  await frame.locator('.fr-past .fr-line').first().waitFor();
  await frame.locator('[data-range-task=kitchen] .fr-done').waitFor();
  await frame.locator('.fr-project .fr-goal-line').waitFor();
  assert.equal(await frame.locator('.fr-bin').count(),2);
  await frame.getByText('How we estimated 6 days').press('Space');
  await frame.getByText(/62.5 ft²/).waitFor();
  await frame.locator('header').click();
  if (capture) await frame.locator('article').screenshot({path:join(capture,'chat.png')});
  await frame.getByRole('button',{name:/Inspection/}).press('Space');
  await frame.getByText(/booking stays/i).waitFor();
  await frame.locator('.source summary').click();
  assert.equal(await frame.locator('.source b').count(),0);
  await page.locator('iframe').evaluate(el=>el.style.width='332px');
  assert.ok(await frame.locator('article').evaluate(el=>el.scrollWidth<=el.clientWidth));
  const ranges=await call('show_finish_ranges');
  await page.evaluate(params=>document.querySelector('iframe').contentWindow.postMessage(
    {jsonrpc:'2.0',method:'ui/notifications/tool-result',params},'*'),ranges);
  await frame.getByText('Renovation plan',{exact:true}).waitFor();
  await frame.locator('.fr-project').press('Space');
  await frame.locator('.fr-detail').getByText(/% by then/).waitFor();
  await frame.locator('.fr-past .fr-line').first().waitFor();
  assert.ok(await frame.locator('article').evaluate(el=>el.scrollWidth<=el.clientWidth));
  const tighter=await call('preview_site_update',{expectedVersion:2,update:{
    taskId:'vanity',expectedDelivery:date(12),uncertainty:{earlyDays:1,lateDays:1},
  }});
  assert.equal(tighter.structuredContent.impact.deltaDays,0);
  await page.evaluate(params=>document.querySelector('iframe').contentWindow.postMessage(
    {jsonrpc:'2.0',method:'ui/notifications/tool-result',params},'*'),tighter);
  await frame.locator('.fr-caption').getByText(/80% → 100%/).waitFor();
  await frame.locator('.fr-project').press('Enter');
  await frame.locator('.fr-detail').getByText(/Previously/).waitFor();
  await frame.getByText('Range narrowed by 3 days').waitFor();
  await frame.getByText('Move-in sets the calendar finish after Inspection.').waitFor();
  await frame.locator('header').click();
  if (capture) await frame.locator('article').screenshot({path:join(capture,'chat-mobile.png')});
  await page.goto(app.url+'/design.html?projectId='+projectId);
  const button=name=>page.getByRole('button',{name,exact:true});
  await button('Renovation plan').press('Enter');
  await button('Compare dates').waitFor();
  await page.setViewportSize({width:1280,height:1170});
  await page.locator('.rn-update .rn-label').click();
  if (capture) await page.screenshot({path:join(capture,'viewer.png')});
  await page.setViewportSize({width:1280,height:900});
  await button('Compare dates').press('Enter');
  const dialog=page.getByRole('dialog',{name:'Site report'});
  await dialog.getByText('4 days earlier',{exact:true}).waitFor();
  await dialog.getByRole('button',{name:/Final fit-out, finish/}).press('Space');
  await dialog.locator('.fr-detail').getByText(/After Vanity delivery/).waitFor();
  if (capture) await page.screenshot({path:join(capture,'detail.png')});
  await page.keyboard.press('Escape');
  await button('Schedule').click();
  await button('Bath tile').click();
  await page.locator('.rn-form').getByLabel('Notes').fill('Use the same grout');
  await button('Save task').click();
  await page.locator('.rn-form').waitFor({state:'detached'});
  const plan=(await call('get_renovation')).structuredContent;
  assert.equal(plan.latestUpdate.version,2);
  assert.equal((await call('show_finish_ranges')).structuredContent.previous,undefined);
  assert.equal(plan.schedule.tasks.find(t=>t.id==='bath').estimatedDays,6);
  await page.locator('[data-task=kitchen]').press('Space');
  await page.locator('[data-task=kitchen]:not(:checked)').waitFor();
  const reopened=(await call('get_renovation')).structuredContent;
  assert.equal(reopened.schedule.tasks.find(t=>t.id==='bath').estimatedDays,7);
  const delivery=await call('record_site_update',{operationId:'eta',expectedVersion:reopened.version,
    update:{taskId:'vanity',expectedDelivery:date(22)}});
  await button('Refresh').click();
  await page.locator('.rn-update').getByText(/Vanity delivery expected/).waitFor();
  await button('Compare dates').click();
  await page.locator('.report').getByText(/Vanity delivery/).waitFor();
  assert.ok(delivery.structuredContent.impact.deltaDays>0);
  assert.deepEqual(errors,[]);
});
