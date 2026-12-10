import assert from 'node:assert/strict';
import test from 'node:test';
import {createServer} from 'node:http';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {routeWorkspace} from '../hosted/worker-workspace.mjs';
import {buildWorkspace} from '../hosted/build-workspace.mjs';
import {startLocalProject} from '../server/local-project.mjs';

const projectId='observatory';
const base = '/api/projects/'+projectId;
const route = (path,options={},init) => routeWorkspace(new Request('https://fixture.example'+path,init),{
  env:{PROJECT_ID:projectId,APP_ASSETS:{fetch:()=>new Response('installed workspace')}},
  member:async()=>({subject:'observer'}),
  coordinator:{browserSelection:async()=>({revisionId:'receipt-3',outputId:'assets'}),
    productionBrowserRead:async q=>Response.json({query:q})},
  selection:{branch:'main'}, compatibility:()=>new Response('stored viewer'),...options,
});
test('Versions navigation canonicalizes saved selectors and preserves frozen renderers and signed previews', async()=>{
  const guest=await route('/design.html?scope=room/gallery',{member:async()=>null});
  assert.equal(guest.status,302);
  const next=new URL(guest.headers.get('location'),'https://fixture.example');
  assert.equal(next.pathname,'/edit');
  assert.match(next.searchParams.get('returnTo'),/room=gallery/);
  const saved=await route('/design.html?projectId=observatory&designVersion=old',{selection:{branch:'main',revision:'old'}});
  assert.match(saved.headers.get('Location'),/revision=receipt-3/);
  const frozen=await route('/design.html?projectId=observatory&revision=old',{
    selection:{branch:'main',revision:'old'},coordinator:{browserSelection:()=>({revisionId:'old'})}});
  assert.equal(await frozen.text(),'stored viewer');
  const preview=await route(base+'/source-previews/'+'a'.repeat(64)+'/index.html');
  assert.equal(await preview.text(),'stored viewer');
});
test('fresh projects open private authored previews only on a signed, isolated origin',async()=>{
  const id='f'.repeat(64),path=base+'/source-previews/'+id+'/index.html';
  const options={env:{PROJECT_ID:projectId},compatibility:undefined,coordinator:{productionBrowserPreview:async(path,subject)=>{
    assert.equal(subject,'observer');
    return Response.redirect('https://preview.example/signed/'+id+'/index.html?receipt=signed',302);
  }}};
  const preview=await route(path,options,{headers:{'Sec-Fetch-Dest':'document'}});
  assert.match(await preview.text(),/sandbox="allow-scripts"/);
  assert.equal((await route(path,options)).status,302);
  const invalid={...options,coordinator:{productionBrowserPreview:async()=>new Response(null,{status:302,headers:{Location:'https://fixture.example/signed/'+id+'/index.html'}})}};
  assert.equal((await route(path,invalid)).status,404);
});
test('a workspace reader can only GET authorized project reads and bundled UI resources', async()=>{
  assert.equal((await route('/app/workspace/bundle/design-test.js',{member:async()=>null})).status,403);
  assert.equal((await route('/app/workspace/design.html')).status,404);
  assert.equal((await route(base+'/history',{}, {method:'POST'})).status,405);
  assert.equal((await route(base+'/history',{member:async()=>null})).status,403);
  assert.equal((await route('/api/projects/elsewhere/history')).status,404);
  assert.equal((await route(base+'/admin')).status,404);
  const response=await route(base+'/branches/main/changes?cursor=next');
  assert.equal((await response.json()).query,base+'/branches/main/changes?cursor=next');
  assert.match(response.headers.get('Cache-Control'),/private/);
});

test('the built workspace opens on a project branch, shows Versions and suppresses editing', {
  skip:!process.env.PLAYWRIGHT_MODULE,timeout:90000,
},async t=>{
  const directory=await mkdtemp(join(tmpdir(),'hosted-workspace-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const app=await startLocalProject({directory,projectId,port:0});
  t.after(()=>app.close());
  const floor=await fetch(app.url+base+'/assets',{method:'POST',headers:{'Content-Type':'image/png'},
    body:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==','base64')});
  const room={id:'loft',name:'Loft',levelId:'east',polygonMm:[[0,0],[4000,0],[4000,3000],[0,3000]]};
  const setup=await fetch(app.url+base+'/setup',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({operationId:'setup',branch:'main',state:{viewer:{version:'fixture'},
      design:{schemaVersion:1,geometryRevision:'shell',instances:[]},
      model:{schemaVersion:1,levels:[{id:'east',name:'East wing',elevationMm:0}],rooms:[room],walls:[],openings:[]}},
      floorPlan:{id:'drawing',assetId:(await floor.json()).id,rooms:[{id:room.id,name:room.name,polygon:[[0,0],[1,0],[1,1],[0,1]]}]}})});
  assert.equal(setup.ok,true,await setup.clone().text());
  const {revisionId}=await setup.json();
  const assets=join(directory,'compiled');
  await buildWorkspace(assets);
  const env={PROJECT_ID:projectId,APP_ASSETS:{async fetch(req){
    const file=new URL(req.url).pathname;
    return new Response(await readFile(join(assets,file)),{headers:{'Content-Type':file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':'text/html'}});
  }}};
  const server=createServer(async(req,res)=>{
    try {
      const url=new URL(req.url,'http://'+req.headers.host);
      if(url.pathname.startsWith(base+'/materials/'+revisionId+'/')) {
        const listing=url.searchParams.has('history')?{revisions:[{id:'other',date:'2020-01-01',title:'Earlier'}]}:
          url.pathname.endsWith('/notes')?{entries:[{name:'plan.txt',type:'file'}]}:{entries:[{name:'notes',type:'directory'}]};
        res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(listing));return;
      }
      const result=await routeWorkspace(new Request(url),{env,member:async()=>({subject:'tester'}),
        selection:{branch:url.searchParams.get('branch') || 'main',revision:url.searchParams.get('revision')},
        coordinator:{browserSelection:async()=>({revisionId,outputId:'output'}),
          async productionBrowserRead(path) {
            const response=await fetch(app.url+path);
            if (!path.endsWith('/snapshot')) return response;
            const snapshot=await response.json();
            snapshot.revision.state.records={evidence:[{id:'turnkey:project-materials',sha256:'a'.repeat(64)}]};
            return Response.json(snapshot);
          }},
        compatibility:()=>new Response(null,{status:404})});
      res.writeHead(result.status,Object.fromEntries(result.headers));res.end(Buffer.from(await result.arrayBuffer()));
    }catch(error){res.writeHead(500).end(error.message);}
  });
  await new Promise((resolve,reject)=>server.listen(0,'127.0.0.1',resolve).once('error',reject));t.after(()=>server.close());
  const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
  const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(()=>browser.close());
  const page=await browser.newPage(), writes=[], sockets=[];
  page.on('request',request=>{if(request.method()==='POST') writes.push(request.url());});
  page.on('websocket',socket=>sockets.push(socket.url()));
  await page.goto('http://127.0.0.1:'+server.address().port+'/design?branch=main');
  await page.getByText('Viewing main.',{exact:true}).waitFor();
  assert.ok(await page.locator('#editing').isHidden());
  assert.ok(await page.locator('#walkthrough').isHidden());
  await page.getByRole('button',{name:'References',exact:true}).click();
  await page.getByText('Project files',{exact:true}).click();
  await page.getByRole('button',{name:'notes',exact:true}).click();
  const file=page.getByRole('link',{name:'plan.txt'});
  await file.waitFor();
  assert.match(await file.getAttribute('href'),/\/materials\/.+\/notes\/plan.txt$/);
  await page.getByRole('combobox',{name:'Source version'}).selectOption('other');
  await page.getByRole('button',{name:'notes',exact:true}).click();
  assert.match(await file.getAttribute('href'),/sourceRevision=other$/);
  await page.getByRole('button',{name:'Versions',exact:true}).click();
  await page.getByRole('navigation',{name:'Branch tree'}).waitFor();
  assert.deepEqual(writes,[]);
  assert.deepEqual(sockets,[]);
});
