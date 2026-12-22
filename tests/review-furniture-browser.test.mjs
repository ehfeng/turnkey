import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {fileURLToPath} from 'node:url';
import {build} from 'vite';
import {BoxGeometry,Mesh,MeshStandardMaterial} from 'three';
import {createHash} from 'node:crypto';

const browserTest={skip:!process.env.PLAYWRIGHT_MODULE,timeout:90000};
async function openStudio(t,{webMCP=false,offset=0,envelopeOnly=false,panorama=false}={}){
  const mesh=new Mesh(new BoxGeometry(.8,.5,.35).translate(offset/1000,0,0),new MeshStandardMaterial());
  const bytes=JSON.stringify(mesh.toJSON()), hash=createHash('sha256').update(bytes).digest('hex');
  const state={model:{schemaVersion:1,levels:[{id:'wharf',name:'Wharf floor',elevationMm:0}],
    rooms:[{id:'studio',name:'Studio',levelId:'wharf',originMm:[1000,2000],yawDeg:90,
      polygonMm:[[1000,2000],[1000,6000],[-2000,6000],[-2000,2000]]},
      {id:'gallery',name:'Gallery',levelId:'wharf',originMm:[1200,2000],
        polygonMm:[[1200,2000],[5200,2000],[5200,5000],[1200,5000]]}],walls:[],openings:[]},
    catalog:{schemaVersion:1,assets:[{id:'bench-v1',name:'Window bench',widthMm:800,depthMm:350,heightMm:500,
      sha256:hash,format:'three-object-json',offsetMm:[offset,0],
      placementEnvelope:{support:'floor',minMm:[offset-400,-175,0],maxMm:[offset+400,175,500]}}]},
    design:{schemaVersion:1,geometryRevision:'version-a',instances:[]},records:{}};
  if(envelopeOnly){
    const [asset]=state.catalog.assets;
    delete asset.widthMm;delete asset.depthMm;delete asset.offsetMm;
  }
  const out=await build({configFile:false,publicDir:false,logLevel:'silent',build:{write:false,minify:false,
    lib:{entry:fileURLToPath(new URL('../preview/house-review.mjs',import.meta.url)),formats:['es'],fileName:'review'},
    rolldownOptions:{output:{codeSplitting:false}}}});
  const bundle=out[0].output.find(x=>x.type==='chunk').code;
  const html=`<style>body{margin:0}main{position:relative;width:75vw;height:76vh}.review-layout{position:fixed;top:30px;right:0;width:23vw;z-index:8} .review-layout label{display:block}</style>
    <nav></nav><main></main><script type="module">
    import {mountHouseReview} from '/runtime.js';
    const state=${JSON.stringify(state)},base=structuredClone({design:state.design,catalog:state.catalog});
    window.reviewed=[];window.saved=[];window.state=state;
    const service={editorId:'owner',load:async()=>{
        if(window.failNextLoad){window.failNextLoad=false;throw Error('Catalog unavailable.');}
        return base;
      },review:async payload=>{reviewed.push(payload);return {summary:'Reviewed',payload};},
      save:async result=>{
        if(window.failNextSave){window.failNextSave=false;throw Error('Temporary failure');}
        saved.push(result.payload);return{};
      },openSaved(){}};
    // Capture the public furniture-controller boundary while retaining all real
    // navigation, canvas and Plan controls; the room transport has its own test.
    import {mountReviewFurniture} from '/furniture.js';
    const integrated=${webMCP};
    const app=window.app=await mountHouseReview({host:document.querySelector('main'),tools:document.querySelector('nav'),
      furnitureService:integrated?service:undefined,projectId:'harbour',
      evidenceUrl:${panorama}?'/evidence.json':undefined,
      state,assetBase:'/blobs/',revisionId:'version-a',branch:'main',params:new URLSearchParams('scope=room/studio&view=plan')});
    if(!integrated)window.furniture=mountReviewFurniture({host:document.querySelector('main'),tools:document.querySelector('nav'),state,
      stage:app.stage,revisionId:'version-a',branch:'main',service,getParams:()=>app.navigation.getParams(),
      navigate:async p=>{await app.navigation.navigate(p);furniture.refresh();},onDraft:()=>{}});
    </script>`;
  const furnitureBuild=await build({configFile:false,publicDir:false,logLevel:'silent',build:{write:false,minify:false,
    lib:{entry:fileURLToPath(new URL('../preview/review-furniture.mjs',import.meta.url)),formats:['es'],fileName:'furniture'},
    rolldownOptions:{output:{codeSplitting:false}}}});
  const furnitureJS=furnitureBuild[0].output.find(x=>x.type==='chunk').code;
  const finish='a'.repeat(64)+'.svg';
  const server=createServer((req,res)=>{
    const scripts={'/runtime.js':bundle,'/furniture.js':furnitureJS};
    if(scripts[req.url]){res.setHeader('Content-Type','application/javascript');res.end(scripts[req.url]);}
    else if(req.url==='/brand.css'||/^\/brand\/[\w-]+\.woff2\?inline$/.test(req.url)) {
      res.setHeader('Content-Type',req.url==='/brand.css'?'text/css':'font/woff2');
      res.end(readFileSync(new URL('../preview'+req.url,import.meta.url)));
    }
    else if(req.url==='/evidence.json')res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({
      schemaVersion:1,sourceRevision:'version-a',images:[],models:[],panoramas:[
        {scope:'room/studio',title:'Studio panorama',views:[{title:'Lime',file:finish}]}],
    }));
    else if(req.url==='/'+finish)res.writeHead(200,{'Content-Type':'image/svg+xml'}).end(
      '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="8"><rect width="16" height="8" fill="lime"/></svg>');
    else if(req.url==='/blobs/'+hash){res.setHeader('Content-Type','application/json');res.end(bytes);}
    else{res.setHeader('Content-Type','text/html');res.end(html);}
  });
  await new Promise((o,e)=>server.listen(0,'127.0.0.1',o).once('error',e));
  t.after(()=>server.close());
  const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE,headless:true,
    args:['--enable-unsafe-swiftshader','--use-angle=swiftshader']});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1200,height:800}});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(enabled=>{
    const registry=window.registry=new Map();
    Object.defineProperty(document,'modelContext',{value:enabled?{
      async registerTool(tool,{signal}){
        if(registry.has(tool.name))throw Error('Duplicate '+tool.name);
        registry.set(tool.name,tool);
        signal.addEventListener('abort',()=>registry.delete(tool.name),{once:true});
      },
    }:undefined});
  },webMCP);
  await page.goto('http://127.0.0.1:'+server.address().port);
  const btn=(name)=>page.getByRole('button',{name,exact:true});
  async function at(x,y){
    return page.locator('svg[data-level-id="wharf"]').evaluate((el,[x,y])=>{
      const p=new DOMPoint(x,-y).matrixTransform(el.getScreenCTM());return {x:p.x,y:p.y};
    },[x,y]);
  }
  const idle=()=>page.waitForFunction(()=>!document.querySelector('.review-layout').hasAttribute('aria-busy'));
  await btn('Furniture').click();await idle();
  const call=(name,input={})=>page.evaluate(([name,input])=>registry.get('turnkey_preview_'+name).execute(input),[name,input]);
  return {page,btn,at,idle,call,errors};
}

test('place, turn, duplicate, undo, recover and reconcile a hand-placed layout',browserTest,async t=>{
  const {page,btn,at,idle,errors}=await openStudio(t);
  async function act(name,x,y,angle=0){
    await btn(name).click();await page.waitForSelector('main[data-review-placing]');
    const pt=await at(x,y);await page.mouse.move(pt.x,pt.y);
    const ghost=page.locator('[data-furniture-ghost]');await ghost.waitFor();
    const before=await ghost.getAttribute('points');
    if(angle){await page.mouse.wheel(0,angle);await page.waitForFunction(v=>document.querySelector('[data-furniture-ghost]').getAttribute('points')!==v,before);}
    await page.mouse.click(pt.x,pt.y);await page.waitForFunction(()=>!document.querySelector('main').hasAttribute('data-review-placing'));
    await idle();
  }
  await act('Place Window bench',-500,4000,60);
  let items=await page.evaluate(()=>state.design.instances);assert.equal(items.length,1);
  assert.equal(items[0].yawDeg,15);assert.ok(Math.abs(items[0].xMm-2000)<15);assert.ok(Math.abs(items[0].yMm-1500)<15);
  const id=items[0].id;
  await act('Duplicate',-500,5300,-60);items=await page.evaluate(()=>state.design.instances);
  assert.equal(items.length,2,await page.locator('.review-layout>output').innerText());assert.notEqual(items[1].id,id);assert.equal(items[1].yawDeg,0);
  await btn('Undo').click();await page.waitForFunction(()=>state.design.instances.length===1);
  await btn('Move').click();await page.keyboard.press('Escape');assert.equal(await page.locator('main[data-review-placing]').count(),0);
  await act('Move',-600,4200);assert.equal(await page.evaluate(()=>state.design.instances[0].id),id);
  await page.reload();await btn('Furniture').click();await page.waitForFunction(()=>state.design.instances[0]?.id===undefined?false:true);
  assert.equal(await page.evaluate(()=>state.design.instances[0].id),id);
  await page.getByText('Layout options',{exact:true}).click();
  await page.getByLabel('Share layout draft with this review').check();
  const local=await page.evaluate(()=>furniture.sharedDraft());
  const alternative=structuredClone(local);alternative.edits[1].pose.xMm=350;
  await page.evaluate(d=>furniture.receiveDraft(d),alternative);
  await btn('Keep my draft').click();
  assert.deepEqual(await page.evaluate(()=>furniture.sharedDraft()),local);
  alternative.edits[1].pose.xMm=450;
  await page.evaluate(d=>furniture.receiveDraft(d),alternative);await btn('Use shared draft').click();
  await page.waitForFunction(()=>state.design.instances[0].xMm===450);
  await btn('Undo').click();await idle();
  assert.deepEqual(await page.evaluate(()=>furniture.sharedDraft()),local);
  await btn('Redo').click();await idle();
  assert.deepEqual(await page.evaluate(()=>furniture.sharedDraft()),alternative);
  await page.getByLabel('Save as alternative').fill('Window option');
  assert.equal(await page.evaluate(()=>reviewed.length),0);
  await btn('Save layout').click();
  await page.waitForFunction(()=>saved.length===1);
  assert.equal(await page.evaluate(()=>saved[0].alternative),'Window option');
  assert.equal(await page.evaluate(()=>saved[0].edits.length),1);
  assert.equal(await page.evaluate(()=>saved[0].edits[0].instance.xMm),450);
  assert.deepEqual(errors,[]);
});

test('furniture hints retire separately after successful shortcuts and stay available on hover',browserTest,async t=>{
  const {page,btn,idle,call,errors}=await openStudio(t,{webMCP:true});
  await page.addStyleTag({path:fileURLToPath(new URL('../hosted/browser.css',import.meta.url))});
  await page.evaluate(()=>document.fonts.ready);
  const keys=page.locator('.layout-keys'), placed=page.getByLabel('Placed item');
  const undo=btn('Undo').locator('.tk-key-hint'), redo=btn('Redo').locator('.tk-key-hint');
  const mod=await page.evaluate(()=>/Mac|iPhone|iPad|iPod/.test(navigator.platform)?'Meta':'Control');
  async function press(key){await page.keyboard.press(key);await idle();}
  assert.ok(await undo.isHidden() && await redo.isHidden(),'disabled actions have no keycaps');
  await press(mod+'+z');

  // The bench starts 15 mm from the boundary of a rotated room.
  const instance={id:'bench',roomId:'studio',assetRevision:'bench-v1',xMm:415,yMm:1300,zMm:0,yawDeg:0};
  const {revision}=await call('state');
  const placedState=await call('apply',{expectedRevision:revision,operations:[{type:'place',instance}]});
  assert.ok(await undo.isVisible(),'an empty history cannot teach Undo');
  await call('apply',{expectedRevision:placedState.revision,operations:[{type:'move',id:'bench',pose:{xMm:600,yMm:1300}}]});
  await btn('Undo').click();await idle();
  await btn('Redo').click();await idle();
  await btn('Undo').click();await idle();
  assert.ok(await undo.isVisible() && await redo.isVisible(),'clicking buttons leaves the keyboard hints intact');
  for(const width of [336,1200]){
    await page.setViewportSize({width,height:800});
    const left=await undo.boundingBox(),right=await redo.boundingBox();
    assert.ok(left.x+left.width<=right.x,'history keycaps do not overlap at '+width+' px');
  }
  await page.getByText('Layout options',{exact:true}).click();
  const alternative=page.getByLabel('Save as alternative');
  await alternative.press('r');
  await alternative.press(mod+'+z');
  assert.ok(await undo.isVisible(),'typing retains the native undo shortcut');
  await btn('Move').click();await idle();
  assert.ok(await undo.isHidden());
  assert.equal(await btn('Undo').getAttribute('aria-keyshortcuts'),null);
  await alternative.press('Escape');
  assert.ok(await keys.getByText('Cancel').isVisible(),'Escape stays with the text field');
  await btn('Move').press('Escape');
  assert.equal(await page.locator('main[data-review-placing]').count(),0);
  assert.ok(await undo.isVisible());
  await placed.press('ArrowUp');
  await placed.press('Escape');await idle();
  assert.deepEqual((await call('state')).design.instances,[instance],'select arrows leave the piece in place');
  await placed.selectOption('');
  assert.ok(await keys.isHidden());
  await placed.selectOption('bench');
  await btn('Move').focus();
  await press('ArrowDown');
  assert.deepEqual((await call('state')).design.instances,[instance]);
  assert.equal(await keys.locator('.tk-key-hint:visible').count(),4,'typing and rejected edits do not retire hints');

  await press('ArrowUp');
  assert.ok(await keys.getByText('Nudge',{exact:true}).isHidden());
  assert.ok(await keys.getByText('Fine nudge').isVisible());
  const before=await btn('Undo').boundingBox();
  await press('Shift+ArrowUp');
  await press('r');
  assert.ok(await keys.getByText('Reverse').isVisible());
  await press('Shift+r');
  assert.ok(await keys.isHidden());
  assert.deepEqual(await btn('Undo').boundingBox(),before,'the collapsing hint group leaves button targets in place');
  await page.mouse.move(0,0);
  await btn('Move').hover();
  await page.getByRole('tooltip').filter({hasText:'Fine nudge'}).waitFor({timeout:3000});
  await page.mouse.move(0,0);
  await press(mod+'+z');
  assert.ok(await undo.isHidden() && await redo.isVisible());
  await press(mod+'+Shift+z');
  assert.ok(await redo.isHidden());
  await btn('Undo').hover();
  await page.getByRole('tooltip').filter({hasText:/Undo.*Z/}).waitFor({timeout:3000});
  await page.mouse.move(0,0);
  await placed.focus();
  await press('Tab');
  await page.getByRole('tooltip').filter({hasText:'Fine nudge'}).waitFor({timeout:3000});
  await btn('Show hints').click();
  assert.equal(await keys.locator('.tk-key-hint:visible').count(),4);
  await btn('Undo').click();await idle();
  assert.ok(await undo.isVisible() && await redo.isVisible());
  assert.deepEqual(errors,[]);
});

test('plan gestures and WebMCP share a local furniture draft, undo history and one explicit save',browserTest,async t=>{
  // The bench's model origin is off-centre and the room itself is rotated 90°.
  const {page,btn,at,idle,call,errors}=await openStudio(t,{webMCP:true,offset:125,envelopeOnly:true});
  await page.waitForFunction(()=>registry.has('turnkey_preview_undo'));
  assert.deepEqual(await page.evaluate(()=>[...registry.keys()].sort()),
    ['turnkey_preview_apply','turnkey_preview_state','turnkey_preview_undo']);
  const read=()=>call('state');
  const initial=await read();
  assert.equal(initial.baseRevisionId,'version-a');
  assert.equal(initial.dirty,false);
  const hints=page.locator('.layout-keys');
  assert.equal(await hints.textContent(),'');
  for(const [name,chord] of [['Undo','Z'],['Redo','Shift+Z']]){
    const button=btn(name), modifier=await page.evaluate(()=>/Mac|iPhone|iPad|iPod/.test(navigator.platform)?'Meta':'Control');
    assert.equal(await button.getAttribute('aria-keyshortcuts'),modifier+'+'+chord);
    assert.ok(await button.locator('.tk-key-hint').isHidden());
  }
  const plan=page.locator('svg[data-level-id="wharf"]');
  const viewport=await plan.getAttribute('viewBox');
  const center=async target=>{
    await target.waitFor();
    return target.evaluate(element=>{
      const box=element.getBoundingClientRect();
      return {x:box.x+box.width/2,y:box.y+box.height/2};
    });
  };
  const near=(a,b)=>assert.ok(Math.hypot(a.x-b.x,a.y-b.y)<2,JSON.stringify({actual:a,expected:b}));
  let cancelled=false;
  const drag=async (from,to,cancel=false)=>{
    await page.mouse.move(from.x,from.y);await page.mouse.down();
    const mode=await page.locator('main').getAttribute('data-furniture-drag');
    assert.equal(await hints.getByText('Cancel').isVisible(),!cancelled);
    assert.equal(await hints.getByText('Snap 15°').isVisible(),mode!=='move');
    await page.mouse.move(to.x,to.y,{steps:6});
    if(cancel){await page.keyboard.press('Escape');cancelled=true;}
    await page.mouse.up();await idle();
  };

  await btn('Place Window bench').click();
  await page.waitForSelector('main[data-review-placing]');
  assert.match(await hints.innerText(),/Snap 15°.*Cancel/s);
  const start=await at(-500,4000);
  await page.mouse.move(start.x,start.y);
  near(await center(plan.locator('[data-furniture-ghost]')),start);
  assert.deepEqual(await page.evaluate(()=>state.design.instances),[]);
  await drag(start,await at(-500,3200));
  const piece=plan.locator('[data-instance-id]');
  near(await center(piece),start);
  const placed=await read(), [bench]=placed.design.instances;
  assert.match(await hints.innerText(),/Nudge.*Fine nudge.*Turn 15°.*Reverse/s);
  assert.equal(placed.selectedId,bench.id);
  assert.equal(bench.roomId,'studio');
  assert.ok(Math.abs(bench.yawDeg-90)<1);
  assert.notEqual(placed.revision,initial.revision);
  assert.equal(placed.sharing,false);

  const corner=await center(plan.locator('[data-rotate-corner="0"]'));
  await page.keyboard.down('Shift');
  await drag(corner,{x:start.x+corner.y-start.y,y:start.y-corner.x+start.x});
  await page.keyboard.up('Shift');
  near(await center(piece),start);
  const turned=await read();
  assert.equal((turned.design.instances[0].yawDeg+360)%360,180);
  assert.equal(await plan.getAttribute('viewBox'),viewport);
  assert.deepEqual((await call('undo',{expectedRevision:turned.revision})).design,placed.design);
  near(await center(piece),start);

  // The body grab preserves the pick offset. Cancelling a drag leaves no undo step.
  const from={x:start.x+12,y:start.y},to={x:from.x+30,y:from.y-35};
  await drag(from,to,true);
  near(await center(piece),start);
  await btn('Move').click();await idle();
  assert.ok(await hints.isHidden(),'successful snapping and Escape retire both placement hints');
  await page.keyboard.press('Escape');
  const beforeMove=await read();
  await drag(from,to);
  near(await center(piece),{x:start.x+30,y:start.y-35});
  assert.equal(await plan.getAttribute('viewBox'),viewport);
  const dragged=await read();
  assert.equal(dragged.design.instances[0].yawDeg,bench.yawDeg);
  await page.keyboard.press('ArrowRight');await idle();
  await page.keyboard.press('Shift+ArrowLeft');await idle();
  const moved=await read();
  const distance=dragged.design.instances[0].yMm-moved.design.instances[0].yMm;
  assert.ok(Math.abs(distance-25.4*7/8)<1e-6,'Nudges follow the plan axes in a rotated room');
  const apply=expectedRevision=>call('apply',{expectedRevision,operations:[
    {type:'move',id:bench.id,pose:{xMm:2600,yMm:1900,yawDeg:0}},
    {type:'place',instance:{...bench,id:'other-bench',xMm:1000,yMm:750,yawDeg:0}},
  ]});
  await assert.rejects(apply(beforeMove.revision),/revision|changed|stale/i);
  assert.deepEqual((await read()).design,moved.design);
  const edited=await apply(moved.revision);
  assert.equal(edited.localOnly,true);
  assert.equal(edited.persisted,false);
  assert.equal(await piece.count(),2);
  assert.deepEqual(await page.evaluate(()=>state.design),edited.design);
  assert.deepEqual(await page.evaluate(()=>[reviewed.length,saved.length]),[0,0]);

  // Restore the two-operation agent command as a single undo step, including after reload.
  await page.reload();
  await page.evaluate(()=>{window.failNextLoad=true;});
  await btn('Furniture').click();await idle();
  assert.match(await page.getByRole('alert').innerText(),/Catalog unavailable/);
  assert.equal(await page.evaluate(()=>registry.size),0);
  await btn('Furniture').click();await idle();
  assert.equal(await page.getByRole('alert').count(),0);
  await page.waitForFunction(()=>registry.has('turnkey_preview_undo'));
  assert.deepEqual((await read()).design,edited.design);
  await btn('Undo').click();await idle();
  assert.equal(await piece.count(),1);
  const undone=await read();
  assert.deepEqual(undone.design,moved.design);
  assert.notEqual(undone.revision,moved.revision);

  await btn('Redo').click();await idle();
  assert.deepEqual((await read()).design,edited.design);
  assert.deepEqual(await page.evaluate(()=>[reviewed.length,saved.length]),[0,0]);
  await btn('Save layout').click();await idle();
  assert.deepEqual(await page.evaluate(()=>[reviewed.length,saved.length]),[1,1]);
  const savedEdits=await page.evaluate(()=>saved[0].edits);
  assert.deepEqual(savedEdits.map(e=>e.type),['place_furniture','place_furniture']);
  assert.deepEqual(savedEdits.map(e=>e.instance),edited.design.instances);
  await page.evaluate(()=>app.dispose());
  assert.equal(await page.evaluate(()=>registry.size),0);
  assert.deepEqual(errors,[]);
});

test('3D reloads the actual local design after editing a plan, including moves between rooms',browserTest,async t=>{
  const {page,btn,idle,call,errors}=await openStudio(t,{webMCP:true,panorama:true});
  const showRoom=async id=>{
    await btn('3D').click();
    await page.waitForFunction(id=>app.stage.isDisplaying(state,id),id);
    assert.equal(await page.locator('.layout-keys').textContent(),'');
    assert.equal(await page.evaluate(()=>app.stage.status().complete),true);
    await btn('Plan').click();
  };
  await showRoom('studio');
  const instance={id:'bench',roomId:'studio',assetRevision:'bench-v1',xMm:1800,yMm:1300,zMm:0,yawDeg:0};
  const {revision}=await call('state');
  await call('apply',{expectedRevision:revision,operations:[{type:'place',instance}]});
  assert.match(await page.locator('.layout-keys').innerText(),/Nudge/);
  await page.locator('.tk-review-evidence > summary').click();
  await btn('Studio panorama').click();
  const panorama=page.locator('.tk-evidence-panorama canvas');
  await panorama.press('ArrowRight');
  await idle();
  assert.deepEqual((await call('state')).design.instances,[instance],'panorama arrows leave the selected piece in place');
  await panorama.press('Escape');
  await showRoom('studio');
  await page.getByLabel('Room',{exact:true}).selectOption('gallery');
  assert.equal(await page.locator('[data-instance-id]').count(),0);
  const gallery=await call('state');
  assert.equal(gallery.roomId,'gallery');
  await call('apply',{expectedRevision:gallery.revision,operations:[{type:'move',id:'bench',pose:{roomId:'gallery'}}]});
  assert.equal(await page.locator('[data-instance-id]').count(),1);
  await showRoom('gallery');
  await btn('Undo').click();await idle();
  assert.equal(await page.locator('[data-instance-id]').count(),0);
  await page.getByLabel('Room',{exact:true}).selectOption('studio');
  assert.equal(await page.locator('[data-instance-id]').count(),1);
  assert.deepEqual((await call('state')).design.instances,[instance]);
  assert.deepEqual(await page.evaluate(()=>[reviewed.length,saved.length]),[0,0]);
  assert.deepEqual(errors,[]);
});

test('closing revokes WebMCP access and a failed save preserves the reviewed draft for retry',browserTest,async t=>{
  const {page,btn,idle,call,errors}=await openStudio(t,{webMCP:true});
  const initial=await call('state');
  const instance={id:'bench',roomId:'studio',assetRevision:'bench-v1',xMm:1800,yMm:1300,zMm:0,yawDeg:0};
  const draft=await call('apply',{expectedRevision:initial.revision,operations:[{type:'place',instance}]});
  await page.evaluate(()=>{window.oldUndo=registry.get('turnkey_preview_undo').execute;});
  await btn('Close furniture').click();
  assert.equal(await page.evaluate(()=>registry.size),0);
  await btn('Furniture · 1 unsaved').click();await idle();
  assert.equal(await page.evaluate(rev=>oldUndo({expectedRevision:rev}).catch(e=>e.code),draft.revision),'preview_tools_closed');
  await assert.rejects(call('undo',{expectedRevision:draft.revision}),/changed|stale/i);
  const reopened=await call('state');
  assert.deepEqual(reopened.design,draft.design);
  assert.equal(reopened.canUndo,true);

  await page.evaluate(()=>{window.failNextSave=true;});
  await btn('Save layout').click();await idle();
  assert.match(await page.locator('.review-layout>output').innerText(),/Temporary failure/);
  assert.deepEqual(await call('state'),reopened);
  assert.deepEqual(await page.evaluate(()=>[reviewed.length,saved.length]),[1,0]);
  await btn('Save layout').click();await idle();
  assert.deepEqual(await page.evaluate(()=>[reviewed.length,saved.length]),[1,1]);
  assert.equal((await call('state')).dirty,false);
  assert.deepEqual(errors,[]);
});
