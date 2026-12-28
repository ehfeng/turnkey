import assert from 'node:assert/strict';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {build} from 'vite';
import {comparisonContents} from '../server/comparison-mcp.mjs';
import {comparisonScene} from '../server/comparison-scene.mjs';
import {designComparisonHtml} from '../shared/design-comparison.mjs';
import {readComparisonPair} from '../shared/saved-view.mjs';
import {renderRoomComparison} from '../server/room-preview.mjs';
import {setupArguments} from './fixtures/native-home.mjs';

const roomId='west-gallery';
const viewerUrl='https://design.example/design.html?projectId=gallery&revision=first&compareTo=second&room=west-gallery';
const comparison={labelA:'Against the window',labelB:'Across the room',roomId,roomName:'Gallery',
  summary:'Moved the reading bench from the window to the opposite wall.'};
const structuredContent={fromRevisionId:'first',toRevisionId:'second',changes:[],viewerUrl,comparison};

function previews() {
  const {state}=setupArguments('sketch',{roomId,levelId:'mezzanine'});
  state.model.openings=[{id:'gallery-window',wallId:roomId+'-wall-2',kind:'window',
    widthMm:1800,heightMm:1200,offsetMm:1300,sillMm:880}];
  state.model.finishes=[{id:'wood',color:'#cd9b72'},{id:'cool',color:'#a2b7b1'}];
  state.model.rooms[0].finishId='wood';
  state.model.walls[2].finishId='cool';
  state.catalog={assets:[{id:'oak',widthMm:1350,depthMm:540,heightMm:500}]};
  state.design.instances=[{id:'bench',roomId,assetRevision:'oak',xMm:1650,yMm:2420,zMm:0,yawDeg:0}];
  const first={id:'first',state},second={id:'second',state:structuredClone(state)};
  second.state.design.instances[0].yMm=480;
  return {comparisonImages:renderRoomComparison(first,second,roomId),comparisonScene:comparisonScene(first,second,roomId)};
}

const modes=['inline','fullscreen'];

// The host decides whether to grant each request and can independently move
// a view into or out of the conversation. Simulate the actual iframe messages.
// https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx#display-modes
// https://claude.com/docs/connectors/building/mcp-apps/display-modes
async function mountCard(page,html,result) {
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
        hostCapabilities:{openLinks:{}},hostInfo:{name:'Fixture',version:'1'},
        hostContext:{theme:'light',displayMode:'inline',availableDisplayModes:['inline']}}});
      if (data.method==='ui/notifications/initialized') send({method:'ui/notifications/tool-result',params:result});
      if (data.method==='ui/notifications/size-changed') frame.height=data.params.height;
    });
    frame.srcdoc=html;
    document.body.append(frame);
  },{html,result});
  const frame=page.frameLocator('iframe');
  const post=payload=>page.locator('iframe').evaluate((el,msg)=>el.contentWindow.postMessage(msg,'*'),
    {jsonrpc:'2.0',...payload});
  const next=async method=>{
    await page.waitForFunction(method=>window.messages.some(m=>m.method===method),method);
    return page.evaluate(method=>window.messages.splice(window.messages.findIndex(m=>m.method===method),1)[0],method);
  };
  return {frame,post,next,send:(method,params)=>post({method,params}),
    flip:frame.locator('article>button:visible'),
    open:frame.getByRole('link',{name:/Open in Turnkey/}),
    image:frame.locator('figure img:visible'),
    expand:frame.getByRole('button',{name:/^View in 3D/})};
}

function checkLink(href,side,hasCamera) {
  const url=new URL(href), params=url.searchParams;
  const {initialPose,initialSide}=readComparisonPair(params,'first');
  assert.equal(initialSide,side);
  assert.equal(params.has('side'),side===1);
  assert.equal(!!initialPose,hasCamera);
  params.delete('side');
  params.delete('camera');
  assert.equal(url.href,viewerUrl);
  return initialPose;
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
  const {frame,flip,image,send,open,next}=await mountCard(page,designComparisonHtml(),result);
  await frame.getByText('Schematic preview').waitFor();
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
  checkLink((await next('ui/open-link')).params.url,1,false);
  assert.ok(await page.evaluate(()=>window.messages.every(m=>m.method.startsWith('ui/'))));
  await page.locator('iframe').evaluate(el=>el.style.width='320px');
  await send('ui/notifications/host-context-changed',{theme:'dark'});
  await frame.locator('html[data-theme=dark]').waitFor();
  assert.ok(await frame.locator('main').evaluate(el=>el.scrollWidth<=el.clientWidth));
  await send('ui/notifications/tool-result',{structuredContent});
  await frame.locator('article>button:disabled').waitFor();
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
  checkLink(await page.evaluate(()=>window.opened),1,false);
  assert.deepEqual(errors,[]);
  assert.deepEqual(requests,[]);
});

// Send real browser input at the rendered room, across the sandbox boundary.
// Dispatching events on the image would bypass hit testing and native scroll.
async function scrollConversation(page,image,gesture) {
  const before=await image.getAttribute('src');
  const box=await image.boundingBox();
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
  assert.ok(await image.getAttribute('src')===before,gesture+' changed the preview');
  await page.evaluate(()=>new Promise(resolve=>{
    document.addEventListener('scrollend',()=>resolve(),{once:true});
    scrollTo(0,0);
  }));
}

test('the card leaves scrolling to the chat and hands the selected view to the host or Turnkey',{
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
  page.setDefaultTimeout(10000);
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
  const {resourceDomains,connectDomains}=app._meta.ui.csp;
  assert.deepEqual(resourceDomains,[origin]);
  assert.deepEqual(connectDomains,[]);
  const policy=`default-src 'none'; script-src 'unsafe-inline' ${resourceDomains.join(' ')}; style-src 'unsafe-inline'; img-src data:`;
  const html=app.text.replace('<meta charset="utf-8">',`$&<meta http-equiv="Content-Security-Policy" content="${policy}">`);
  assert.ok(html.includes(policy));
  const {frame,post,send,next,flip,open,image,expand}=await mountCard(page,html,result);
  const init=await next('ui/initialize');
  assert.deepEqual(init.params.appCapabilities.availableDisplayModes,modes);
  const context=params=>send('ui/notifications/host-context-changed',params);
  const canvas=frame.locator('canvas');
  const reset=frame.getByRole('button',{name:'Reset view'});
  const focused=locator=>locator.evaluate(node=>node===document.activeElement);
  const inline=async side=>{
    await frame.getByRole('img',{name:new RegExp('^'+side+' · ')}).waitFor();
    await expand.waitFor();
    assert.equal(await canvas.count(),0);
    assert.equal(await reset.count(),0);
    return image.getAttribute('src');
  };
  const live=side=>frame.locator('canvas[aria-label^="3D design '+side+'"]').waitFor();
  const request=async key=>{
    if (key) await expand.press(key);
    else await expand.click();
    const {id,params}=await next('ui/request-display-mode');
    assert.deepEqual(params,{mode:'fullscreen'});
    return id;
  };
  const previewA=await inline('A');
  const pose=checkLink(await open.getAttribute('href'),0,true);
  assert.ok(previewA.startsWith('data:image/') && previewA!=='data:image/png;base64,'+result._meta.comparisonImages[0]);
  if (process.env.COMPARISON_3D_SCREENSHOT)
    await frame.locator('main').screenshot({path:process.env.COMPARISON_3D_SCREENSHOT});
  await scrollConversation(page,image,'wheel');
  await scrollConversation(page,image,'touch');
  assert.ok(await page.evaluate(()=>!window.messages.some(m=>m.method==='ui/open-link')));

  // Use native tab order. A host without expansion support opens the pinned
  // revision pair, with B selected and the exact camera used for both stills.
  await open.press('Tab');
  assert.ok(await focused(expand));
  await page.keyboard.press('Tab');
  assert.ok(await focused(flip));
  await page.keyboard.press('Space');
  const previewB=await inline('B');
  assert.ok(previewB!==previewA);
  await expand.click();
  assert.deepEqual(checkLink((await next('ui/open-link')).params.url,1,true),pose);
  assert.ok(await page.evaluate(()=>!window.messages.some(m=>m.method==='ui/request-display-mode')));

  // A host can decline with the existing mode or report an error. Neither
  // grants camera control or triggers an unexpected external navigation.
  await context({availableDisplayModes:modes,theme:'dark'});
  await frame.locator('html[data-theme=dark]').waitFor();
  await post({id:await request('Enter'),result:{mode:'inline'}});
  await frame.getByText(/Couldn’t expand/).waitFor();
  await post({id:await request('Space'),error:{code:-32601,message:'Unavailable'}});
  await context({theme:'light'});
  await frame.locator('html[data-theme=light]').waitFor();
  assert.ok(await inline('B')===previewB);
  assert.deepEqual(checkLink(await open.getAttribute('href'),1,true),pose);
  assert.ok(await page.evaluate(()=>!window.messages.some(m=>m.method==='ui/open-link')));

  await post({id:await request(),result:{mode:'fullscreen'}});
  await live('B');
  await context({displayMode:'fullscreen'});
  await reset.waitFor();
  await frame.getByText('Furniture shown as measured boxes.').waitFor();
  if (process.env.COMPARISON_EXPANDED_SCREENSHOT)
    await frame.locator('main').screenshot({path:process.env.COMPARISON_EXPANDED_SCREENSHOT});
  const pixels=()=>canvas.evaluate(node=>node.toDataURL());
  const original=await pixels();
  const box=await canvas.boundingBox();
  await page.mouse.move(box.x+box.width/2,box.y+box.height/2);
  await page.mouse.down();
  await page.mouse.move(box.x+box.width*0.66,box.y+box.height*0.53,{steps:5});
  await page.mouse.up();
  const rotated=await pixels();
  assert.ok(rotated!==original);
  const rotatedPose=checkLink(await open.getAttribute('href'),1,true);
  assert.notDeepEqual(rotatedPose,pose);
  await flip.press('Enter');
  await live('A');
  assert.ok(await pixels()!==rotated);
  assert.ok(await focused(flip));
  await page.keyboard.press('Space');
  await live('B');
  assert.ok(await pixels()===rotated);

  // Back in chat, both thumbnails should reflect the angle the person found.
  await page.evaluate(()=>document.body.prepend(document.createElement('input')));
  const composer=page.locator('input');
  await composer.focus();
  await context({displayMode:'inline'});
  await inline('B');
  assert.ok(await focused(composer),'closing the panel must leave the chat composer focused');
  const sandbox=page.frames().find(f=>f.parentFrame());
  await sandbox.waitForFunction(previous=>document.querySelector('figure img:not([hidden])')?.src!==previous,previewB);
  assert.ok(await inline('B')!==previewB);
  await flip.click();
  assert.ok(await inline('A')!==previewA);
  await flip.click();
  await post({id:await request(),result:{mode:'fullscreen'}});
  await live('B');
  assert.ok(await pixels()===rotated);
  await reset.click();
  assert.ok(await pixels()===original);

  // Host controls can also collapse, re-open, or replace the view.
  await context({displayMode:'inline'});
  await inline('B');
  await scrollConversation(page,image,'touch');
  await page.locator('iframe').evaluate(el=>el.style.width='320px');
  assert.ok(await frame.locator('main').evaluate(el=>el.scrollWidth<=el.clientWidth));
  // The host controls panel height. The inline card's natural height varies
  // with platform fonts and may already end above the floating composer.
  await page.locator('iframe').evaluate(el=>el.style.height='680px');
  await composer.focus();
  // https://github.com/openai/mcp-extensions/blob/main/docs/spec.md#occluding-rects
  await context({displayMode:'fullscreen',safeAreaInsets:{left:15,right:0,top:0,bottom:0},
    'openai/occludingRects':[{x:10,y:430,width:300,height:88}]});
  await live('B');
  assert.ok(await focused(composer),'a host-initiated expansion must leave the chat composer focused');
  assert.equal(await frame.locator('main').evaluate(el=>el.offsetHeight),430);
  assert.ok(await reset.evaluate(el=>el.getBoundingClientRect().bottom<=430));
  assert.ok(await canvas.evaluate(el=>el.getBoundingClientRect().left>=15));
  await context({'openai/occludingRects':[]});
  await sandbox.waitForFunction(()=>document.querySelector('main').offsetHeight===680);
  await canvas.evaluate(node=>node.getContext('webgl2').getExtension('WEBGL_lose_context').loseContext());
  await frame.getByText(/Interactive view unavailable/).waitFor();
  await canvas.waitFor({state:'detached'});
  await context({displayMode:'inline'});
  const retained=await inline('B');
  assert.ok(retained!=='data:image/png;base64,'+result._meta.comparisonImages[1]);
  await expand.click();
  checkLink((await next('ui/open-link')).params.url,1,true);
  await flip.click();
  await inline('A');

  // A fresh, 3D-only result can expand again. An earlier request's response
  // must not activate a camera over a new inline card.
  const fresh={structuredContent:{...structuredContent,comparison:{...comparison,roomName:'New gallery'}},
    _meta:{comparisonScene:result._meta.comparisonScene}};
  await send('ui/notifications/tool-result',fresh);
  await frame.getByRole('heading',{name:'New gallery'}).waitFor();
  await inline('A');
  const pending=await request();
  await send('ui/notifications/tool-result',result);
  await frame.getByRole('heading',{name:'Gallery',exact:true}).waitFor();
  await post({id:pending,result:{mode:'fullscreen'}});
  await inline('A');
  await context({displayMode:'fullscreen'});
  await live('A');
  assert.equal(await canvas.count(),1);
  await post({id:87,method:'ui/resource-teardown',params:{}});
  await canvas.waitFor({state:'detached'});

  // Legacy ChatGPT exposes a display-mode API and reports subsequent changes
  // via openai:set_globals. No host-context messages are available here.
  // https://developers.openai.com/plugins/reference#request-another-presentation-mode
  await page.goto('about:blank');
  await page.addScriptTag({content:code});
  await page.evaluate(result=>{
    window.openai={toolOutput:result.structuredContent,toolResponseMetadata:{mcp_tool_result:result},
      requestDisplayMode:async ({mode})=>{window.requested=mode; return {mode:'inline'};}};
  },result);
  await page.setContent(designComparisonHtml());
  await page.getByRole('button',{name:/Showing A/}).click();
  await page.getByRole('button',{name:/^View in 3D/}).click();
  await page.getByText(/Couldn’t expand/).waitFor();
  assert.equal(await page.evaluate(()=>window.requested),'fullscreen');
  assert.equal(await page.locator('canvas').count(),0);
  // The legacy host may repeat the full tool result while changing mode.
  await page.evaluate(()=>{
    const {toolOutput,toolResponseMetadata}=window.openai;
    const globals=structuredClone({toolOutput,toolResponseMetadata,displayMode:'fullscreen'});
    window.dispatchEvent(new CustomEvent('openai:set_globals',{detail:{globals}}));
  });
  await page.locator('canvas[aria-label^="3D design B"]').waitFor();
  await page.getByText('Furniture shown as measured boxes.').waitFor();
  assert.deepEqual(requests,[[origin+'/app/render-page.js',undefined,undefined]]);
  assert.deepEqual(errors,[]);
});
