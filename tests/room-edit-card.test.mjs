import test from 'node:test';
import assert from 'node:assert/strict';
import {roomEditCardHtml} from '../shared/room-edit-card.mjs';

const context={
  projectId:'amber',branch:'main',revisionId:'r1',roomId:'den',scope:'native',editPath:'typed',stale:false,
  room:{id:'den',name:'Garden room',originMm:[6000,500],yawDeg:90,
    polygonMm:[[6000,500],[6000,5500],[2000,5500],[2000,500]]},
  furniture:[
    {id:'seat',name:'Chair',placementEnvelope:'measured',offsetMm:[500,200],xMm:1000,yMm:1400,yawDeg:0,widthMm:600,depthMm:500},
    {id:'desk',name:'Desk',xMm:3600,yMm:1400,yawDeg:0,widthMm:1000,depthMm:600,offsetMm:[50,20]},
    {id:'shelf',name:'Shelf',xMm:3600,yMm:3300,yawDeg:0,widthMm:600,depthMm:450,offsetMm:[15,20],placementEnvelope:'measured',
      bounds:{minMm:[-420,-200,0],maxMm:[780,200,1800]}},
  ],
};
const preview={displayMode:'preview',saved:false,status:'pass',baseRevisionId:'r1',context,
  edits:[{type:'move_furniture',id:'seat',pose:{xMm:1300,yawDeg:90}}],
  clearances:[
    {instanceIds:['seat','desk'],status:'measured',distanceMm:1600,minimumMm:1500,met:true},
    {instanceIds:['desk','shelf'],status:'measured',distanceMm:1380},
  ]};

test('room edit template contains no home data, requests or external resources',()=>{
  const html=roomEditCardHtml();
  assert.doesNotMatch(html,/\s(?:src|href)=|@import|\bfetch\(|tools\/call|<iframe|innerHTML|Garden room/);
  assert.match(html,/ui\/notifications\/tool-result/);
  assert.match(html,/openai:set_globals/);
  assert.doesNotThrow(()=>new Function(html.match(/<script>([\s\S]*)<\/script>/)[1]));
});

test('the isolated card immediately projects preview poses and keeps confirmed state on refusal',{
  skip:!process.env.PLAYWRIGHT_MODULE,
},async t=>{
  const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:620,height:700}});
  page.setDefaultTimeout(3500);
  const errors=[],requests=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('request',r=>requests.push(r.url()));
  await page.route('**/*',route=>route.abort());
  await page.evaluate(html=>{
    const frame=document.createElement('iframe');
    frame.sandbox='allow-scripts';
    frame.style='width:600px;height:620px;border:0';
    window.addEventListener('message',({source,data})=>{
      if (source!==frame.contentWindow) return;
      if (data.method==='ui/initialize') source.postMessage({jsonrpc:'2.0',id:data.id,result:{hostContext:{theme:'light'}}},'*');
      if (data.method==='ui/notifications/initialized') window.ready=true;
      if (data.method==='ui/notifications/size-changed') frame.height=data.params.height;
    });
    frame.srcdoc=html;
    document.body.append(frame);
  },roomEditCardHtml());
  await page.waitForFunction(()=>window.ready);
  const frame=page.frameLocator('iframe');
  const show=(structuredContent,_meta)=>page.locator('iframe').evaluate((frame,params)=>{
    frame.contentWindow.postMessage({jsonrpc:'2.0',method:'ui/notifications/tool-result',params},'*');
  },{structuredContent,_meta});
  const piece=id=>frame.locator('[data-piece="'+id+'"]');
  const current={displayMode:'current',context};
  await show(current);
  await frame.locator('[data-mode="current"]').waitFor();
  const points=await frame.locator('svg polygon').first().evaluate(p=>[...p.points].map(({x,y})=>[Math.round(x)||0,Math.round(y)||0]));
  assert.deepEqual(points,[[0,0],[5000,0],[5000,-4000],[0,-4000]]);
  assert.match(await piece('desk').getAttribute('transform'),/translate\(50 -20\)/);
  assert.match(await piece('shelf').getAttribute('transform'),/translate\(180 0\)/);
  assert.equal(await piece('shelf').locator('rect').first().getAttribute('width'),'1200');
  assert.equal(await piece('shelf').locator('rect').first().getAttribute('height'),'400');
  const start=await piece('seat').getAttribute('transform');
  assert.match(start,/translate\(0 0\)$/);
  await show(preview);
  await frame.locator('[data-mode="preview"]').waitFor();
  assert.match(await piece('seat').getAttribute('transform'),/translate\(1300 -1400\) rotate\(-90\)/);
  assert.match(await frame.locator('article').innerText(),/unsaved/i);
  assert.deepEqual(await frame.locator('.gap strong').allTextContents(),['1,600 mm','1,380 mm']);
  await show({...preview,status:'blocked',displayMode:'unchanged',issues:[{message:'Too little clearance.'}],
    clearances:[{...preview.clearances[0],minimumMm:1700,met:false}]});
  await frame.locator('[data-mode="unchanged"]').waitFor();
  assert.equal(await piece('seat').getAttribute('transform'),start);
  assert.match(await frame.locator('article').innerText(),/Too little clearance/);
  assert.equal(await frame.locator('.failed .minimum').textContent(),'Below 1,700 mm');
  const saved={...preview,saved:true,displayMode:'saved',revisionId:'r2',context:{...context,revisionId:'r2',
    furniture:context.furniture.map(item=>item.id==='seat'?{...item,xMm:1700}:item)}};
  await show(saved);
  await frame.locator('[data-mode="saved"]').waitFor();
  assert.match(await piece('seat').getAttribute('transform'),/translate\(1700 -1400\)/);
  await show({...saved,context:{...saved.context,stale:true}});
  await frame.getByText('Saved earlier').waitFor();
  assert.equal(await frame.locator('svg').count(),0);
  await show({...saved,context:null});
  await frame.getByText(/unavailable/).waitFor();
  assert.match(await frame.locator('article').innerText(),/Saved/);

  // A legacy client can deliver its globals before the first MCP event.
  const app=page.frames()[1];
  const legacy=(toolOutput,toolResponseMetadata)=>app.evaluate(globals=>{
    window.dispatchEvent(new CustomEvent('openai:set_globals',{detail:{globals}}));
  },{toolOutput,toolResponseMetadata});
  const {context:previewRoom,...onlyPreview}={...preview,projectId:'amber',branch:'main',roomId:'den'};
  const metadata=room=>({'turnkey.place/roomContext':room});
  await show(onlyPreview,metadata(previewRoom));
  await frame.locator('[data-mode="preview"]').waitFor();
  assert.match(await piece('seat').getAttribute('transform'),/translate\(1300 -1400\)/);
  const {context:savedRoom,...onlySaved}={...saved,projectId:'amber',branch:'main',roomId:'den'};
  await show(onlySaved,metadata(savedRoom));
  await frame.locator('[data-mode="saved"]').waitFor();
  assert.match(await piece('seat').getAttribute('transform'),/translate\(1700 -1400\)/);
  await show(onlyPreview);
  await frame.getByText(/unavailable/).waitFor();
  assert.deepEqual(await frame.locator('.gap strong').allTextContents(),['1,600 mm','1,380 mm']);
  await legacy(onlyPreview,metadata(previewRoom));
  assert.equal(await frame.locator('[data-piece]').count(),3);
  for (const patch of [{roomId:'other'},{branch:'other'},{projectId:'other'},{revisionId:'r2'},{stale:true},
    {headRevisionId:'r3'},{editPath:'working_copy'},{scope:'source_inputs'},{truncated:true},{incomplete:true}]) {
    await legacy(onlyPreview,metadata({...previewRoom,...patch}));
    assert.equal(await frame.locator('svg').count(),0);
    assert.doesNotMatch(await frame.locator('article').innerText(),/Garden room|Chair/);
  }
  await legacy(preview,metadata({...previewRoom,room:{...previewRoom.room,name:'Override'}}));
  assert.equal(await frame.locator('h2').textContent(),'Garden room');
  for (const update of [{truncated:true},{revisionId:'wrong'},{furniture:[null]}, {room:{polygonMm:[[1,2]]}},
    {furniture:[{...context.furniture[1],offsetMm:0}]},{furniture:[{...context.furniture[0],widthMm:null}]}]) {
    await legacy({...preview,context:{...context,...update}});
    assert.equal(await frame.locator('svg').count(),0);
  }
  await legacy({...preview,context:{...context,room:{...context.room,name:'<img src=x onerror=alert(1)>'}}});
  assert.equal(await frame.locator('h2').textContent(),'<img src=x onerror=alert(1)>');
  assert.equal(await frame.locator('img').count(),0);
  assert.equal(await frame.locator('[data-piece]').count(),3);
  await app.evaluate(result=>window.postMessage({jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{structuredContent:result}},'*'),saved);
  await app.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
  assert.equal(await frame.locator('article').getAttribute('data-mode'),'preview');
  assert.deepEqual(requests,[]);
  assert.deepEqual(errors,[]);
});
