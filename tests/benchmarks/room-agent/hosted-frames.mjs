// Two warm MCP Apps surfaces on one Chromium compositor. Only benchmark synthetic
// rooms here. Screenshots are written to an isolated local evidence directory.
import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {decodePng} from 'image-in-browser';
import {chromium} from 'playwright-core';
import {roomEditCardHtml} from '../../../shared/room-edit-card.mjs';

const panels=['immediate','control'];
const host=`<!doctype html><meta charset="utf-8"><style>
body{margin:0;padding:16px;background:#f0f1ee;display:flex;gap:16px;color:#23423e;font:15px system-ui}
h2{margin:0 0 12px;font:600 16px/24px system-ui}
iframe{border:0;width:600px;height:620px;display:block;background:white}
</style><section><h2>On Turnkey result</h2><iframe id="immediate" sandbox="allow-scripts"></iframe></section>
<section><h2>After agent reply</h2><iframe id="control" sandbox="allow-scripts"></iframe></section>`;

function deliver({panel,result}) {
  document.getElementById(panel).contentWindow.postMessage({
    jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{structuredContent:result},
  },'*');
}

// Install before the standard message listener so that the provisional state
// is known before the card is drawn. Keep the experimental surface bench-only.
function proposedCard() {
  function install() {
    const main=document.querySelector('main');
    let checking=false;
    window.addEventListener('message',event=>{
      const msg=event.data;
      if(event.source===parent&&msg?.method==='ui/notifications/tool-result'){
        checking=msg.params?.structuredContent?.checking===true;
        if(checking)main.setAttribute('aria-busy','true');
      }
    });
    new MutationObserver(()=>{
      if(!checking)return;
      const card=main.querySelector('[data-mode="preview"]');
      card.dataset.mode='speculative';
      const badge=card.querySelector('.status');
      badge.textContent='Proposed · Checking';
      badge.style.color='#955000';
      const note=document.createElement('p');
      note.textContent='Unsaved proposal. Turnkey is checking this layout.';
      card.append(note);
      main.removeAttribute('aria-busy');
    }).observe(main,{childList:true});
  }
  return roomEditCardHtml().replace('<script>','<script>('+install.toString()+')();</script><script>');
}

// DOM bounds only identify sample regions. The frame timestamp and decision
// come from actual image pixels, never a mutation observer or animation callback.
async function geometry(page,panel,mode) {
  const frame=page.frameLocator('#'+panel);
  await frame.locator('[data-mode="'+mode+'"] [data-piece]').first().waitFor();
  const offset=await page.locator('#'+panel).boundingBox();
  return frame.locator('[data-piece]').evaluateAll((pieces,offset)=>pieces.map(piece=>{
    const rect=piece.querySelector('rect').getBoundingClientRect();
    const {a,b,e,f}=piece.transform.baseVal.getItem(0).matrix;
    const angle=piece.transform.baseVal.numberOfItems>1?piece.transform.baseVal.getItem(1).angle:Math.atan2(b,a)*180/Math.PI;
    return {id:piece.dataset.piece,xMm:e,yMm:-f,yawDeg:-angle,
      x:rect.x+offset.x,y:rect.y+offset.y,w:rect.width,h:rect.height};
  }),offset);
}

// These fixture pieces are solid, rectangular and axis aligned even after a
// quarter-turn. Exclude edges and overlap so changes in labels or in the card
// header cannot count as moves. Require both vacated and newly occupied pixels.
function samples(box,other) {
  const points=[];
  for(let y=Math.ceil(box.y+2);y<box.y+box.h-2;y++)for(let x=Math.ceil(box.x+2);x<box.x+box.w-2;x++){
    if (x<other.x-2||x>other.x+other.w+2||y<other.y-2||y>other.y+other.h+2)points.push([x,y]);
  }
  assert.ok(points.length>=20,'Need a measurable change for '+box.id);
  return points;
}
function coverage(image,points) {
  let count=0;
  for(const [x,y] of points){
    const {r,g,b}=image.getPixel(x,y);
    // Body #d7b992 or cushion #ead2b2, excluding the wall, text and floor.
    if((Math.abs(r-215)<8&&Math.abs(g-185)<8&&Math.abs(b-146)<8)||
       (Math.abs(r-234)<8&&Math.abs(g-210)<8&&Math.abs(b-178)<8))count++;
  }
  return count/points.length;
}
function probes(before,after,edits,baseline,restored=false) {
  assert.ok(edits.length);
  return edits.map(({id,pose})=>{
    const from=before.find(item=>item.id===id),to=after.find(item=>item.id===id);
    assert.ok(from&&to,'Missing piece '+id);
    const target={...from,...pose};
    assert.equal(to.xMm,target.xMm,id);
    assert.equal(to.yMm,target.yMm,id);
    assert.ok(Math.abs((to.yawDeg-target.yawDeg)%360)<1e-4,id);
    const vacated=samples(from,to),occupied=samples(to,from);
    assert.ok(coverage(baseline,vacated)>.2&&coverage(baseline,occupied)<.05,'Invalid initial pixels for '+id);
    return restored ? image=>coverage(image,vacated)>.2&&coverage(image,occupied)<.05
      : image=>coverage(image,vacated)<.05&&coverage(image,occupied)>.2;
  });
}

// The badge dot is drawn in the same color as its label. Associate each
// observed label with visible pixels in that frame, not just its DOM state.
function badgeProbe({mode,label,x,y,height,color},offset,expected) {
  assert.equal(mode,expected);
  assert.equal(label,{speculative:'Proposed · Checking',preview:'Preview · Unsaved',
    saved:'Saved',unchanged:'Unchanged'}[expected]);
  return image=>{
    let count=0;
    for(let i=0;i<7;i++)for(let j=0;j<height;j++){
      const {r,g,b}=image.getPixel(Math.floor(x+offset.x)+i,Math.floor(y+offset.y)+j);
      if(Math.abs(r-color[0])<8&&Math.abs(g-color[1])<8&&Math.abs(b-color[2])<8)count++;
    }
    return count>=12;
  };
}

export async function createFrameMeter({dir}) {
  assert.ok(isAbsolute(dir),'Use an absolute evidence directory.');
  await mkdir(dir,{recursive:true,mode:0o700});
  const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE});
  try {
    const page=await browser.newPage({viewport:{width:1248,height:688},deviceScaleFactor:1});
    page.setDefaultTimeout(5000);
    await page.route('**/*',route=>route.abort());
    const cdp=await page.context().newCDPSession(page);
    const frames=[],dispatched={},errors=[];
    let before,baseline,initialPng,candidate,initial,proposal,withdrawn;
    page.on('pageerror',error=>errors.push(error.message));
    cdp.on('Page.screencastFrame',({sessionId,data,metadata})=>{
      // Ack immediately. Decode once both results have been dispatched, outside
      // the measured path. CDP timestamps are frame swap epoch seconds.
      void cdp.send('Page.screencastFrameAck',{sessionId}).catch(()=>{});
      frames.push({at:metadata.timestamp*1000,data});
    });
    const evidence=(name,data)=>writeFile(join(dir,name+'.png'),data,{mode:0o600});
    async function prepare(context) {
      initial=structuredClone(context);
      await page.setContent(host);
      await page.evaluate(html=>Promise.all([...document.querySelectorAll('iframe')].map(frame=>
        new Promise(resolve=>{frame.onload=()=>resolve();frame.srcdoc=html[frame.id];}))),
        {immediate:proposedCard(),control:roomEditCardHtml()});
      for(const panel of panels)await page.evaluate(deliver,{panel,result:{displayMode:'current',context}});
      before=await Promise.all(panels.map(panel=>geometry(page,panel,'current')));
      await page.frameLocator('#immediate').locator('main').evaluate(main=>{
        window.observedBadges=[];
        new MutationObserver(()=>{
          const badge=main.querySelector('.status');
          if(!badge)return;
          const {x,y,height}=badge.getBoundingClientRect();
          const color=getComputedStyle(badge).color.match(/\d+/g).map(Number);
          window.observedBadges.push({mode:badge.closest('[data-mode]').dataset.mode,label:badge.textContent,x,y,height,color});
        }).observe(main,{childList:true});
      });
      initialPng=await page.screenshot();
      await evidence('before',initialPng);
      baseline=decodePng({data:initialPng});
      await cdp.send('Page.startScreencast',{format:'png',everyNthFrame:1});
    }
    async function unchanged() {
      assert.deepEqual(dispatched,{});
      assert.deepEqual(await geometry(page,'immediate','current'),before[0]);
      assert.deepEqual(await page.frameLocator('#immediate').locator('main').evaluate(()=>window.observedBadges),[]);
      const png=await page.screenshot();
      assert.ok(png.equals(initialPng),'The original card must remain unchanged');
      assert.deepEqual(errors,[]);
      await evidence('unchanged',png);
    }
    async function speculate({context,edits}) {
      assert.ok(before&&!proposal&&!candidate&&edits.length);
      assert.deepEqual(context,initial,'The proposal needs the pinned original room');
      assert.ok(context.canEdit&&!context.stale&&!context.truncated&&!context.incomplete&&context.scope==='native');
      proposal={context:initial,edits:structuredClone(edits),displayMode:'preview',saved:false,checking:true};
      dispatched.speculative=Date.now();
      await page.evaluate(deliver,{panel:'immediate',result:proposal});
    }
    async function rollback() {
      assert.ok((proposal||candidate?.displayMode==='preview')&&!dispatched.rollback&&!dispatched.saved&&!dispatched.control);
      withdrawn=await geometry(page,'immediate',candidate?'preview':'speculative');
      const result={context:initial,displayMode:'unchanged',saved:false,
        issues:[{message:'Proposal withdrawn. Showing the previous layout.'}]};
      dispatched.rollback=Date.now();
      await page.evaluate(deliver,{panel:'immediate',result});
    }
    async function dispatch(panel,result) {
      assert.ok(before&&!dispatched[panel]&&!dispatched.rollback);
      assert.ok(['saved','preview'].includes(result.displayMode));
      if(proposal&&panel==='immediate'){
        assert.ok(result.displayMode==='preview'&&!result.saved&&result.status==='pass');
        assert.deepEqual(result.edits,proposal.edits,'Checked preview must preserve proposed poses');
        assert.deepEqual(result.context,initial,'Checked preview must use the pinned room');
      }
      if(panel==='immediate')candidate=structuredClone(result);
      else assert.deepEqual(result,candidate,'Control must display the same result');
      dispatched[panel]=Date.now();
      await page.evaluate(deliver,{panel,result});
    }
    async function confirm(result) {
      assert.ok(candidate?.displayMode==='preview'&&!candidate.saved&&!dispatched.control&&!dispatched.rollback);
      assert.ok(result.displayMode==='saved'&&result.saved===true);
      assert.deepEqual(result.edits,candidate.edits,'Confirmation must preserve the preview poses');
      candidate=structuredClone(result);
      dispatched.saved=Date.now();
      await page.evaluate(deliver,{panel:'immediate',result});
    }
    async function report() {
      assert.ok(withdrawn||dispatched.immediate<=dispatched.control);
      const edited=withdrawn??await geometry(page,'immediate',candidate.displayMode);
      const edits=proposal?.edits??candidate.edits;
      const moved=probes(before[0],edited,edits,baseline);
      const checks={};
      if(proposal||dispatched.saved||withdrawn) {
        const badges=await page.frameLocator('#immediate').locator('main').evaluate(()=>window.observedBadges);
        const offset=await page.locator('#immediate').boundingBox();
        const stages={speculative:'speculative',immediate:'preview',saved:'saved',rollback:'unchanged'};
        for(const [stage,mode] of Object.entries(stages)){
          if(!dispatched[stage])continue;
          const pixels=stage==='rollback'?probes(before[0],edited,edits,baseline,true):moved;
          checks[stage]=[...pixels,badgeProbe(badges.shift(),offset,mode)];
        }
        assert.equal(badges.length,0);
      }else checks.immediate=moved;
      if(withdrawn){
        assert.deepEqual(await geometry(page,'immediate','unchanged'),before[0]);
      }else{
        checks.control=probes(before[1],await geometry(page,'control',candidate.displayMode),edits,baseline);
      }
      const targets=Object.keys(checks);
      const hits={},deadline=Date.now()+5000;
      let index=0;
      while(Date.now()<deadline&&targets.some(target=>!hits[target])){
        if(index===frames.length){await delay(10);continue;}
        const {at,data}=frames[index++];
        assert.ok(Number.isFinite(at),'Missing compositor timestamp');
        const png=Buffer.from(data,'base64'),image=decodePng({data:png});
        assert.equal(image.width,baseline.width);
        assert.equal(image.height,baseline.height);
        targets.forEach(panel=>{
          if(!hits[panel]&&checks[panel].every(check=>check(image))){
            assert.ok(at>=dispatched[panel],panel+' changed before its dispatch');
            hits[panel]={at,png};
          }
        });
      }
      await cdp.send('Page.stopScreencast');
      assert.deepEqual(errors,[]);
      for(const panel of targets) {
        assert.ok(hits[panel],'No matching '+panel+' frame in '+frames.length+' compositor samples');
        await evidence(panel,hits[panel].png);
      }
      if(proposal)assert.ok(hits.speculative.at<(dispatched.immediate??dispatched.rollback),
        'No visible proposal before the next state');
      if(withdrawn&&dispatched.immediate)assert.ok(hits.immediate.at<dispatched.rollback);
      if(dispatched.saved)assert.ok(hits.immediate.at<dispatched.saved,'No visible preview before confirmation');
      return {frameCount:frames.length,
        ...(proposal&&{speculateAt:dispatched.speculative,proposedAt:hits.speculative.at}),
        ...(withdrawn&&{rollbackAt:dispatched.rollback,restoredAt:hits.rollback.at}),
        ...(dispatched.immediate&&{pushAt:dispatched.immediate,visibleAt:hits.immediate.at}),
        ...(dispatched.saved&&{confirmAt:dispatched.saved,savedAt:hits.saved.at}),
        ...(dispatched.control&&{replyAt:dispatched.control,controlAt:hits.control.at})};
    }
    return {prepare,unchanged,speculate,rollback,confirm,push:result=>dispatch('immediate',result),reply:result=>dispatch('control',result),
      report,close:()=>browser.close()};
  } catch(error) {
    await browser.close();
    throw error;
  }
}
