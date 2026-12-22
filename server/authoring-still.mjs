import {chromium} from 'playwright-core';

export async function captureSourceStill(files,roomId,orbitDeg) {
  const browser=await chromium.launch({headless:true,chromiumSandbox:true,executablePath:process.env.TURNKEY_SOURCE_BROWSER,
    env:{PATH:process.env.PATH,LANG:'en_US.UTF-8'},args:['--enable-unsafe-swiftshader','--use-angle=swiftshader','--disable-background-networking']});
  try {
    const viewport={width:640,height:480};
    const context=await browser.newContext({viewport,serviceWorkers:'block',acceptDownloads:false});
    const origin='https://turnkey-render.invalid';
    await context.route('**/*',async route=>{
      const url=new URL(route.request().url()),path=url.pathname.slice(1);
      if(url.origin!==origin || !files.has(path)) return route.abort();
      const contentType={'index.html':'text/html','viewer.css':'text/css','viewer.js':'text/javascript'}[path]??'application/json';
      return route.fulfill({contentType,body:Buffer.from(files.get(path))});
    });
    const page=await context.newPage();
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
  }finally{await browser.close();}
}
