import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';
import {buildWorker} from '../hosted/build-worker.mjs';

test('the Worker build embeds app assets while retaining existing archive storage and object classes',async t=>{
  const root=await mkdtemp(join(tmpdir(),'turnkey-consolidation-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const config=join(root,'old-wrangler.json'), module=join(root,'old-worker.mjs');
  const historyPath='design-archive/captured-revision/build-info.json';
  const history='{"commit":"captured-revision"}';
  await writeFile(module,`
    export class HouseLayouts {}
    export class ReviewRoom {}
    export default {fetch: (request,env)=>env.ASSETS.fetch(request)};
  `);
  const migrations=[{tag:'storage-v1',new_sqlite_classes:['HouseLayouts']},{tag:'storage-v2',new_sqlite_classes:['ReviewRoom']}];
  const legacy={
    name:'orchard',
    compatibility_date:'2026-11-13',
    assets:{directory:'./old-assets',binding:'ASSETS',html_handling:'none',not_found_handling:'none'},
    migrations,
    durable_objects:{bindings:[
      {name:'LAYOUTS',class_name:'HouseLayouts'},
      {name:'LEGACY_ROOMS',class_name:'ReviewRoom'},
      {name:'RECONCILED_PROJECT',script_name:'orchard-db',class_name:'Coordinator'},
    ]},
    r2_buckets:[{binding:'PROJECT_ASSETS',bucket_name:'orchard-files'},{binding:'SOURCE_OUTPUTS',bucket_name:'orchard-models'}],
    services:[{binding:'IDENTITY',service:'orchard-identity'}],
    vars:{ARCHIVE_SCOPE:'orchard'},
  };
  await writeFile(config,JSON.stringify(legacy));
  const profile={
    name:'orchard',projectId:'orchard',projectCoordinator:{script:'orchard-db',className:'Coordinator'},
    projectAssets:'orchard-files',sourceOutputs:'orchard-models',
    sessionDirectory:{script:'orchard',className:'HouseLayouts',objectName:'house'},
    reviewRooms:{script:'orchard',className:'ReviewRoom'},identityOrigin:'https://orchard.example',
    localCompatibility:{module,config},
  };
  const configPath=await buildWorker(profile,join(root,'output'));
  const output=dirname(configPath);
  const generated=JSON.parse(await readFile(configPath,'utf8'));
  assert.equal(generated.assets,undefined);
  assert.equal(generated.migrations,undefined);
  assert.deepEqual(generated.services,legacy.services);
  assert.deepEqual(generated.r2_buckets,legacy.r2_buckets);
  assert.deepEqual(generated.vars,legacy.vars);
  assert.deepEqual(generated.durable_objects.bindings,legacy.durable_objects.bindings);
  const bundled=await import(pathToFileURL(resolve(output,generated.main)).href);
  assert.equal(bundled.HouseLayouts.name,'HouseLayouts');
  assert.equal(bundled.ReviewRoom.name,'ReviewRoom');
  const env={
    LAYOUTS:{
      idFromName(name) {assert.equal(name,'house');return name;},
      get:()=>({getEditorSession:()=>({subject:'editor'})}),
    },
    RECONCILED_PROJECT:{
      idFromName(name) {assert.equal(name,'orchard');return name;},
      get:()=>({browserSelection:()=>({revisionId:'captured',outputId:'model'})}),
    },
    ASSETS:{fetch(request) {
      assert.equal(new URL(request.url).pathname,'/'+historyPath);
      return new Response(history);
    }},
  };
  const get=(path,options)=>bundled.default.fetch(new Request('https://orchard.example'+path,options),env);
  assert.equal(await (await get('/'+historyPath)).text(),history);
  const viewerBundle='/app/house-review.js';
  const browser=await get(viewerBundle);
  assert.equal(browser.status,200);
  assert.match(browser.headers.get('Content-Type'),/javascript/);
  const etag=browser.headers.get('ETag');
  assert.ok(etag);
  assert.ok((await browser.text()).length>0);
  const head=await get(viewerBundle,{method:'HEAD'});
  assert.equal(head.headers.get('ETag'),etag);
  assert.equal(await head.text(),'');
  assert.equal((await get(viewerBundle,{headers:{'If-None-Match':etag}})).status,304);
  assert.equal((await get('/app/nonexistent.js')).status,404);
  const workspace=await get('/design.html?projectId=orchard&revision=captured',{
    headers:{Cookie:'__Host-turnkey-editor='+'a'.repeat(64)},
  });
  assert.equal(workspace.status,200);
  assert.equal(workspace.headers.get('Cache-Control'),'private, no-store');
  assert.match(workspace.headers.get('Content-Type'),/text\/html/);
  assert.match(await workspace.text(),/<!doctype html>/i);
});
