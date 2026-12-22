import assert from 'node:assert/strict';
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {routeWorkspace} from '../hosted/worker-workspace.mjs';
import {startLocalProject} from '../server/local-project.mjs';
import {retainLocalViewer} from '../server/local-project-viewer.mjs';
import {createProjectStore} from '../server/project-store.mjs';
import {checkTypography,checkUnbrandedHeader} from './fixtures/brand.mjs';

const projectId='glassworks', root='/api/projects/'+projectId;
const html=`<!doctype html><html lang="en"><head><meta charset="utf-8">
  <script type="module" crossorigin src="./bundle/editor.js"></script>
  <link rel="stylesheet" crossorigin href="./bundle/editor.css">
</head><body><header><strong>Glassworks</strong><h1>Old studio</h1></header>
<main id="workspace"><button>View</button><code id="revision">Level 3</code></main></body></html>`;
const script='document.body.dataset.renderer="saved";';
const css='body,button,h1{font-family:serif}body{background:rgb(237, 231, 210)}';
const link='<link rel="stylesheet" href="/app/preview-typography.css" referrerpolicy="no-referrer">';
const presented=html.replace('</head>',link+'</head>');
const logo=`<picture class="tk-brand">
  <source media="(max-width: 820px)" srcset="data:image/svg+xml;base64,PHN2Zy8+">
  <img src="data:image/svg+xml;base64,PHN2Zy8+" alt="turnkey.place">
</picture>`;
const branded=html.replace('<strong>Glassworks</strong><h1>Old studio</h1>',
  logo+'\n<div class="project-title"><h1 id="title">Project design</h1></div>');

test('only the authorized Versions presentation changes, preserving the retained page and assets',async()=>{
  const path=root+'/viewers/'+'f'.repeat(64)+'/design.html';
  const selector='?projectId='+projectId+'&revision=early';
  const optIn=selector+'&turnkeyTypography=1';
  const get=(suffix,{body=html,status=200,headers,method='GET',member=true}={})=>{
    const request=new Request('https://site.example'+path+suffix,{method});
    return routeWorkspace(request,{
      env:{PROJECT_ID:projectId}, selection:{branch:'main',revision:'early'},
      member:async()=>member?{subject:'artist'}:null,
      coordinator:{productionBrowserRead:async()=>{
        assert.ok(member);
        return new Response(body,{status,headers:{'Content-Type':'text/html; charset=utf-8',
          'Cache-Control':'private, no-cache',ETag:'"saved"','Content-Length':String(body.length),'Last-Modified':'Wed, 01 Jan 2025 00:00:00 GMT',
          'X-Frame-Options':'SAMEORIGIN',...headers}});
      }},
    });
  };
  const legacy=response=>routeWorkspace(new Request('https://site.example'+path+optIn),{
    env:{PROJECT_ID:projectId},selection:{branch:'main',revision:'early'},compatibility:()=>response,
  });
  const login=Response.redirect('https://site.example/edit',302);
  assert.equal(await legacy(login),login);
  const saved=new Response(html,{headers:{'Content-Type':'text/html','Cache-Control':'private, no-cache'}});
  assert.equal(await (await legacy(saved)).text(),presented);
  const page=await get(optIn);
  assert.equal(await page.text(),presented);
  for(const mark of ['Turnkey',logo]){
    const body=html.replace('<strong>Glassworks</strong><h1>Old studio</h1>',
      '<strong>\n'+mark+'\n</strong>\n<h1 id="title">Project design</h1>');
    assert.equal(await (await get(optIn,{body})).text(),body.replace('</head>',link+'</head>').replace('<strong>\n'+mark+'\n</strong>\n',''));
  }
  const other=branded.replace('alt="turnkey.place"','alt="Glassworks"');
  assert.equal(await (await get(optIn,{body:other})).text(),other.replace('</head>',link+'</head>'));
  assert.equal(await (await get(selector,{body:branded})).text(),branded);
  assert.equal(await (await get(optIn,{body:branded,headers:{'Content-Disposition':'attachment'}})).text(),branded);
  assert.doesNotMatch(await (await get(optIn,{body:branded})).text(),/tk-brand/);
  for(const name of ['ETag','Content-Length','Last-Modified'])assert.equal(page.headers.get(name),null);
  assert.equal(page.headers.get('Cache-Control'),'private, no-store');
  assert.equal(page.headers.get('Vary'),'Cookie');
  assert.equal(page.headers.get('X-Frame-Options'),'SAMEORIGIN');
  assert.equal(page.headers.get('X-Content-Type-Options'),'nosniff');
  assert.equal((await get(optIn,{member:false})).status,403);
  assert.equal(await (await get(optIn,{method:'HEAD'})).text(),'');
  for(const suffix of ['',selector,'?projectId=glassworks&turnkeyTypography=1',optIn+'&turnkeyTypography=1',
    optIn+'&projectId=other',optIn+'&revision=other',optIn+'&checkpoint=other'])
    assert.equal(await (await get(suffix)).text(),html);
  for(const policy of ['public, max-age=60','private, no-transform'])
    assert.equal(await (await get(optIn,{headers:{'Cache-Control':policy}})).text(),html);
  for(const headers of [{'Content-Encoding':'gzip'},{'Content-Disposition':'attachment; filename="saved.html"'},
    {'Content-Type':'application/json'},{'Content-Security-Policy':"default-src 'none'"}]){
    const raw=await get(optIn,{headers});
    assert.equal(await raw.text(),html);
    assert.equal(raw.headers.get('ETag'),'"saved"');
    for(const [key,value] of Object.entries(headers))assert.equal(raw.headers.get(key),value);
  }
  for(const body of ['<h1>Different viewer</h1>',html.replace('<head>','<head><base href="/other/">'),
    html.replace('<head>','<head><meta http-equiv="Content-Security-Policy" content="default-src none">'),presented])
    assert.equal(await (await get(optIn,{body})).text(),body);
  assert.equal(await (await get(optIn,{status:404})).text(),html);
});

test('local historical navigation loads the saved renderer with new type and keeps raw files intact',
  {skip:!process.env.PLAYWRIGHT_MODULE,timeout:60000},async t=>{
    const directory=await mkdtemp(join(tmpdir(),'retained-types-'));
    t.after(()=>rm(directory,{recursive:true,force:true}));
    const app=await startLocalProject({directory,projectId,port:0});
    t.after(()=>app.close());
    // Register a pre-typography editor with its own build identity via the
    // same inventory and blob paths used when a project is restored.
    const webRoot=join(directory,'prior');
    await mkdir(join(webRoot,'bundle'),{recursive:true});
    const legacyCss=css+'.project-title{padding-inline-start:1.2rem;border-inline-start:1px solid}';
    await writeFile(join(webRoot,'design.html'),branded);
    await writeFile(join(webRoot,'bundle/editor.js'),script);
    await writeFile(join(webRoot,'bundle/editor.css'),legacyCss);
    const db=new DatabaseSync(join(directory,'project.sqlite'));
    t.after(()=>db.close());
    const dbOptions={projectId,sql:{exec:(query,...args)=>db.prepare(query).all(...args)},transaction:fn=>fn()};
    const {id:buildId}=await retainLocalViewer({...dbOptions,webRoot,blobRoot:join(directory,'blobs')});
    const store=createProjectStore(dbOptions), actor={id:'curator'};
    const {revisionId}=store.initializeProject({actor,operationId:'setup',state:{
      repository:{commit:'a'.repeat(40)},viewer:{schemaVersion:1,renderer:'turnkey',buildId},boards:{},records:{},
      design:{schemaVersion:1,geometryRevision:'a'.repeat(40),instances:[]},
    }});
    const original=store.getRevision(revisionId);
    const checkpoint=store.createCheckpoint({actor,operationId:'checkpoint',name:'Before',revisionId});
    const path=root+'/viewers/'+buildId+'/';
    const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
    const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE});
    t.after(()=>browser.close());
    const page=await browser.newPage();
    const errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    for(const [parameter,id,width] of [['revision',revisionId,1280],['checkpoint',checkpoint.id,390]]){
      await page.setViewportSize({width,height:820});
      await page.goto(app.url+'/design.html?projectId='+projectId+'&'+parameter+'='+id);
      await page.locator('body[data-renderer="saved"]').waitFor({state:'attached',timeout:8000});
      const url=new URL(page.url());
      assert.equal(url.pathname,path+'design.html');
      assert.equal(url.searchParams.get(parameter),id);
      assert.equal(url.searchParams.get('turnkeyTypography'),'1');
      await checkTypography(page,{'h1':'Barlow Semi Condensed',button:'Barlow',code:'IBM Plex Mono'});
      await checkUnbrandedHeader(page);
      assert.equal(await page.locator('header h1').textContent(),'Project design');
      assert.equal((await page.locator('header h1').boundingBox()).x,(await page.locator('header').boundingBox()).x);
      assert.equal(await page.evaluate(()=>getComputedStyle(document.body).backgroundColor),'rgb(237, 231, 210)');
    }
    for(const [file,content] of [['design.html',branded],['bundle/editor.js',script],['bundle/editor.css',legacyCss]]){
      const raw=await fetch(app.url+path+file);
      assert.match(raw.headers.get('Cache-Control'),/immutable/);
      assert.equal(await raw.text(),content);
    }
    assert.deepEqual(store.getRevision(revisionId),original);
    assert.deepEqual(errors,[]);
  });
