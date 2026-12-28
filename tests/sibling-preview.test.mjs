import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {createCloudflareSourceHost,serveCloudflareSourcePreview} from '../server/source-cloudflare.mjs';

const editor='https://studio.example', sibling='https://other.studio.example', preview='https://preview.studio.example';
const digest=data=>createHash('sha256').update(data).digest('hex');
const mesh=digest('{"panel":true}');
const frame={'Sec-Fetch-Site':'same-site','Sec-Fetch-Mode':'navigate','Sec-Fetch-Dest':'iframe'};
const opaque={'Sec-Fetch-Site':'cross-site','Sec-Fetch-Mode':'cors','Sec-Fetch-Dest':'empty',Origin:'null'};
async function fixture() {
  const data={
    ['blobs/'+mesh]:'{"panel":true}',
    'index.html':'<!doctype html><link rel="stylesheet" href="./viewer.css"><script defer src="./viewer.js"></script>',
    'scene.json':JSON.stringify({mesh}),
    'viewer.css':'body{color:rgb(1, 2, 3)}',
    'viewer.js':`(async()=>{
      const scene=await (await fetch('./scene.json')).json();
      const blob=await (await fetch('./blobs/'+scene.mesh)).json();
      if (blob.panel && window.origin==='null') document.body.textContent='ready';
    })()`
  };
  const files=Object.fromEntries(Object.entries(data).map(([name,value])=>[name,digest(value)]));
  const output=digest(JSON.stringify(files)),prefix='turnkey-source/workshop/';
  const storage=new Map(Object.entries(data).map(([name,value])=>[prefix+'files/'+files[name],value]));
  storage.set(prefix+'manifests/'+output,JSON.stringify({files}));
  const reads=[];
  const bucket={put:assert.fail,get:async key=>{
    reads.push(key);
    return storage.has(key)?new Response(storage.get(key)):null;
  }};
  const previewSecret='synthetic-preview-'.repeat(3);
  const host=createCloudflareSourceHost({projectId:'workshop',previewOrigin:preview,previewSecret,bucket,
    compute:{fetch:assert.fail},retained:{get:assert.fail},artifacts:{get:assert.fail},
    name:'workshop',id:'fixture',initialCommit:'a'.repeat(40)});
  const start=new Request(editor+'/api/projects/workshop/source-previews/'+output+'/index.html?compareCamera=1');
  const redirect=await host.previewRoute(start,{canView:id=>id===output},{actor:'artist'});
  assert.equal(redirect.status,302);
  assert.equal(redirect.headers.get('Referrer-Policy'),'no-referrer');
  const link=new URL(redirect.headers.get('Location'));
  assert.equal(link.search,'?compareCamera=1');
  const serve=(file,headers,settings={})=>serveCloudflareSourcePreview(new Request(new URL(file,link),{headers}),
    {bucket,previewSecret,allowedOrigin:preview,...settings});
  return {link,serve,reads};
}

test('signed navigation survives the editor redirect and opaque frame assets require a valid grant',async()=>{
  const {link,serve}=await fixture();
  for(const dest of ['iframe','document']) {
    const response=await serve(link,{...frame,'Sec-Fetch-Dest':dest});
    assert.equal(response.status,200);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'),null);
  }
  const configured=await serve(link,{...frame,Referer:editor+'/'},{editorOrigin:editor});
  assert.equal(configured.status,200);
  assert.ok(configured.headers.get('Content-Security-Policy').endsWith('frame-ancestors '+editor));
  for(const [file,dest] of [['viewer.css','style'],['viewer.js','script']]) {
    const resource=await serve(file,{'Sec-Fetch-Site':'cross-site','Sec-Fetch-Mode':'no-cors','Sec-Fetch-Dest':dest});
    assert.equal(resource.status,200);
    assert.equal(resource.headers.get('Access-Control-Allow-Origin'),null);
  }
  for(const file of ['scene.json','blobs/'+mesh]) {
    const response=await serve(file,opaque);
    assert.equal(response.status,200);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'),'null');
    assert.equal(response.headers.has('Access-Control-Allow-Credentials'),false);
    assert.equal(response.headers.get('Vary'),'Origin');
    const invalid=new URL(file,link);
    invalid.pathname=invalid.pathname.replace(/\/[a-f0-9]{64}\//,'/'+'0'.repeat(64)+'/');
    assert.equal((await serve(invalid,opaque)).status,404);
  }
});

test('conflicting sibling metadata fails before reading preview storage',async()=>{
  const {link,serve,reads}=await fixture();
  for(const [file,headers] of [
    [link,{...frame,Origin:sibling}],[link,{...frame,Referer:sibling+'/'}],
    [link,{...frame,Referer:'malformed'}],[link,{...frame,Upgrade:'websocket'}],
    ['scene.json',{Origin:sibling}],['scene.json',{...opaque,Referer:sibling+'/'}],
    ['scene.json',{'Sec-Fetch-Site':'same-site'}],['scene.json',{'Sec-Fetch-Site':'cross-site'}],
    ['viewer.css',{'Sec-Fetch-Site':'same-site','Sec-Fetch-Mode':'no-cors','Sec-Fetch-Dest':'style'}],
    ['viewer.js',{'Sec-Fetch-Site':'cross-site','Sec-Fetch-Mode':'no-cors','Sec-Fetch-Dest':'image'}],
    [link,opaque]
  ]) {
    const response=await serve(file,headers,{editorOrigin:editor});
    assert.equal(response.status,404);
    assert.equal(response.headers.has('Access-Control-Allow-Origin'),false);
  }
  assert.deepEqual(reads,[]);
});

test('only standalone geometry revalidates against the current signed inventory',async()=>{
  const {link,serve}=await fixture();
  const same={'Sec-Fetch-Site':'same-origin',Origin:preview};
  const scene=await serve('scene.json',same);
  assert.equal(scene.headers.get('Access-Control-Allow-Origin'),null);
  const path='/geometry/'+scene.headers.get('X-Turnkey-Geometry')+'/'+mesh;
  const grant={'X-Turnkey-Preview':link.pathname};
  const item=await serve(path,{...same,...grant});
  assert.equal(item.status,200);
  const conditional={...grant,'If-None-Match':item.headers.get('ETag')};
  assert.equal((await serve(path,{...same,...conditional})).status,304);
  for(const headers of [{Origin:sibling},opaque,{'Sec-Fetch-Site':'same-site'}])
    assert.equal((await serve(path,{...headers,...conditional})).status,404);
});

test('a sandboxed editor iframe loads a signed preview with its own classic script, CSS and scene',
  {skip:!process.env.TURNKEY_SOURCE_BROWSER},async t=>{
    const {chromium}=await import('playwright-core');
    const browser=await chromium.launch({headless:true,chromiumSandbox:true,executablePath:process.env.TURNKEY_SOURCE_BROWSER,
      args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
    t.after(()=>browser.close());
    const page=await browser.newPage({serviceWorkers:'block'});
    const {link,serve}=await fixture();
    const requests=[];
    await page.route('**/*',async route=>{
      const request=route.request(),url=new URL(request.url());
      if(url.origin===editor && url.pathname==='/') return route.fulfill({contentType:'text/html',
        body:`<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" src="${link}"></iframe>`});
      if(url.origin!==preview) return route.abort();
      const headers=await request.allHeaders();
      const response=await serve(url,headers,{editorOrigin:editor});
      requests.push([url.pathname.split('/').at(-1),response.status,headers['sec-fetch-site'],headers.origin]);
      return route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:await response.text()});
    });
    await page.goto(editor);
    const body=page.frameLocator('iframe').locator('body');
    await body.filter({hasText:'ready'}).waitFor({timeout:5000}).catch(()=>assert.fail(JSON.stringify(requests)));
    assert.equal(await body.evaluate(element=>getComputedStyle(element).color),'rgb(1, 2, 3)');
  });
