import {brandFonts} from './fixtures/brand.mjs';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';
import {buildWorker,workerConfig} from '../hosted/build-worker.mjs';
import {localWorkerConfig} from '../hosted/build-local-compatibility.mjs';
import {createHostedWorker} from '../hosted/worker.mjs';
import {mcpVersion} from '../server/mcp-catalog.mjs';
import {insideFootprint} from '../preview/wall-classification.mjs';

const renderPath='/app/render-page.js?v='+mcpVersion;
const sandbox={Origin:'null','Sec-Fetch-Site':'cross-site','Sec-Fetch-Mode':'cors','Sec-Fetch-Dest':'script'};

test('only the public renderer bundle permits anonymous cross-origin script loading',async()=>{
  const worker=createHostedWorker();
  const env={APP_ASSETS:{fetch(request) {
    const url=new URL(request.url);
    assert.equal(url.searchParams.get('v'),mcpVersion);
    return new Response(request.method==='HEAD'?null:'script',{headers:{'Content-Type':'text/javascript'}});
  }}};
  const load=(path,method='GET',headers=sandbox)=>worker.fetch(new Request('https://orchard.example'+path,{method,headers}),env);
  const script=await load(renderPath);
  assert.equal(script.status,200);
  assert.equal(script.headers.get('Access-Control-Allow-Origin'),'*');
  assert.equal(script.headers.get('Access-Control-Allow-Credentials'),null);
  assert.equal(script.headers.get('Cross-Origin-Resource-Policy'),'cross-origin');
  assert.equal(await script.text(),'script');
  assert.equal((await load(renderPath,'HEAD')).headers.get('Access-Control-Allow-Origin'),'*');
  assert.equal((await load(renderPath,'GET',{...sandbox,Origin:'https://card.example'})).status,200);
  assert.equal((await load(renderPath,'POST')).status,403);
  for (const extra of [{Cookie:'private=1'},{Authorization:'Bearer example'},{Upgrade:'websocket'},
    {Referer:'https://card.example/'},{'Sec-Fetch-Dest':'document'},{'Sec-Fetch-Mode':'navigate'}]) {
    const denied=await load(renderPath,'GET',{...sandbox,...extra});
    assert.equal(denied.status,403);
    assert.equal(denied.headers.get('Access-Control-Allow-Origin'),null);
  }
  const sibling=await load('/app/house-review.js?v='+mcpVersion);
  assert.equal(sibling.status,403);
  assert.equal(sibling.headers.get('Access-Control-Allow-Origin'),null);
});

test('the Worker build embeds app assets while retaining existing archive storage and object classes',async t=>{
  const root=await mkdtemp(join(tmpdir(),'turnkey-consolidation-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const config=join(root,'old-wrangler.json'), module=join(root,'old-worker.mjs');
  const historyPath='design-archive/captured-revision/build-info.json';
  const history='{"commit":"captured-revision"}';
  await writeFile(module,`
    export class HouseLayouts {}
    export class ReviewRoom {
      fetch(request) { return new Response('invitation '+new URL(request.url).pathname); }
    }
    export default {fetch(request,env) {
      if (['/new','/edit'].includes(new URL(request.url).pathname)) return new Response(env.ARCHIVE_SCOPE);
      return env.ASSETS.fetch(request);
    }};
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
  // A profile alone cannot replace the public router.
  const configPath=await buildWorker({...profile,hostEntry:'./missing.mjs'},join(root,'output'));
  const output=dirname(configPath);
  const generated=JSON.parse(await readFile(configPath,'utf8'));
  assert.equal(generated.assets,undefined);
  assert.equal(generated.browser,undefined);
  assert.equal(generated.migrations,undefined);
  assert.deepEqual(generated.services,legacy.services);
  assert.deepEqual(generated.r2_buckets,legacy.r2_buckets);
  assert.deepEqual(generated.vars,legacy.vars);
  assert.deepEqual(generated.durable_objects.bindings,legacy.durable_objects.bindings);
  const bundled=await import(pathToFileURL(resolve(output,generated.main)).href);
  assert.equal(bundled.HouseLayouts.name,'HouseLayouts');
  assert.equal(bundled.ReviewRoom.name,'ReviewRoom');
  // These resources can remain attached while rolling back the app profile.
  const unselected={idFromName:()=>assert.fail('An undeclared namespace handled an app request.')};
  const env={...legacy.vars,HOME_DIRECTORY:unselected,HOME_PROJECTS:unselected,REDIRECT_HOME:true,ALLOW_CREATION:true,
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
  assert.equal(await (await get('/new')).text(),'orchard');
  // Durable Object routing must preserve invitations and check the project ID
  // before accepting a connection on a named object.
  // https://developers.cloudflare.com/durable-objects/api/id/#equals
  const upgrades = [];
  env.LEGACY_ROOMS = {
    idFromName:name=>({name,equals:id=>id.name===name}),
    get:id=>({fetch:request=>{ upgrades.push({id,request}); return new Response('presence'); }}),
  };
  const legacyRoom = new bundled.ReviewRoom({id:env.LEGACY_ROOMS.idFromName('invited')},env);
  assert.equal(await (await legacyRoom.fetch(new Request('https://room/api/rooms/ws'))).text(),'invitation /api/rooms/ws');
  const presence = await get('/api/projects/orchard/presence?revision=captured',{
    headers:{Cookie:'__Host-turnkey-editor='+'a'.repeat(64),Origin:'https://orchard.example',Upgrade:'websocket'},
  });
  assert.equal(await presence.text(),'presence');
  assert.equal(upgrades.length,1);
  assert.equal((await legacyRoom.fetch(upgrades[0].request)).status,404,'a different object cannot accept this upgrade');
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
  const adapter=await get('/app/private-view.js');
  assert.equal(adapter.status,200);
  assert.match(adapter.headers.get('Content-Type'),/javascript/);
  assert.match(await adapter.text(),/X-Turnkey-View/);
  const renderBundle=await get(renderPath,{headers:sandbox});
  assert.equal(renderBundle.status,200);
  assert.match(renderBundle.headers.get('Content-Type'),/javascript/);
  assert.equal(renderBundle.headers.get('Access-Control-Allow-Origin'),'*');
  assert.equal(renderBundle.headers.get('Access-Control-Allow-Credentials'),null);
  const cached=await get(renderPath,{headers:{...sandbox,'If-None-Match':renderBundle.headers.get('ETag')}});
  assert.equal(cached.status,304);
  assert.equal(cached.headers.get('Access-Control-Allow-Origin'),'*');
  const renderCode=await renderBundle.text();
  assert.match(renderCode,/window\.turnkeyMountComparisonStage\s*=/);
  assert.match(renderCode,/window\.turnkeyRenderComparisonStills\s*=/);
  assert.match(renderCode,/window\.turnkeyRender\s*=/);
  assert.doesNotMatch(renderCode,/^import\s|^export\s|import\s*\(/m);
  const onboardingBundle=await get('/app/onboarding.js');
  assert.equal(onboardingBundle.status,200);
  assert.match(onboardingBundle.headers.get('Content-Type'),/javascript/);
  assert.match(await (await get('/app/brand.css')).text(), /--parchment: #F3EDE1/);
  for (const name of brandFonts) {
    const font = await get('/app/brand/'+name+'?inline');
    assert.equal(font.headers.get('Content-Type'),'font/woff2');
    assert.deepEqual(Buffer.from(await font.arrayBuffer()),await readFile(new URL('../preview/brand/'+name,import.meta.url)));
  }
  for (const name of ['lockup.svg','mark.svg','icon-light.svg','icon-dark.svg','favicon.ico','favicon-16.png','favicon-32.png','apple-touch-icon.png']) {
    const icon = await get('/app/brand/'+name);
    const type = {svg:'image/svg+xml',ico:'image/x-icon',png:'image/png'}[name.split('.').at(-1)];
    assert.equal(icon.headers.get('Content-Type'),type);
    assert.deepEqual(Buffer.from(await icon.arrayBuffer()),await readFile(new URL('../preview/brand/'+name,import.meta.url)));
  }
  assert.equal((await get('/app/nonexistent.js')).status,404);
  const workspace=await get('/design.html?projectId=orchard&revision=captured',{
    headers:{Cookie:'__Host-turnkey-editor='+'a'.repeat(64)},
  });
  assert.equal(workspace.status,200);
  assert.equal(workspace.headers.get('Cache-Control'),'private, no-store');
  assert.match(workspace.headers.get('Content-Type'),/text\/html/);
  const html = await workspace.text();
  assert.match(html,/<!doctype html>/i);
  assert.doesNotMatch(html, /class="tk-brand"|alt="turnkey(?:\.place)?"/);
  assert.match(html, /rel="icon" href="data:image\/x-icon;base64,/);
  assert.doesNotMatch(html,/\/@turnkey\/|\/app\/brand\//);
  const stylesheet = html.match(/href="(\/app\/workspace\/bundle\/[^"]+\.css)"/)?.[1];
  assert.ok(stylesheet, 'the workspace links to its bundled stylesheet');
  const styles = await get(stylesheet, {headers:{Cookie:'__Host-turnkey-editor='+'a'.repeat(64)}});
  assert.equal(styles.status, 200);
  assert.equal(styles.headers.get('Access-Control-Allow-Origin'),null);
  const css = await styles.text();
  for (const name of brandFonts) {
    const font = await readFile(new URL('../preview/brand/'+name,import.meta.url));
    assert.ok(css.includes(font.toString('base64')), 'embedded workspace font '+name);
  }

  const combined={...profile,
    homeDirectory:{script:'orchard-accounts',className:'HomeDirectory',objectName:'accounts'},
    newProjectCoordinator:{script:'orchard-homes',className:'Coordinator'},
  };
  const combinedApp=workerConfig(combined);
  const publicPolicies={approved:true, operator:'Sample Studio',contact:'privacy@studio.example',
    effectiveDate:'2026-11-01',retention:'Sample retention details.',terms:'Sample service terms.'};
  const published=workerConfig({...combined,redirectHome:true,publicPolicies});
  assert.equal(published.vars.PUBLIC_POLICIES.operator,publicPolicies.operator);
  assert.equal(combinedApp.vars.PUBLIC_POLICIES,undefined);
  for (const invalid of [{approved:false},{contact:'missing'},{contact:undefined},{support:'help@example.test?bcc=spam'},
    {retention:''},{effectiveDate:'2026-02-30'}])
    assert.throws(()=>workerConfig({...combined,redirectHome:true,publicPolicies:{...publicPolicies,...invalid}}),/polic/i);
  const indexNowKey = 'a'.repeat(32), googleVerificationFile = 'google0123456789abcdef.html';
  assert.equal(combinedApp.vars.INDEXNOW_KEY, undefined);
  assert.equal(combinedApp.vars.GOOGLE_VERIFICATION_FILE, undefined);
  assert.equal(combinedApp.vars.OPENAI_APPS_CHALLENGE, undefined);
  const openaiAppsChallenge = 'example-challenge_v2=';
  const verified = workerConfig({...combined, redirectHome:true, indexNowKey, googleVerificationFile, openaiAppsChallenge});
  const configured = localWorkerConfig(verified,{config:legacy}).vars;
  assert.equal(configured.INDEXNOW_KEY, indexNowKey);
  assert.equal(configured.GOOGLE_VERIFICATION_FILE, googleVerificationFile);
  assert.equal(configured.OPENAI_APPS_CHALLENGE, openaiAppsChallenge);
  assert.throws(()=>workerConfig({...combined,openaiAppsChallenge:'first\nsecond'}), /openaiAppsChallenge/);
  assert.throws(()=>workerConfig({...combined,indexNowKey:'abc'}), /indexNowKey/);
  assert.throws(()=>workerConfig({...combined,googleVerificationFile:'other.html'}), /googleVerificationFile/);
  const enabled=workerConfig({...combined,browserRun:true});
  const browserBinding={binding:'BROWSER'};
  assert.deepEqual(enabled.browser,browserBinding);
  assert.equal(workerConfig({...combined,browserRun:false}).browser,undefined);
  assert.throws(()=>workerConfig({...combined,browserRun:'true'}),/browserRun must be a boolean/);
  const enabledLocal=localWorkerConfig(enabled,{config:legacy});
  assert.deepEqual(enabledLocal.config.browser,browserBinding);
  assert.equal(enabledLocal.aliases.BROWSER,'BROWSER');
  assert.equal(localWorkerConfig(combinedApp,{config:{...legacy,browser:browserBinding}}).aliases.BROWSER,undefined);
  assert.throws(()=>localWorkerConfig(enabled,{config:{...legacy,browser:{binding:'OTHER'}}}),/must be named BROWSER/);
  const {config:retained,aliases,vars}=localWorkerConfig(combinedApp,{config:legacy});
  const optional=[
    {name:'HOME_PROJECTS',class_name:'Coordinator',script_name:'orchard-homes'},
    {name:'HOME_DIRECTORY',class_name:'HomeDirectory',script_name:'orchard-accounts'},
  ];
  assert.deepEqual(retained.durable_objects.bindings,[...legacy.durable_objects.bindings,...optional]);
  assert.deepEqual(aliases,{PROJECTS:'RECONCILED_PROJECT',SESSION_DIRECTORY:'LAYOUTS',HOME_PROJECTS:'HOME_PROJECTS',
    HOME_DIRECTORY:'HOME_DIRECTORY',REVIEW_ROOMS:'LEGACY_ROOMS',PROJECT_ASSETS:'PROJECT_ASSETS',SOURCE_OUTPUTS:'SOURCE_OUTPUTS'});
  assert.equal(vars.HOME_OBJECT,'accounts');
  assert.equal(vars.REDIRECT_HOME,false);
  assert.equal(vars.ALLOW_CREATION,false);
  assert.equal(vars.ORIGINAL_CONNECTOR,undefined);
  const legacyConnector={...combined,originalConnector:'legacy'};
  assert.equal(localWorkerConfig(workerConfig(legacyConnector),{config:legacy}).vars.ORIGINAL_CONNECTOR,'legacy');
  assert.equal(workerConfig({...combined,originalConnector:'scoped'}).vars.ORIGINAL_CONNECTOR,'scoped');
  assert.throws(()=>workerConfig({...legacyConnector,identityOrigin:undefined}),/requires identityOrigin/);
  assert.throws(()=>workerConfig({...legacyConnector,sessionDirectory:undefined}),/requires homeDirectory and sessionDirectory/);
  assert.throws(()=>workerConfig({...profile,originalConnector:'legacy'}),/requires homeDirectory and sessionDirectory/);
  assert.throws(()=>workerConfig({...combined,originalConnector:'other'}),/must be legacy or scoped/);
  const combinedConfig=await buildWorker({...combined,redirectHome:true},join(root,'onboarding'));
  const candidate=await import(pathToFileURL(resolve(dirname(combinedConfig),retained.main)).href);
  const withAccounts={...env,HOME_DIRECTORY:{
    idFromName(name) {assert.equal(name,'accounts');return name;},
    get:()=>({}),
  }};
  const landing=await candidate.default.fetch(new Request('https://orchard.example/'),withAccounts);
  assert.equal(landing.status,200);
  assert.match(await landing.text(),/data-onboarding="sign-in"/);
  for (const [name,type] of Object.entries({
    'public.js':'text/javascript', 'public.css':'text/css', 'public-guide.css':'text/css',
    'review-navigation.css':'text/css', 'sample-apartment.json':'application/json',
    'turnkey.svg':'image/svg+xml', 'living-room.jpg':'image/jpeg', 'living-room-b.jpg':'image/jpeg',
  })) {
    const file = await candidate.default.fetch(new Request('https://orchard.example/app/'+name),withAccounts);
    assert.equal(file.status,200,name);
    assert.equal(file.headers.get('Content-Type'),type,name);
    if (name === 'sample-apartment.json') {
      const {state,blobs,scenery} = await file.json();
      assert.deepEqual(Object.keys(state).sort(),['catalog','design','model']);
      assert.deepEqual(state.model.levels.map(level=>level.id),['main','upper','roof']);
      for (const {id} of state.model.levels) {
        const rooms = state.model.rooms.filter(room=>room.levelId===id);
        assert.ok(rooms.length, id+' has selectable rooms');
        assert.ok(!rooms.some(room=>insideFootprint([0,0],room.polygonMm)), id+' has an opening for the trunk');
        for (const point of [[3400,1350],[-1350,3400],[-3400,-1350],[1350,-3400]]) {
          assert.ok(rooms.some(room=>insideFootprint(point,room.polygonMm)), id+' wraps all the way around the trunk');
        }
        assert.ok(scenery.object.children.some(node=>node.name==='trunk-'+id), id+' has a matching trunk section');
        const pavilion = state.model.meshes.find(mesh=>mesh.levelId===id);
        const asset = state.catalog.assets.find(item=>item.id===pavilion.assetRevision);
        assert.ok(blobs[asset.sha256].object.children.some(node=>node.userData?.roof),
          id+' has a removable roof for the focused floor view');
      }
      for (const asset of state.catalog.assets) assert.ok(blobs[asset.sha256]?.object,asset.id);
    } else assert.ok((await file.arrayBuffer()).byteLength > 0,name);
  }

  const hostEntry=join(root,'private routing.mjs');
  await assert.rejects(buildWorker(combined,join(root,'missing'),{hostEntry}),{code:'ENOENT'});
  await assert.rejects(buildWorker(combined,join(root,'invalid'),{hostEntry:root}),/module file/);
  await writeFile(hostEntry,`
    import {createHostedWorker} from ${JSON.stringify(new URL('../hosted/worker.mjs',import.meta.url).href)};
    export function createApplication(legacy,assets,forks) {
      const app=createHostedWorker(legacy,assets,{homeToolGroup:id=>id});
      return {fetch(request,env,ctx) {
        if (new URL(request.url).hostname==='fork.orchard.example') {
          return Response.json({
            keys:Object.keys(forks).sort(),
            match:forks.FORK_BUILDS===ctx.bucket,
            config:forks.FORK_HOSTS??null,
            leaked:['FORK_BUILDS','FORK_HOSTS','ARCHIVE_SCOPE','PRIVATE_VALUE','HOME_PROJECTS'].some(key=>key in env),
            project:env.PROJECT_ID,
          });
        }
        return app.fetch(request,env,ctx);
      }};
    }
  `);
  const sharedConfig=await buildWorker({...combined,browserRun:true,newProjectCoordinator:undefined},join(root,'shared-coordinator'),{hostEntry});
  const shared=await import(pathToFileURL(resolve(dirname(sharedConfig),retained.main)).href);
  const sharedEnv={...env,
    HOME_DIRECTORY:{idFromName:name=>name,get:()=>({projectById:id=>({id,name:'Second home'})})},
    RECONCILED_PROJECT:{idFromName:name=>name,get:id=>({fetch:()=>new Response(id)})},
  };
  const forkRequest=new Request('https://fork.orchard.example/');
  const bucket={};
  const routing={label:'static'};
  const forkEnv={...sharedEnv,FORK_BUILDS:bucket,FORK_HOSTS:routing,PRIVATE_VALUE:'private'};
  assert.deepEqual(await (await shared.default.fetch(forkRequest,forkEnv,{bucket})).json(),{
    keys:['FORK_BUILDS','FORK_HOSTS'],match:true,config:routing,leaked:false,project:'orchard',
  });
  assert.deepEqual(await (await shared.default.fetch(forkRequest,sharedEnv,{bucket})).json(),{
    keys:[],match:false,config:null,leaked:false,project:'orchard',
  });
  assert.equal(shared.HouseLayouts.name,'HouseLayouts');
  assert.equal((await shared.default.fetch(new Request('https://orchard.example/app/house-review.js'),forkEnv)).status,200);
  assert.equal(await (await shared.default.fetch(new Request('https://orchard.example/edit'),forkEnv)).text(),'orchard');
  const scoped=await shared.default.fetch(new Request('https://orchard.example/api/projects/second/mcp'),sharedEnv);
  assert.equal(await scoped.text(),'second');

  // The same live Worker may still have the binding on a rollback. Only
  // the profile that selected it should advertise it in the MCP catalog.
  const accountEnv={...env,BROWSER:{script:()=>assert.fail('Discovery should not launch a browser.')},
    HOME_DIRECTORY:{idFromName:name=>name,get:()=>({
      authorizeAccount:()=>({actor:{id:'reader'},canWrite:false,homes:[{id:'orchard'}]}),
    })},
    RECONCILED_PROJECT:{idFromName:name=>name,get:()=>({
      productionMcp:()=>Response.json({jsonrpc:'2.0',id:1,result:{tools:[]}}),
    })},
  };
  for (const [app,available] of [[candidate,false],[shared,true]]) {
    const response=await app.default.fetch(new Request('https://orchard.example/mcp',{
      method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'}),
    }),accountEnv);
    const {result}=await response.json();
    assert.equal(result.tools.some(tool=>tool.name==='render_view'),available);
  }
  assert.throws(()=>workerConfig({...combined,homeDirectory:undefined}),/requires homeDirectory/);
  const wrong={...combined,projectCoordinator:{script:'other',className:'Coordinator'}};
  assert.throws(()=>localWorkerConfig(workerConfig(wrong),{config:legacy}),/existing Durable Object binding for PROJECTS/);
  const occupied={...legacy,durable_objects:{bindings:[...legacy.durable_objects.bindings,
    {name:'HOME_DIRECTORY',class_name:'DifferentDirectory',script_name:'other'}]}};
  assert.throws(()=>localWorkerConfig(combinedApp,{config:occupied}),/existing Durable Object binding for HOME_DIRECTORY/);
});
