import {lightingPath, stillLighting, stillOrigin} from './still-lighting.mjs';

const viewport={width:640,height:480};

async function launchBrowser() {
  const {chromium}=await import('playwright-core');
  return chromium.launch({headless:true,chromiumSandbox:true,executablePath:process.env.TURNKEY_SOURCE_BROWSER,
    env:{PATH:process.env.PATH,LANG:'en_US.UTF-8'},args:['--enable-unsafe-swiftshader','--use-angle=swiftshader','--disable-background-networking']});
}

// A split build stores the scene before a separate renderer can fetch it.
// Use that interval for the public rig only when a still has been requested.
export function prepareStillLighting(blobs,load=stillLighting) {
  for(const bytes of blobs.values()) {
    if(!(bytes instanceof Uint8Array)) continue;
    const data=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength);
    // This is just a hint. The viewer selects its validated sigma and
    // generates lighting itself if no matching texture is available.
    const start=data.indexOf('"turnkeyRoomEnvironment"');
    if(start>=0 && /"sigma"\s*:\s*0\.04(?=\s*[,}])/.test(data.toString('utf8',start,start+192)))
      return load(launchBrowser);
  }
}

async function openPage() {
  const browser=await launchBrowser();
  try {
    const context=await browser.newContext({viewport,serviceWorkers:'block',acceptDownloads:false});
    return {browser,context,page:await context.newPage()};
  } catch(error) {
    await browser.close();
    throw error;
  }
}

// One job, one fresh sandbox. Only a blank page is prepared before the
// caller has finished compiling or verifying the retained files.
export function prepareSourceStill() {
  const ready=openPage();
  // A launch can fail before the caller reaches capture, or the job can
  // fail first. Observe the rejection now and propagate it only on capture.
  ready.catch(()=>{});
  let closing,used=false;
  const close=()=>closing??=ready.then(({browser})=>browser.close(),()=>{});
  async function capture(files,roomId,orbitDeg) {
    if(used || closing) throw Error('Preview browser already used or closed.');
    used=true;
    try {
      const {context,page}=await ready;
      if(closing) throw Error('Preview browser closed.');
      return await render(context,page,files,roomId,orbitDeg);
    } finally {
      await close();
    }
  }
  return {capture,close};
}

export function captureSourceStill(files,roomId,orbitDeg) {
  return prepareSourceStill().capture(files,roomId,orbitDeg);
}

async function render(context,page,files,roomId,orbitDeg) {
  const origin=stillOrigin;
  let lightingRequested=false;
  await context.route('**/*',async route=>{
    const url=new URL(route.request().url()),path=url.pathname.slice(1);
    if(url.origin!==origin) return route.abort();
    if(url.pathname===lightingPath) {
      if(lightingRequested || url.search || route.request().method()!=='GET' ||
        route.request().frame()!==page.mainFrame()) return route.abort();
      lightingRequested=true;
      const body=await stillLighting(context.browser());
      if(page.isClosed()) return;
      return body ? route.fulfill({contentType:'application/octet-stream',body}) : route.abort();
    }
    if(!files.has(path)) return route.abort();
    const contentType={'index.html':'text/html','viewer.css':'text/css','viewer.js':'text/javascript'}[path]??'application/json';
    return route.fulfill({contentType,body:Buffer.from(files.get(path))});
  });
  const params = new URLSearchParams({still:'1'});
  if (roomId) {
    params.set('scope','room/'+roomId);
    if (orbitDeg !== undefined) params.set('orbitDeg',orbitDeg);
  }
  await page.goto(origin+'/index.html?'+params);
  // The viewer hides its status after fitting the camera and drawing into a
  // preserved WebGL buffer. Software rendering can delay compositor frames
  // long after that point. Poll by timer and bound the pixel readback too.
  const frame=await page.waitForFunction(({width,height})=>{
    const status=document.getElementById('status');
    if(!status) throw Error('Missing preview status.');
    if(status.textContent.startsWith('Preview unavailable.')) throw Error('Preview unavailable.');
    if(!status.hidden) return false;
    const canvas=document.querySelector('main canvas');
    if(!canvas || canvas.width!==width || canvas.height!==height) throw Error('Invalid preview canvas dimensions.');
    const copy=document.createElement('canvas');
    copy.width=width;
    copy.height=height;
    const context=copy.getContext('2d',{willReadFrequently:true});
    context.drawImage(canvas,0,0);
    const pixels=context.getImageData(0,0,width,height).data;
    if(!pixels.some((value,index)=>index%4===3 && value>0)) throw Error('Empty preview canvas.');
    // Draft labels and placement diagnostics are HTML above the canvas.
    if(document.querySelector('.draft-label,.placement-issues')) return 'overlay';
    const jpeg=copy.toDataURL('image/jpeg',0.78);
    if(!jpeg.startsWith('data:image/jpeg;base64,/9j/')) throw Error('Invalid preview JPEG.');
    return jpeg.slice('data:image/jpeg;base64,'.length);
  },viewport,{polling:50,timeout:40000});
  const captured=await frame.jsonValue();
  const data=captured==='overlay'
    ? (await page.screenshot({type:'jpeg',quality:78,timeout:8000})).toString('base64')
    : captured;
  return {mimeType:'image/jpeg',...viewport,data};
}
