import assert from 'node:assert/strict';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {build} from 'vite';
import {comparisonContents} from '../server/comparison-mcp.mjs';
import {comparisonScene} from '../server/comparison-scene.mjs';
import {designComparisonHtml} from '../shared/design-comparison.mjs';
import {renderRoomComparison} from '../server/room-preview.mjs';
import {setupArguments} from './fixtures/native-home.mjs';

const roomId='west-gallery';
const viewerUrl='https://design.example/design.html?projectId=gallery&revision=first&compareTo=second&room=west-gallery';
const comparison={labelA:'Against the window',labelB:'Across the room',roomId,roomName:'Gallery',
  summary:'Moved the reading bench from the window to the opposite wall.'};
const structuredContent={fromRevisionId:'first',toRevisionId:'second',changes:[],viewerUrl,comparison};

function previews() {
  const {state}=setupArguments('sketch',{roomId,levelId:'mezzanine'});
  state.catalog={assets:[{id:'oak',widthMm:1350,depthMm:540,heightMm:500}]};
  state.design.instances=[{id:'bench',roomId,assetRevision:'oak',xMm:1650,yMm:480,zMm:0,yawDeg:0}];
  const first={id:'first',state},second={id:'second',state:structuredClone(state)};
  second.state.design.instances[0].yMm=2420;
  return {comparisonImages:renderRoomComparison(first,second,roomId),comparisonScene:comparisonScene(first,second,roomId)};
}

async function mountCard(page,html,result) {
  // https://apps.extensions.modelcontextprotocol.io/api/interfaces/app.McpUiHostCapabilities.html
  await page.evaluate(({html,result})=>{
    window.messages=[];
    const frame=document.createElement('iframe');
    frame.sandbox='allow-scripts';
    frame.style='width:600px;border:0';
    window.addEventListener('message',({source,data})=>{
      if (source!==frame.contentWindow) return;
      window.messages.push(data);
      const send=payload=>source.postMessage({jsonrpc:'2.0',...payload},'*');
      if (data.method==='ui/initialize') send({id:data.id,result:{protocolVersion:data.params.protocolVersion,
        hostCapabilities:{openLinks:{}},hostInfo:{name:'Fixture',version:'1'},hostContext:{theme:'light'}}});
      if (data.method==='ui/notifications/initialized') send({method:'ui/notifications/tool-result',params:result});
      if (data.method==='ui/notifications/size-changed') frame.height=data.params.height;
    });
    frame.srcdoc=html;
    document.body.append(frame);
  },{html,result});
}

test('the comparison template carries no home data or embedded project pages',()=>{
  const html=designComparisonHtml();
  assert.doesNotMatch(html,/\s(?:src|href)=|@import|\bfetch\(|tools\/call|<iframe/);
  assert.ok(!html.includes(viewerUrl));
  assert.match(html,/ui\/notifications\/tool-result/);
});

test('the card flips two matched images locally and keeps a usable summary without them',{
  skip:!process.env.PLAYWRIGHT_MODULE,
},async t=>{
  const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  page.setDefaultTimeout(5000);
  // Give the host a real site before it creates an opaque sandboxed frame.
  await page.route('https://host.example/',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><body>'}));
  await page.goto('https://host.example/');
  const errors=[],requests=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.on('request',request=>requests.push(request.url()));
  const {comparisonImages}=previews();
  assert.notEqual(comparisonImages[0],comparisonImages[1]);
  const result={structuredContent,_meta:{comparisonImages}};
  await mountCard(page,designComparisonHtml(),result);
  const frame=page.frameLocator('iframe'), flip=frame.getByRole('button'), image=frame.getByRole('img');
  const send=(method,params)=>page.locator('iframe').evaluate((el,msg)=>el.contentWindow.postMessage(msg,'*'),
    {jsonrpc:'2.0',method,params});
  const open=frame.getByRole('link',{name:/Open in Turnkey/});
  const verify=async (side,index)=>{
    await frame.getByRole('img',{name:new RegExp('^'+side+' · ')}).waitFor();
    assert.equal(await image.getAttribute('src'),'data:image/png;base64,'+comparisonImages[index]);
  };
  await verify('A',0);
  if (process.env.COMPARISON_SCREENSHOT)
    await frame.locator('main').screenshot({path:process.env.COMPARISON_SCREENSHOT});
  const initial=await image.boundingBox();
  await flip.press('Space');
  await verify('B',1);
  assert.deepEqual(await image.boundingBox(),initial);
  await flip.press('Enter');
  await verify('A',0);
  await flip.click();
  await verify('B',1);
  await open.press('Space');
  await verify('B',1);
  await open.press('Enter');
  await page.waitForFunction(()=>window.messages.some(m=>m.method==='ui/open-link'));
  assert.deepEqual(await page.evaluate(()=>window.messages.find(m=>m.method==='ui/open-link').params),{url:viewerUrl});
  assert.ok(await page.evaluate(()=>window.messages.every(m=>m.method.startsWith('ui/'))));
  await page.locator('iframe').evaluate(el=>el.style.width='320px');
  await send('ui/notifications/host-context-changed',{theme:'dark'});
  await frame.locator('html[data-theme=dark]').waitFor();
  assert.ok(await frame.locator('main').evaluate(el=>el.scrollWidth<=el.clientWidth));
  await send('ui/notifications/tool-result',{structuredContent});
  await frame.locator('button:disabled').waitFor();
  await frame.getByText('Room previews unavailable.').waitFor();
  assert.equal(await image.count(),0);
  assert.equal(await open.getAttribute('href'),viewerUrl);
  await frame.getByText(comparison.summary).waitFor();
  await send('ui/notifications/tool-result',{structuredContent:{...structuredContent,viewerUrl:'javascript:alert(1)',
    comparison:{...comparison,summary:'<b>Different floor</b>'}}});
  await frame.getByText('<b>Different floor</b>').waitFor();
  assert.equal(await open.count(),0);
  await send('ui/notifications/tool-result',{structuredContent,_meta:{comparisonImages:[comparisonImages[0],'corrupt']}});
  await frame.getByText(comparison.summary).waitFor();
  await frame.getByText('Room previews unavailable.').waitFor();
  assert.equal(await image.count(),0);
  await send('ui/notifications/tool-result',{isError:true,structuredContent:{error:'unavailable'}});
  await frame.getByText(/Comparison unavailable/).waitFor();
  assert.equal(await flip.count(),0);

  // Legacy ChatGPT host. Only the metadata envelope includes the images.
  await page.goto('about:blank');
  await page.evaluate(result=>{
    window.openai={toolOutput:result.structuredContent,toolResponseMetadata:{mcp_tool_result:result},
      openExternal:({href})=>window.opened=href};
  },result);
  await page.setContent(designComparisonHtml());
  await page.getByRole('button',{name:/Showing A/}).click();
  await page.getByRole('img',{name:/^B · Across/}).waitFor();
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('openai:set_globals',{detail:{globals:{theme:'dark'}}})));
  await page.locator('html[data-theme=dark]').waitFor();
  assert.ok(await page.getByRole('img',{name:/^B · Across/}).isVisible());
  await page.getByRole('link').press('Enter');
  assert.equal(await page.evaluate(()=>window.opened),viewerUrl);
  assert.deepEqual(errors,[]);
  assert.deepEqual(requests,[]);
});

test('the MCP sandbox scrolls with the conversation until Explore 3D, switches and recovers from WebGL loss',{
  skip:!process.env.PLAYWRIGHT_MODULE,timeout:60000,
},async t=>{
  const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(()=>browser.close());
  const entry=fileURLToPath(new URL('../preview/render-page.mjs',import.meta.url));
  const [bundle]=await build({configFile:false,logLevel:'silent',publicDir:false,build:{write:false,
    lib:{entry,name:'TurnkeyRenderPage',formats:['iife']}}});
  const code=bundle.output.find(item=>item.type==='chunk').code;
  const origin=new URL(viewerUrl).origin;
  const app=await comparisonContents(origin);
  const page=await browser.newPage({hasTouch:true,viewport:{width:900,height:900}});
  page.setDefaultTimeout(7000);
  const requests=[],errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.context().addCookies([{url:origin,name:'session',value:'private',sameSite:'None',secure:true}]);
  await page.route('**/*',async route=>{
    const request=route.request();
    if (request.url()==='https://host.example/') return route.fulfill({contentType:'text/html',
      body:'<!doctype html><body style="min-height:300vh;padding-top:120px">'});
    const headers=await request.allHeaders();
    requests.push([request.url().split('?')[0],headers.cookie,headers.referer]);
    if (!request.url().startsWith(origin+'/app/render-page.js?v=')) return route.abort();
    return route.fulfill({contentType:'application/javascript',headers:{'Access-Control-Allow-Origin':'*'},body:code});
  });
  await page.goto('https://host.example/');
  const result={structuredContent,_meta:previews()};
  await mountCard(page,app.text,result);
  const frame=page.frameLocator('iframe');
  const canvas=frame.locator('canvas');
  const toggle=frame.locator('article>button');
  const explore=frame.getByRole('button',{name:'Explore 3D',exact:true});
  const done=frame.getByRole('button',{name:'Done',exact:true});
  const reset=frame.getByRole('button',{name:'Reset view'});
  const send=(method,params)=>page.locator('iframe').evaluate((el,msg)=>el.contentWindow.postMessage(msg,'*'),
    {jsonrpc:'2.0',id:87,method,params});
  await reset.waitFor();
  const pixels=()=>canvas.evaluate(node=>node.toDataURL());
  // Send real browser input at the rendered room, across the sandbox boundary.
  // Dispatching events on the canvas would bypass hit testing and native scroll.
  async function scrollConversation(gesture) {
    const before=await pixels();
    const box=await canvas.boundingBox();
    const x=box.x+box.width/2,y=box.y+box.height/2;
    await page.waitForFunction(({x,y})=>document.elementFromPoint(x,y)===document.querySelector('iframe'),{x,y});
    const initialOffset=await page.evaluate(()=>{
      window.finishedScroll=false;
      document.addEventListener('scrollend',()=>window.finishedScroll=true,{once:true});
      return scrollY;
    });
    if (gesture==='touch') {
      const touch=await page.context().newCDPSession(page);
      const swipe=(type,dy)=>touch.send('Input.dispatchTouchEvent',{type,
        touchPoints:type==='touchEnd'?[]:[{id:0,x,y:y-dy}]});
      await swipe('touchStart',0);
      for (const distance of [20,40,60,80]) await swipe('touchMove',distance);
      await swipe('touchEnd');
      await touch.detach();
    } else {
      await page.mouse.move(x,y);
      await page.mouse.wheel(0,100);
    }
    await page.waitForFunction(y=>window.finishedScroll && scrollY>y+20,initialOffset);
    assert.ok(await pixels()===before,gesture+' changed the passive camera');
    await page.evaluate(()=>new Promise(resolve=>{
      document.addEventListener('scrollend',()=>resolve(),{once:true});
      scrollTo(0,0);
    }));
  }
  const original=await pixels();
  await scrollConversation('wheel');
  await scrollConversation('touch');
  await toggle.click();
  await frame.locator('canvas[aria-label^="3D design B"]').waitFor();
  assert.ok(await pixels()!==original);
  await toggle.press('Space');
  await frame.locator('canvas[aria-label^="3D design A"]').waitFor();
  assert.ok(await pixels()===original);
  await page.keyboard.press('Escape');
  assert.ok(await toggle.evaluate(button=>button===document.activeElement));
  assert.equal(await explore.getAttribute('aria-keyshortcuts'),null);

  await explore.press('Enter');
  await done.waitFor();
  assert.ok(await canvas.evaluate(node=>node===document.activeElement));
  await page.keyboard.press('Shift+Escape');
  assert.equal(await done.getAttribute('aria-keyshortcuts'),'Escape');
  const active=await canvas.boundingBox();
  await page.mouse.move(active.x+active.width/2,active.y+active.height/2);
  const activeOffset=await page.evaluate(()=>scrollY);
  await page.mouse.wheel(0,100);
  await page.frames().find(f=>f.parentFrame()).waitForFunction(
    before=>document.querySelector('canvas').toDataURL()!==before,original);
  assert.equal(await page.evaluate(()=>scrollY),activeOffset);
  const zoomed=await pixels();
  await done.click();
  await explore.waitFor();
  assert.ok(await pixels()===zoomed);
  await scrollConversation('wheel');

  await explore.click();
  const box=await canvas.boundingBox();
  await page.mouse.move(box.x+box.width/2,box.y+box.height/2);
  await page.mouse.down();
  await page.mouse.move(box.x+box.width*0.66,box.y+box.height*0.53,{steps:5});
  await page.mouse.up();
  const rotated=await pixels();
  assert.ok(rotated!==zoomed);
  await toggle.press('Space');
  await frame.locator('canvas[aria-label^="3D design B"]').waitFor();
  assert.ok((await pixels())!==rotated);
  assert.ok(await toggle.evaluate(button=>document.activeElement===button));
  await page.keyboard.press('Space');
  await frame.locator('canvas[aria-label^="3D design A"]').waitFor();
  assert.ok((await pixels())===rotated);
  await page.keyboard.press('Escape');
  await explore.waitFor();
  assert.ok(await explore.evaluate(button=>button===document.activeElement));
  assert.ok(await pixels()===rotated);
  await scrollConversation('touch');
  await explore.click();
  await reset.click();
  assert.ok((await pixels())===original);
  await page.mouse.click(800,80); // Back in the surrounding conversation.
  await explore.waitFor();
  await scrollConversation('wheel');
  await explore.click();
  await done.waitFor();
  await send('ui/notifications/tool-result',result);
  await explore.waitFor();
  await scrollConversation('wheel');
  await page.locator('iframe').evaluate(el=>el.style.width='320px');
  assert.ok(await frame.locator('main').evaluate(el=>el.scrollWidth<=el.clientWidth));
  await canvas.evaluate(node=>node.getContext('webgl2').getExtension('WEBGL_lose_context').loseContext());
  await frame.getByText('Static preview').waitFor();
  await toggle.click();
  await frame.getByRole('img',{name:/^B · Across/}).waitFor();
  // A subsequent tool result may have only 3D data (e.g. a paint change).
  await send('ui/notifications/tool-result',{structuredContent,_meta:{comparisonScene:result._meta.comparisonScene}});
  await explore.waitFor();
  await explore.click();
  await reset.waitFor();
  assert.equal(await canvas.count(),1);
  await send('ui/resource-teardown',{});
  await canvas.waitFor({state:'detached'});
  assert.deepEqual(requests,[[origin+'/app/render-page.js',undefined,undefined]]);
  assert.deepEqual(errors,[]);
});
