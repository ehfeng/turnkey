import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {deployWorker} from '../hosted/deploy-worker.mjs';

test('overlapping uploads promote only the version emitted by their own successful command',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'turnkey-deploy-check-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const config=join(dir,'wrangler.json');
  await writeFile(config,JSON.stringify({name:'fixture-app'}));
  const git='a'.repeat(40),ids=['b580ec3e-1ba5-4a14-b129-1c87a9c10011','7aabb82d-0eb8-44e4-bcea-7323aec6214b'];
  const outputs=new Set();
  await Promise.all(ids.map(async id=>{
    let promoted;
    const env={WORKERS_CI_COMMIT_SHA:git,WRANGLER_OUTPUT_FILE_PATH:join(dir,id)};
    const run=async(args,childEnv)=>{
      if(args[1]==='upload') {
        assert.equal(args.at(-1),'Git '+git);
        outputs.add(childEnv.WRANGLER_OUTPUT_FILE_PATH);
        await writeFile(childEnv.WRANGLER_OUTPUT_FILE_PATH,JSON.stringify({type:'version-upload',worker_name:'fixture-app',version_id:id})+'\n');
      }else{
        assert.deepEqual(args,['versions','deploy',id+'@100%','--yes','--config',config,'--message','Git '+git]);
        promoted=args[2];
      }
    };
    assert.equal(await deployWorker({config,env,run}),id);
    assert.equal(JSON.parse(await readFile(env.WRANGLER_OUTPUT_FILE_PATH,'utf8')).version_id,id);
    assert.equal(promoted,id+'@100%');
  }));
  assert.equal(outputs.size,2);
});
test('failed, ambiguous or wrong-target uploads never promote a version',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'turnkey-deploy-check-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const config=join(dir,'wrangler.json');await writeFile(config,'{"name":"courtyard"}');
  const row={type:'version-upload',worker_name:'courtyard',version_id:'b580ec3e-1ba5-4a14-b129-1c87a9c10011'};
  for(const rows of [null,[],[row,row],[{...row,worker_name:'other'}],[{...row,version_id:'wrong'}]]) {
    let calls=0;
    const run=async(args,env)=>{
      calls++;assert.equal(args[1],'upload');
      if(!rows)throw Error('Upload failed.');
      await writeFile(env.WRANGLER_OUTPUT_FILE_PATH,rows.map(x=>JSON.stringify(x)).join('\n'));
    };
    await assert.rejects(()=>deployWorker({config,env:{},run}));assert.equal(calls,1);
  }
});

test('retained deployment keeps the archive and promotes only a verified inactive upload',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'turnkey-retained-deploy-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const config=join(dir,'wrangler.json');
  await writeFile(config,JSON.stringify({name:'orchard',main:'consolidated-worker.mjs'}));
  const previous='b580ec3e-1ba5-4a14-b129-1c87a9c10011';
  const next='7aabb82d-0eb8-44e4-bcea-7323aec6214b';
  const env={CLOUDFLARE_ACCOUNT_ID:'b'.repeat(32),CLOUDFLARE_API_TOKEN:'fixture-token',GITHUB_SHA:'a'.repeat(40)};
  const runtime={compatibility_date:'2026-11-13'};
  const assetConfig={html_handling:'auto-trailing-slash',run_worker_first:true};
  const retained=[{name:'ASSETS',type:'assets'},{name:'LAYOUTS',type:'durable_object_namespace'}];
  let active=previous, latest=next, promote=0, uploads=0;
  let baselineBindings=[{name:'ASSETS',type:'plain_text',text:'fixture'}];
  let uploadedBindings=retained, uploadedAssetConfig=assetConfig;
  const result=result=>Response.json({success:true,result});
  t.mock.method(globalThis,'fetch',async (target,options)=>{
    const {pathname}=new URL(target);
    assert.equal(options.headers.Authorization,'Bearer fixture-token');
    const versionPath='/workers/workers/orchard/versions/';
    if(pathname.endsWith(versionPath+previous)) return result({assets:{config:assetConfig}});
    if(pathname.endsWith(versionPath+next)) return result({assets:{config:uploadedAssetConfig}});
    const route=pathname.split('/workers/scripts/orchard')[1];
    assert.ok(route);
    if(route==='/deployments' && !options.method) {
      return result({deployments:[{versions:[{version_id:active,percentage:100}]}]});
    }
    if(route==='/versions' && !options.method) return result({items:[{id:latest,number:4}]});
    if(route==='/versions' && options.method==='POST') {
      uploads++;
      const metadata=JSON.parse(options.body.get('metadata'));
      assert.equal(metadata.keep_assets,true);
      assert.equal(metadata.main_module,'index.js');
      assert.equal(metadata.compatibility_date,runtime.compatibility_date);
      assert.equal(metadata.annotations['workers/message'],'Git '+env.GITHUB_SHA);
      assert.deepEqual(metadata.bindings,[{name:'ASSETS',type:'assets'},{name:'LAYOUTS',type:'inherit'}]);
      assert.equal(await options.body.get('index.js').text(),'export default {};');
      return result({id:next});
    }
    if(route==='/versions/'+previous) return result({resources:{bindings:baselineBindings,script_runtime:runtime}});
    if(route==='/versions/'+next) {
      return result({number:5,resources:{bindings:uploadedBindings,script_runtime:runtime}});
    }
    assert.equal(route,'/deployments');
    assert.equal(options.method,'POST');
    assert.deepEqual(JSON.parse(options.body).versions,[{version_id:next,percentage:100}]);
    active=next;
    promote++;
    return result({});
  });
  const run=async (args,buildEnv)=>{
    assert.deepEqual(args.slice(0,-1),['versions','upload','--dry-run','--config',config,'--outdir']);
    assert.equal(buildEnv.CLOUDFLARE_API_TOKEN,undefined);
    await writeFile(join(args.at(-1),'consolidated-worker.js'),'export default {};');
  };
  await assert.rejects(()=>deployWorker({config,env,run}),/latest version must be active/);
  assert.equal(uploads,0);
  latest=previous;
  await assert.rejects(()=>deployWorker({config,env,run}),/has no assets to retain/);
  assert.equal(uploads,0);
  baselineBindings=retained;
  uploadedBindings=retained.slice(0,1);
  await assert.rejects(()=>deployWorker({config,env,run}),/failed verification/);
  assert.equal(promote,0);
  uploadedBindings=retained;
  uploadedAssetConfig={...assetConfig,run_worker_first:false};
  await assert.rejects(()=>deployWorker({config,env,run}),/failed verification/);
  assert.equal(promote,0);
  uploadedAssetConfig=assetConfig;
  assert.equal(await deployWorker({config,env,run}),next);
  assert.equal(promote,1);
});
