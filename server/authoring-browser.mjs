// All browser requests are fulfilled from the pinned input or denied. The
// browser gets a fresh context, sandboxed renderer and no authorization tokens.
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { evaluateBuilders } from './authoring-evaluate.mjs';
import { sourcePath } from './source-paths.mjs';

const origin = 'https://turnkey-source.invalid';
const three = new URL('./',import.meta.resolve('three'));
const lib = new URL('../lib/',import.meta.url);
const types = {js:'text/javascript',mjs:'text/javascript',json:'application/json',svg:'image/svg+xml',png:'image/png',jpg:'image/jpeg',webp:'image/webp'};
export async function runBrowserBuilders({jobs,read,state,imports={}}) {
  const browser = await chromium.launch({
    executablePath:process.env.TURNKEY_SOURCE_BROWSER, headless:true, chromiumSandbox:true,
    env:{PATH:process.env.PATH,LANG:'en_US.UTF-8'},
    args:['--disable-background-networking','--disable-extensions','--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--proxy-server=http://127.0.0.1:9','--proxy-bypass-list=<-loopback>']
  });
  try {
    const context = await browser.newContext({serviceWorkers:'block',acceptDownloads:false});
    const bindings = Object.fromEntries(Object.entries(imports).map(([key,path])=>[key,'/project/'+sourcePath(path)]));
    Object.assign(bindings,{three:'/three/three.module.js','three/addons/':'/addons/',
      'turnkey/doors':'/lib/doors.mjs',
      'turnkey/furniture':'/lib/furniture.mjs','turnkey/frame':'/lib/frame.mjs','turnkey/renderer-resources':'/lib/renderer-resources.mjs'});
    const map = JSON.stringify({imports:bindings}).replaceAll('<','\\u003c');
    const document = '<!doctype html><meta charset=utf-8><script type=importmap nonce="source">'+map+'</script>';
    await context.routeWebSocket('**/*',socket=>socket.close());
    let totalBytes=0;
    await context.route('**/*',async route=>{
      try {
        const url=new URL(route.request().url());
        if (url.origin!==origin || route.request().method()!=='GET') return await route.abort();
        const path=decodeURIComponent(url.pathname);
        const csp="default-src 'none'; script-src 'self' 'nonce-source'; img-src 'self' data: blob:; connect-src 'self'; worker-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'";
        if (path==='/') return await route.fulfill({contentType:'text/html',headers:{'Content-Security-Policy':csp},body:document});
        if (path==='/evaluate.mjs') return await route.fulfill({contentType:'text/javascript',body:'export default '+evaluateBuilders.toString()});
        const [,tree,...parts]=path.split('/');
        const name=sourcePath(parts.join('/'));
        let body;
        if (tree==='project') body=read(name);
        if (tree==='three' && ['three.module.js','three.core.js'].includes(name)) body=await readFile(new URL(name,three));
        if (tree==='lib' && ['doors.mjs','frame.mjs','furniture.mjs','renderer-resources.mjs'].includes(name)) body=await readFile(new URL(name,lib));
        if (tree==='addons' && /^[\w./-]+\.js$/.test(name)) body=await readFile(new URL('../examples/jsm/'+name,three));
        if (!body) return await route.fulfill({status:404,body:''});
        totalBytes+=body.length;
        if (totalBytes>128*1024*1024) throw Error('Build exceeded the browser source input limit.');
        return await route.fulfill({body,contentType:types[name.split('.').pop()] ?? 'application/octet-stream'});
      } catch {await route.abort().catch(()=>{});}
    });
    const page = await context.newPage();
    const deadline = setTimeout(()=>void browser.close(),55_000);
    try {
      await page.goto(origin);
      return await page.evaluate(async({jobs,state})=>{
        const THREE = await import('three');
        const {default:evaluate}=await import('/evaluate.mjs');
        return evaluate(THREE,jobs,state,job=>import('/project/'+job.path));
      },{jobs,state});
    } finally {clearTimeout(deadline);}
  } finally {await browser.close();}
}
