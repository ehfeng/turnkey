import assert from 'node:assert/strict';
import test from 'node:test';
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
  return renderRoomComparison(first,second,roomId);
}

test('the comparison template is self-contained and carries no home data',()=>{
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
  const comparisonImages=previews();
  assert.notEqual(comparisonImages[0],comparisonImages[1]);
  const result={structuredContent,_meta:{comparisonImages}};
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
  },{html:designComparisonHtml(),result});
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
