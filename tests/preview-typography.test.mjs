import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFile,mkdir,mkdtemp,readFile,rm,symlink,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {startLocalSourcePreview} from '../server/authoring-local.mjs';
import {isLocalDesignEditor} from '../server/local-editor-access.mjs';
import {previewTypography} from '../server/preview-typography-node.mjs';
import {createCloudflareSourceHost,serveCloudflareSourcePreview} from '../server/source-cloudflare.mjs';
import {previewStylesResponse} from '../shared/preview-typography.mjs';
import {checkTypography} from './fixtures/brand.mjs';

// Exact compiler output. 39f7340 used system-ui on camera controls. The
// portable variant uses 6a8df7e's brand.css and controls without navigation.
const original=await readFile(new URL('./fixtures/source-preview-018.css',import.meta.url),'utf8');
const portable=await readFile(new URL('./fixtures/source-preview-portable.css',import.meta.url),'utf8');
const draft=portable+'.draft-label{position:fixed;right:1rem;bottom:1rem;padding:.35rem .65rem;border-radius:.4rem;background:var(--espresso);color:var(--parchment);font:500 .85rem/1.5 var(--sans);pointer-events:none}';
const digest=value=>createHash('sha256').update(value).digest('hex');
const projectId='pavilion', origin='https://preview.example';
const request=new Request(origin+'/viewer.css?v=1');
const cssHeaders={'Content-Type':'text/css; charset=utf-8'};
const html='<!doctype html><link rel="stylesheet" href="./viewer.css"><main><h1>Orchard</h1><div class="room-camera"><button>Fit view</button></div><output class="tk-review-reading">8′ 1 1/2″</output></main>';
function archived(css) {
  const data={'index.html':html,'scene.json':'{"room":"orchard"}','viewer.css':css,'viewer.js':'void 0'};
  const files=Object.fromEntries(Object.entries(data).map(([name,value])=>[name,digest(value)]));
  return {data,files,id:digest(JSON.stringify(files))};
}
async function scratch(t) {
  const dir=await mkdtemp(join(tmpdir(),'turnkey-fonts-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  return dir;
}

test('only complete historic styles gain fonts; stale entity headers are dropped without relaxing policy',async()=>{
  const policy="default-src 'none'; font-src data:";
  for (const css of [original,portable,draft]) {
    const headers={...cssHeaders,ETag:'"older"','Last-Modified':'Tue, 07 May 2024 09:00:00 GMT',
      'Content-Length':String(css.length),'Content-Security-Policy':policy,'Cache-Control':'no-store',
      'X-Content-Type-Options':'nosniff','Content-Digest':'old','Accept-Ranges':'bytes'};
    const response=await previewStylesResponse(request,new Response(css,{headers}),previewTypography);
    assert.equal(await response.text(),css+'\n'+previewTypography);
    for (const key of ['ETag','Last-Modified','Content-Length','Content-Digest','Accept-Ranges'])
      assert.equal(response.headers.has(key),false,key);
    for (const key of ['Content-Security-Policy','Cache-Control','Content-Type','X-Content-Type-Options'])
      assert.equal(response.headers.get(key),headers[key]);
  }
  assert.equal(previewTypography.match(/data:font\/woff2;base64,/g).length,6);
  assert.doesNotMatch(previewTypography,/https?:|\?inline|@import/);
  for (const value of [original.replace('white','black'),original+'/* custom */',draft+'\n'+previewTypography]) {
    const response=new Response(value,{headers:cssHeaders});
    assert.equal(await previewStylesResponse(request,response,previewTypography),response);
    assert.equal(await response.text(),value);
  }
  for (const [req,status,headers] of [
    [request,304,cssHeaders],[request,206,cssHeaders],[request,200,{...cssHeaders,'Content-Range':'bytes 0-4/8'}],
    [new Request(request.url,{method:'HEAD'}),200,cssHeaders],[new Request(origin+'/site.css'),200,cssHeaders],
    [request,200,{'Content-Type':'text/html'}],
  ]) {
    const response=new Response(status===304?null:original,{status,headers});
    assert.equal(await previewStylesResponse(req,response,previewTypography),response);
  }
});

test('the isolated preview Worker builds from the installed release and verifies both inventory and bytes',async t=>{
  const dir=await scratch(t);
  await mkdir(join(dir,'node_modules'));
  await symlink(fileURLToPath(new URL('../',import.meta.url)),join(dir,'node_modules/turnkey'),'junction');
  for (const name of ['build-preview.mjs','preview-worker.mjs'])
    await copyFile(new URL('../templates/hosted-source/'+name,import.meta.url),join(dir,name));
  execFileSync(process.execPath,['build-preview.mjs'],{cwd:dir});
  const {default:worker}=await import(pathToFileURL(join(dir,'preview-worker.mjs')));
  const {id,files,data}=archived(draft);
  const prefix='turnkey-source/'+projectId+'/';
  const storage=new Map(Object.entries(data).map(([path,value])=>[prefix+'files/'+files[path],value]));
  storage.set(prefix+'manifests/'+id,JSON.stringify({files}));
  const bucket={get:async key=>storage.has(key)?new Response(storage.get(key)):null,put:assert.fail};
  const previewSecret='fixture-'.repeat(6);
  const host=createCloudflareSourceHost({projectId,previewOrigin:origin,previewSecret,bucket,
    compute:{fetch:assert.fail},retained:{get:assert.fail},artifacts:{get:assert.fail},
    name:'orchard',id:'fixture',initialCommit:'f'.repeat(40)});
  const start=new Request('https://app.example/api/projects/'+projectId+'/source-previews/'+id+'/index.html');
  const redirect=await host.previewRoute(start,{canView:key=>key===id},{});
  const url=new URL(redirect.headers.get('location'));
  const css=new URL('./viewer.css',url);
  const serve=(target,method='GET')=>worker.fetch(new Request(target,{method}),
    {SOURCE_OUTPUTS:bucket,SOURCE_PREVIEW_ORIGIN:origin,SOURCE_PREVIEW_SECRET:previewSecret});
  assert.equal(await (await serve(css)).text(),draft+'\n'+previewTypography);
  assert.equal(await (await serve(css,'HEAD')).text(),'');
  assert.equal(await (await serveCloudflareSourcePreview(new Request(css),{bucket,previewSecret,allowedOrigin:origin})).text(),draft);
  for (const key of ['index.html','viewer.js','scene.json']) assert.equal(await (await serve(new URL(key,url))).text(),data[key]);
  assert.equal((await serve(new URL(css.pathname,'https://other.example'))).status,404);
  assert.equal((await serve(new URL('custom.css',url))).status,404);
  assert.equal((await serve(css,'POST')).status,404);
  const key=prefix+'files/'+files['viewer.css'];
  assert.equal(storage.get(key),draft);
  storage.set(key,original);
  assert.equal((await serve(css)).status,404,'a valid historical file for a different output');
  storage.set(key,draft);
  storage.set(prefix+'manifests/'+id,JSON.stringify({files:{...files,'viewer.js':digest('changed')}}));
  assert.equal((await serve(css)).status,404,'the inventory must still match the authorized output');
});

test('local signed preview adapts only the browser response and preserves the saved output',async t=>{
  const directory=await scratch(t);
  const {data,files,id}=archived(original);
  const root=join(directory,'source-previews',id);
  await mkdir(root,{recursive:true});
  for (const [name,value] of Object.entries(data)) await writeFile(join(root,name),value);
  await writeFile(join(root,'manifest.json'),JSON.stringify({files}));
  const host=await startLocalSourcePreview({directory,projectId});
  t.after(()=>host.close());
  const link=await host.route(new Request('http://localhost/api/projects/'+projectId+'/source-previews/'+id+'/index.html'));
  const url=new URL(link.headers.get('location'));
  const css=new URL('viewer.css',url);
  assert.equal(await (await fetch(css)).text(),original+'\n'+previewTypography);
  assert.equal(await (await fetch(css,{method:'HEAD'})).text(),'');
  assert.equal(await (await fetch(url)).text(),html);
  assert.equal(await readFile(join(root,'viewer.css'),'utf8'),original);
  assert.equal(await host.retainedSceneFingerprint(id),files['scene.json']);
  if (process.env.PLAYWRIGHT_MODULE) {
    const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
    const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE});
    t.after(()=>browser.close());
    const page=await browser.newPage({viewport:{width:360,height:680}});
    await page.goto(url.href);
    await checkTypography(page,{h1:'Barlow Semi Condensed','.room-camera button':'Barlow','.tk-review-reading':'IBM Plex Mono'});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  }
  await writeFile(join(root,'viewer.css'),original.replace('white','black'));
  assert.equal((await fetch(css)).status,404);
});

test('local preview redirects preserve opaque sandbox reads and signed standalone geometry',async t=>{
  const directory=await scratch(t);
  const mesh=digest('{"panel":true}');
  const data={
    ['blobs/'+mesh]:'{"panel":true}',
    'index.html':html+'<script defer src="./viewer.js"></script>',
    'scene.json':JSON.stringify({mesh}),
    'viewer.css':original,
    'viewer.js':`(async()=>{
      const scene=await (await fetch('./scene.json')).json();
      const blob=await (await fetch('./blobs/'+scene.mesh)).json();
      if(blob.panel) document.querySelector('h1').textContent=window.origin==='null'?'opaque':'standalone';
    })()`
  };
  const files=Object.fromEntries(Object.entries(data).map(([name,value])=>[name,digest(value)]));
  const id=digest(JSON.stringify(files)),root=join(directory,'source-previews',id);
  await mkdir(join(root,'blobs'),{recursive:true});
  for(const [file,bytes] of Object.entries(data)) await writeFile(join(root,file),bytes);
  await writeFile(join(root,'manifest.json'),JSON.stringify({files}));
  const host=await startLocalSourcePreview({directory,projectId});
  t.after(()=>host.close());
  const path='/api/projects/'+projectId+'/source-previews/'+id+'/index.html?scope=house';
  const editor=createServer(async(req,res)=>{
    if(!isLocalDesignEditor(req)) {res.writeHead(403);return res.end();}
    if(req.url==='/') {
      res.writeHead(200,{'Content-Type':'text/html'});
      return res.end(`<iframe src="${path}" sandbox="allow-scripts" referrerpolicy="no-referrer"></iframe>`);
    }
    const response=await host.route(new Request('http://'+req.headers.host+req.url,{headers:req.headers}));
    res.writeHead(response.status,Object.fromEntries(response.headers));
    res.end();
  });
  await new Promise((resolve,reject)=>editor.once('error',reject).listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>editor.close(resolve)));
  const site='http://127.0.0.1:'+editor.address().port;
  const redirect=await fetch(site+path,{redirect:'manual'});
  assert.equal(redirect.status,302);
  assert.equal(redirect.headers.get('Referrer-Policy'),'no-referrer');
  const link=new URL(redirect.headers.get('Location'));
  assert.equal(link.search,'?scope=house');
  const page=await fetch(link);
  assert.equal(page.headers.get('Access-Control-Allow-Origin'),null);
  assert.ok(page.headers.get('Content-Security-Policy').endsWith('frame-ancestors '+site));
  const opaque={Origin:'null','Sec-Fetch-Site':'cross-site'};
  const foreign='http://127.0.0.1:1';
  for(const file of ['scene.json','blobs/'+mesh,'viewer.css','viewer.js']) {
    const url=new URL(file,link);
    const result=await fetch(url,{headers:opaque});
    assert.equal(result.status,200);
    assert.equal(result.headers.get('Access-Control-Allow-Origin'),'null');
    assert.equal(result.headers.has('Access-Control-Allow-Credentials'),false);
    assert.equal(result.headers.get('Vary'),'Origin');
    for(const headers of [{Origin:foreign},{Referer:foreign+'/'},{'Sec-Fetch-Site':'same-site'}])
      assert.equal((await fetch(url,{headers})).status,404);
  }
  const scene=await fetch(new URL('scene.json',link));
  const geometry=new URL('/geometry/'+scene.headers.get('X-Turnkey-Geometry')+'/'+mesh,link);
  const grant={'X-Turnkey-Preview':link.pathname};
  const item=await fetch(geometry,{headers:grant});
  assert.equal(item.status,200);
  assert.equal(item.headers.get('Access-Control-Allow-Origin'),null);
  const conditional={...grant,'If-None-Match':item.headers.get('ETag')};
  assert.equal((await fetch(geometry,{headers:conditional})).status,304);
  for(const headers of [{...conditional,...opaque},{...conditional,Origin:foreign},{}])
    assert.equal((await fetch(geometry,{headers})).status,404);
  const invalid=new URL('scene.json',link);
  invalid.pathname=invalid.pathname.replace(id,'0'.repeat(64));
  assert.equal((await fetch(invalid,{headers:opaque})).status,404);
  if(process.env.PLAYWRIGHT_MODULE) {
    const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
    const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE});
    t.after(()=>browser.close());
    const page=await browser.newPage();
    await page.goto(site);
    await page.frameLocator('iframe').getByText('opaque',{exact:true}).waitFor({timeout:5000});
    await page.goto(site+path);
    await page.getByText('standalone',{exact:true}).waitFor({timeout:5000});
  }
});
