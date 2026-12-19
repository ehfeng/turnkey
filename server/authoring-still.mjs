import {chromium} from 'playwright-core';

export async function captureSourceStill(files,roomId,orbitDeg) {
  const browser=await chromium.launch({headless:true,chromiumSandbox:true,executablePath:process.env.TURNKEY_SOURCE_BROWSER,
    env:{PATH:process.env.PATH,LANG:'en_US.UTF-8'},args:['--enable-unsafe-swiftshader','--use-angle=swiftshader','--disable-background-networking']});
  try {
    const context=await browser.newContext({viewport:{width:640,height:480},serviceWorkers:'block',acceptDownloads:false});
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
    await page.waitForFunction(()=>document.querySelector('#status')?.hidden,{},{timeout:20000});
    const bytes=await page.locator('canvas').screenshot({type:'jpeg',quality:78,timeout:8000});
    return {mimeType:'image/jpeg',width:640,height:480,data:bytes.toString('base64')};
  }finally{await browser.close();}
}
