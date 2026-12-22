// All browser requests are fulfilled from the pinned input or denied. The
// browser gets a fresh context, sandboxed renderer and no authorization tokens.
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright-core';
import { builderEvaluatorSource,builderTimeLimit,builderTimeout,profileBuilders } from './authoring-evaluate.mjs';
import { sourcePath } from './source-paths.mjs';

const origin = 'https://turnkey-source.invalid';
const three = new URL('./',import.meta.resolve('three'));
const lib = new URL('../lib/',import.meta.url);
const types = {js:'text/javascript',mjs:'text/javascript',json:'application/json',svg:'image/svg+xml',png:'image/png',jpg:'image/jpeg',webp:'image/webp'};
export async function runBrowserBuilders({jobs,read,state,imports={},deadlineAt,assemblyReserveMs=15_000,onProfile}) {
  const runtime='browser',timeoutMs=builderTimeLimit(deadlineAt,55_000,assemblyReserveMs);
  const deadline=Date.now()+timeoutMs;
  const profile=profileBuilders({jobs,runtime,onProfile});
  let browser,timer,interrupted=false,endStage=profile.stage('Initialize browser',{selectedJobCount:jobs.length,timeoutMs});
  let totalBytes=0,loadedInputs=0;
  try {
    if(!timeoutMs) {interrupted=true;throw builderTimeout(runtime,timeoutMs);}
    browser=await chromium.launch({
      executablePath:process.env.TURNKEY_SOURCE_BROWSER, headless:true, chromiumSandbox:true,
      timeout:Math.max(1,Math.min(30_000,deadline-Date.now())),
      env:{PATH:process.env.PATH,LANG:'en_US.UTF-8'},
      args:['--disable-background-networking','--disable-extensions','--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--proxy-server=http://127.0.0.1:9','--proxy-bypass-list=<-loopback>']
    });
    if(Date.now()>=deadline) {interrupted=true;throw builderTimeout(runtime,timeoutMs);}
    timer=setTimeout(()=>{
      interrupted=true;
      void browser.close().catch(()=>{});
    },deadline-Date.now());
    const context = await browser.newContext({serviceWorkers:'block',acceptDownloads:false});
    const bindings = Object.fromEntries(Object.entries(imports).map(([key,path])=>[key,'/project/'+sourcePath(path)]));
    Object.assign(bindings,{three:'/three/three.module.js','three/addons/':'/addons/',
      'turnkey/doors':'/lib/doors.mjs',
      'turnkey/surface-finish':'/lib/surface-finish.mjs',
      'turnkey/furniture':'/lib/furniture.mjs','turnkey/frame':'/lib/frame.mjs','turnkey/renderer-resources':'/lib/renderer-resources.mjs'});
    const map = JSON.stringify({imports:bindings}).replaceAll('<','\\u003c');
    const document = '<!doctype html><meta charset=utf-8><script type=importmap nonce="source">'+map+'</script>';
    await context.routeWebSocket('**/*',socket=>socket.close());
    await context.route('**/*',async route=>{
      try {
        const url=new URL(route.request().url());
        if (url.origin!==origin || route.request().method()!=='GET') return await route.abort();
        const path=decodeURIComponent(url.pathname);
        const csp="default-src 'none'; script-src 'self' 'nonce-source'; img-src 'self' data: blob:; connect-src 'self'; worker-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'";
        if (path==='/') return await route.fulfill({contentType:'text/html',headers:{'Content-Security-Policy':csp},body:document});
        if (path==='/evaluate.mjs') return await route.fulfill({contentType:'text/javascript',body:'export default '+builderEvaluatorSource()});
        const [,tree,...parts]=path.split('/');
        const name=sourcePath(parts.join('/'));
        let body;
        if (tree==='project') body=read(name);
        if (tree==='three' && ['three.module.js','three.core.js'].includes(name)) body=await readFile(new URL(name,three));
        if (tree==='lib' && ['doors.mjs','surface-finish.mjs','frame.mjs','furniture.mjs','renderer-resources.mjs'].includes(name)) body=await readFile(new URL(name,lib));
        if (tree==='addons' && /^[\w./-]+\.js$/.test(name)) body=await readFile(new URL('../examples/jsm/'+name,three));
        if (!body) return await route.fulfill({status:404,body:''});
        loadedInputs++;
        totalBytes+=body.length;
        if (totalBytes>128*1024*1024) throw Error('Build exceeded the browser source input limit.');
        return await route.fulfill({body,contentType:types[name.split('.').pop()] ?? 'application/octet-stream'});
      } catch {await route.abort().catch(()=>{});}
    });
    const page = await context.newPage();
    const marker=randomUUID()+':';
    page.on('console',message=>{
      if(message.type()!=='debug' || !message.text().startsWith(marker)) return;
      const event=/^(\d{1,6}):([012])$/.exec(message.text().slice(marker.length));
      if(event) profile.progress(Number(event[1]),Number(event[2]),interrupted);
    });
    endStage();
    endStage=profile.stage('Prepare browser inputs');
    if(onProfile) for(const [index,job] of jobs.entries()) profile.inputBytes[index]=Buffer.byteLength(JSON.stringify(job));
    endStage(onProfile?{stateBytes:Buffer.byteLength(JSON.stringify(state)),jobBytes:2+Math.max(0,jobs.length-1)+profile.inputBytes.reduce((sum,bytes)=>sum+bytes,0)}:undefined);
    endStage=profile.stage('Evaluate browser builders');
    await page.goto(origin);
    const output=await page.evaluate(async({jobs,state,marker})=>{
      // Capture the console before importing project code. The signal stays in
      // this closure. Project modules get no browser-to-host callable binding.
      const debug=console.debug.bind(console);
      const THREE = await import('three');
      const {default:evaluate}=await import('/evaluate.mjs');
      return evaluate(THREE,jobs,state,job=>import('/project/'+job.path),(index,phase)=>debug(marker+index+':'+phase));
    },{jobs,state,marker});
    endStage({loadedInputs,loadedInputBytes:totalBytes});
    return output;
  } catch(error) {
    if(!browser && error?.name==='TimeoutError' && Date.now()>=deadline) interrupted=true;
    const status=interrupted?'interrupted':'failed';
    profile.finish(status);
    endStage({loadedInputs,loadedInputBytes:totalBytes},status);
    if(interrupted) throw builderTimeout(runtime,timeoutMs);
    throw error;
  } finally {
    clearTimeout(timer);
    await browser?.close();
  }
}
