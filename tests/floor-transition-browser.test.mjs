import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import test from 'node:test';
import {sourcePreviewOutput} from '../server/authoring-output.mjs';

const revision='garden-overlook-v1';
const state={
  model:{schemaVersion:1,levels:[
    {id:'garden',name:'Garden',elevationMm:0},
    {id:'overlook',name:'Overlook',elevationMm:3500},
  ],finishes:[{id:'lime',color:'#00dd20'},{id:'brick',color:'#dd1000'}],rooms:[
    {id:'fernery',name:'Fernery',levelId:'garden',finishId:'lime',polygonMm:[[0,0],[5000,0],[5000,5000],[0,5000]]},
    {id:'gallery',name:'Gallery',levelId:'overlook',finishId:'brick',polygonMm:[[6500,0],[11500,0],[11500,5000],[6500,5000]]},
  ],walls:[],openings:[]},
  design:{schemaVersion:1,geometryRevision:revision,instances:[]},
};

// Measure each solid colour in the rendered WebGL canvas. Brightness reveals the
// fade and the colour's centre tracks its on-screen movement independently of UI.
function observeFloors(){
  const source=document.querySelector('main canvas'),buffer=document.createElement('canvas');
  buffer.width=180;buffer.height=120;
  const context=buffer.getContext('2d',{willReadFrequently:true});
  function read(){
    context.drawImage(source,0,0,buffer.width,buffer.height);
    const {data}=context.getImageData(0,0,buffer.width,buffer.height);
    const lower={ink:0,x:0,y:0},upper={ink:0,x:0,y:0};
    for(let i=0;i<data.length;i+=4){
      const r=data[i],g=data[i+1],b=data[i+2];
      const floor=r>g?upper:lower;
      const ink=Math.max(0,Math.max(r,g)-Math.max(Math.min(r,g),b)-9);
      const pixel=i/4;
      floor.ink+=ink;
      floor.x+=ink*((pixel%buffer.width)+0.5);
      floor.y+=ink*(Math.floor(pixel/buffer.width)+0.5);
    }
    for(const floor of [lower,upper])if(floor.ink){floor.x/=floor.ink;floor.y/=floor.ink;}
    return {lower,upper,scope:document.querySelector('main').dataset.reviewScope};
  }
  window.floorView={
    read,
    target(){
      const {upper}=read(),box=source.getBoundingClientRect();
      return [box.left+upper.x*box.width/buffer.width,box.top+upper.y*box.height/buffer.height];
    },
    record(){
      window.floorFrames=[];
      const start=performance.now();
      let finish;
      window.recordedFloors=new Promise(resolve=>{finish=resolve;});
      function frame(){
        window.floorFrames.push(read());
        if(performance.now()-start<1000)requestAnimationFrame(frame);else finish(window.floorFrames);
      }
      frame();
    },
  };
}

test('clicking and tapping the whole house animates the other floors and respects interrupted navigation and reduced motion',{
  skip:!process.env.PLAYWRIGHT_MODULE,timeout:60000,
},async t=>{
  const {files}=await sourcePreviewOutput({state,blobs:new Map()});
  const server=createServer((req,res)=>{
    const name=new URL(req.url,'http://fixture').pathname.slice(1)||'index.html';
    if(!files.has(name)){res.writeHead(404).end();return;}
    res.setHeader('Content-Type',({'index.html':'text/html','viewer.js':'text/javascript','viewer.css':'text/css'})[name]??'application/json');
    res.end(files.get(name));
  });
  await new Promise((resolve,reject)=>server.listen(0,'127.0.0.1',resolve).once('error',reject));
  t.after(()=>server.close());
  const url=new URL('http://127.0.0.1:'+server.address().port);
  url.searchParams.set('revision',revision);
  const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
  const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(()=>browser.close());

  for(const [input,motion] of [['mouse','no-preference'],['touch','no-preference'],['touch','reduce']]){
    const page=await browser.newPage({hasTouch:input==='touch',reducedMotion:motion,viewport:{width:700,height:480}});
    try {
      await page.goto(url.href);
      await page.locator('#status').waitFor({state:'hidden'});
      await page.evaluate(observeFloors);
      const initial=await page.evaluate(()=>window.floorView.read());
      assert.ok(initial.lower.ink>3000&&initial.upper.ink>3000,'two visible fixture floors');
      const point=await page.evaluate(()=>window.floorView.target());
      await page.evaluate(()=>window.floorView.record());
      if(input==='touch')await page.touchscreen.tap(...point);
      else await page.mouse.click(...point);
      await page.waitForURL(u=>u.searchParams.get('scope')==='level/overlook');
      const frames=(await page.evaluate(()=>window.recordedFloors)).filter(f=>f.scope==='level/overlook');
      const selected=frames.at(-1);
      assert.equal(selected.lower.ink,0,'other floor leaves the frame');
      assert.ok(selected.upper.ink>initial.upper.ink*.9,'selected floor stays visible');
      assert.ok(Math.hypot(selected.upper.x-initial.upper.x,selected.upper.y-initial.upper.y)<1,'selected floor stays in place');
      if(motion==='reduce'){
        assert.ok(frames.every(f=>f.lower.ink===0),'reduced motion immediately isolates the selection');
        await page.reload();await page.locator('#status').waitFor({state:'hidden'});await page.evaluate(observeFloors);
        assert.equal((await page.evaluate(()=>window.floorView.read())).lower.ink,0,'pinned entry opens the exact floor');
      }else{
        const ink=frames.map(f=>f.lower.ink).filter(v=>v>0&&v<initial.lower.ink*.98);
        assert.ok(new Set(ink).size>=2,'nonselected floor is visible at distinct fading opacities: '+input);
        if(input==='touch')assert.ok(frames.some(f=>f.lower.ink>initial.lower.ink*.025&&f.lower.y>initial.lower.y+.3),'departing lower floor moves down during the fade');
        await page.evaluate(()=>window.floorView.record());
        await page.getByRole('button',{name:'Up to Whole house'}).click();
        await page.waitForFunction(full=>window.floorFrames.some(f=>f.scope==='house' && f.lower.ink>full*.03 && f.lower.ink<full*.8),initial.lower.ink);
        // Interrupt the return via the actual selector before the original floor settles.
        await page.getByLabel('Floor',{exact:true}).selectOption('garden');
        await page.waitForURL(u=>u.searchParams.get('scope')==='level/garden');
        await page.waitForFunction(full=>{const f=window.floorView.read();return f.lower.ink>full*.99 && f.upper.ink===0;},initial.lower.ink);
        const settled=await page.evaluate(()=>window.floorView.read());
        assert.ok(Math.abs(settled.lower.y-initial.lower.y)<1);
        if(input==='mouse'){
          await page.mouse.move(350,275);await page.mouse.down();
          await page.mouse.move(475,305,{steps:8});await page.mouse.up();
          const orbited=await page.evaluate(()=>window.floorView.read());
          assert.ok(Math.hypot(orbited.lower.x-settled.lower.x,orbited.lower.y-settled.lower.y)>2,'camera orbits the isolated floor');
          await page.getByRole('button',{name:'Up to Whole house'}).click();
          await page.waitForFunction(start=>{
            const {upper,lower}=window.floorView.read();
            return upper.ink>start.upper.ink*.99 && lower.ink>start.lower.ink*.99 &&
              Math.hypot(upper.x-start.upper.x,upper.y-start.upper.y)<1 &&
              Math.hypot(lower.x-start.lower.x,lower.y-start.lower.y)<1;
          },initial);
        }
        const deepLink=new URL(url);deepLink.searchParams.set('scope','level/garden');
        await page.goto(deepLink.href);await page.locator('#status').waitFor({state:'hidden'});await page.evaluate(observeFloors);
        assert.equal((await page.evaluate(()=>window.floorView.read())).upper.ink,0,'normal-motion deep link opens the settled floor immediately');
      }
      assert.equal(new URL(page.url()).searchParams.get('revision'),revision);
    }finally{await page.close();}
  }
});
