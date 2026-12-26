import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,symlink,writeFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {deployWorker} from '../hosted/deploy-worker.mjs';
import {browserBinding,scriptVersion,workerVersion} from './fixtures/cloudflare-worker-versions.mjs';

test('packaged Worker CLIs cannot silently skip a command through a symlinked install',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'turnkey-linked-cli-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const linked=join(dir,'linked');
  await symlink(fileURLToPath(new URL('../hosted/',import.meta.url)),linked,'junction');
  for (const [command,flag] of [['build','--profile'],['deploy','--config']]) {
    const result=spawnSync(process.execPath,[join(linked,command+'-worker.mjs'),flag,join(dir,'missing.json')],
      {encoding:'utf8',env:{PATH:process.env.PATH}});
    assert.equal(result.status,1);
    assert.match(result.stderr,/ENOENT.*missing[.]json/);
  }
});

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

test('retained deployment checks Cloudflare version responses before promotion',async t=>{
  const previous=scriptVersion.id, next='7aabb82d-0eb8-44e4-bcea-7323aec6214b';
  const {bindings,script_runtime}=scriptVersion.resources;
  const routing={run_worker_first:true};
  const explicitDefaults={base_path:'/',html_handling:'auto-trailing-slash',not_found_handling:'none',run_worker_first:false};
  const requiredNamespaces={durable_objects:{bindings:[
    {name:'HOME_DIRECTORY',class_name:'HomeDirectory',script_name:'orchard-accounts'},
  ]}};
  const liveDirectory={name:'HOME_DIRECTORY',type:'durable_object_namespace',namespace_id:'c'.repeat(32),
    class_name:'HomeDirectory',script_name:'orchard-accounts'};
  const resourcesWith=directory=>({resources:{script_runtime,bindings:[...bindings,directory]}});
  const configuredBucket={r2_buckets:[{binding:'PROJECT_ASSETS',bucket_name:'orchard-files'}]};
  const browserConfig={browser:{binding:'BROWSER'}};
  const cases=[
    {name:'requires Browser Run on the active version before an opted-in upload',config:browserConfig,
      error:/already bind BROWSER/,uploads:0},
    {name:'rejects the right browser under the wrong name',config:browserConfig,
      baselineScript:resourcesWith({...browserBinding,name:'OTHER'}),error:/already bind BROWSER/,uploads:0},
    {name:'rejects a same-name non-browser binding before upload',config:browserConfig,
      baselineScript:resourcesWith({name:'BROWSER',type:'plain_text',text:'fixture'}),error:/already bind BROWSER/,uploads:0},
    {name:'inherits a browser and verifies it before promotion',config:browserConfig,
      baselineScript:resourcesWith(browserBinding),uploadedScript:resourcesWith(browserBinding),uploads:1},
    {name:'does not promote when the upload loses the browser',config:browserConfig,
      baselineScript:resourcesWith(browserBinding),error:/failed verification/,uploads:1},
    {name:'keeps a browser binding through rollback to a profile without remote rendering',
      baselineScript:resourcesWith(browserBinding),uploadedScript:resourcesWith(browserBinding),uploads:1},
    {name:'requires the pre-provisioned account namespace before upload',config:requiredNamespaces,
      error:/already bind HOME_DIRECTORY/,uploads:0},
    {name:'rejects a same-name namespace on a different external Worker',config:requiredNamespaces,
      baselineScript:resourcesWith({...liveDirectory,script_name:'another-accounts'}),error:/already bind HOME_DIRECTORY/,uploads:0},
    {name:'rejects a namespace without a recorded identity',config:requiredNamespaces,
      baselineScript:resourcesWith({...liveDirectory,namespace_id:undefined}),error:/already bind HOME_DIRECTORY/,uploads:0},
    {name:'inherits a pre-provisioned account namespace and verifies it before promotion',config:requiredNamespaces,
      baselineScript:resourcesWith(liveDirectory),uploadedScript:resourcesWith(liveDirectory),uploads:1},
    {name:'rejects a changed pre-provisioned namespace after upload',config:requiredNamespaces,
      baselineScript:resourcesWith(liveDirectory),uploadedScript:resourcesWith({...liveDirectory,namespace_id:'d'.repeat(32)}),
      error:/failed verification/,uploads:1},
    {name:'rejects another bucket at the configured storage binding',config:configuredBucket,
      baselineScript:resourcesWith({name:'PROJECT_ASSETS',type:'r2_bucket',bucket_name:'other-files'}),
      error:/already bind PROJECT_ASSETS/,uploads:0},
    {name:'rejects an inactive latest version', latest:next, error:/latest version must be active/, uploads:0},
    {name:'requires the typed ASSETS binding', baselineScript:{resources:{script_runtime,bindings:[
      {name:'ASSETS',type:'plain_text',text:'fixture'},
    ]}}, error:/has no assets to retain/, uploads:0},
    {name:'rejects unavailable baseline runtime settings before upload', baselineScript:{resources:{bindings}},
      error:/did not report runtime settings/, uploads:0},
    {name:'rejects unavailable baseline asset metadata before upload', baselineWorker:{assets:undefined},
      error:/did not report asset metadata/, uploads:0},
    {name:'rejects a lost binding before promotion', uploadedScript:{resources:{script_runtime,bindings:bindings.slice(0,1)}},
      error:/failed verification/, uploads:1},
    {name:'rejects unavailable uploaded runtime settings before promotion', uploadedScript:{resources:{bindings}},
      error:/failed verification/, uploads:1},
    {name:'rejects changed asset routing before promotion', baselineWorker:{assets:{config:routing}},
      uploadedWorker:{assets:{config:{run_worker_first:false}}}, error:/failed verification/, uploads:1},
    {name:'rejects unavailable uploaded asset metadata even with default baseline routing',
      uploadedWorker:{assets:undefined}, error:/did not report asset metadata/, uploads:1},
    {name:'rejects invalid asset routing data before promotion', uploadedWorker:{assets:{config:[]}},
      error:/invalid asset routing configuration/, uploads:1},
    {name:'accepts minimal documented version results and equivalent explicit defaults',
      uploadedWorker:{assets:{config:explicitDefaults}}, uploads:1},
    {name:'preserves explicit asset routing', baselineWorker:{assets:{config:routing}},
      uploadedWorker:{assets:{config:routing}}, uploads:1},
  ];

  for (const scenario of cases) {
    await t.test(scenario.name,async t=>{
      const dir=await mkdtemp(join(tmpdir(),'turnkey-retained-deploy-'));
      t.after(()=>rm(dir,{recursive:true,force:true}));
      const config=join(dir,'wrangler.json');
      await writeFile(config,JSON.stringify({name:'orchard',main:'consolidated-worker.mjs',...scenario.config}));
      const env={CLOUDFLARE_ACCOUNT_ID:'b'.repeat(32),CLOUDFLARE_API_TOKEN:'fixture-token',GITHUB_SHA:'a'.repeat(40)};
      const accountPath='/client/v4/accounts/'+env.CLOUDFLARE_ACCOUNT_ID+'/workers';
      const script=accountPath+'/scripts/orchard';
      const workerVersions=accountPath+'/workers/orchard/versions';
      let active=previous, promotions=0, uploads=0;
      const result=result=>Response.json({success:true,result});
      t.mock.method(globalThis,'fetch',async (target,options)=>{
        const {origin,pathname,search}=new URL(target);
        assert.equal(origin,'https://api.cloudflare.com');
        assert.equal(search,'');
        assert.equal(options.headers.Authorization,'Bearer fixture-token');
        const route=(options.method??'GET')+' '+pathname;
        switch (route) {
          case `GET ${script}/deployments`:
            return result({deployments:[{versions:[{version_id:active,percentage:100}]}]});
          case `GET ${script}/versions`:
            return result({items:[{id:scenario.latest??previous,number:scriptVersion.number}]});
          case `GET ${script}/versions/${previous}`:
            return result({...scriptVersion,...scenario.baselineScript});
          case `GET ${script}/versions/${next}`:
            return result({...scriptVersion,id:next,number:5,...scenario.uploadedScript});
          case `GET ${workerVersions}/${previous}`:
            return result({...workerVersion,...scenario.baselineWorker});
          case `GET ${workerVersions}/${next}`:
            return result({...workerVersion,id:next,number:5,...scenario.uploadedWorker});
          case `POST ${script}/versions`: {
            uploads++;
            const metadata=JSON.parse(options.body.get('metadata'));
            assert.equal(metadata.keep_assets,true);
            assert.equal(metadata.assets,undefined);
            assert.equal(metadata.main_module,'index.js');
            assert.equal(metadata.compatibility_date,'2026-11-13');
            assert.equal(metadata.annotations['workers/message'],'Git '+env.GITHUB_SHA);
            const baseline=scenario.baselineScript?.resources.bindings??bindings;
            const inherited=[...baseline].sort((a,b)=>a.name.localeCompare(b.name))
              .map(({name,type})=>({name,type:type==='assets'?'assets':'inherit'}));
            assert.deepEqual(metadata.bindings,inherited);
            assert.equal(await options.body.get('index.js').text(),'export default {};');
            return result({id:next});
          }
          case `POST ${script}/deployments`:
            assert.deepEqual(JSON.parse(options.body).versions,[{version_id:next,percentage:100}]);
            active=next;
            promotions++;
            return result({});
          default:
            assert.fail('Unexpected request '+route);
        }
      });

      const run=async (args,buildEnv)=>{
        assert.deepEqual(args.slice(0,-1),['versions','upload','--dry-run','--config',config,'--outdir']);
        assert.equal(buildEnv.CLOUDFLARE_API_TOKEN,undefined);
        await writeFile(join(args.at(-1),'consolidated-worker.js'),'export default {};');
      };
      if (scenario.error) {
        await assert.rejects(()=>deployWorker({config,env,run}),scenario.error);
        assert.equal(promotions,0);
      } else {
        assert.equal(await deployWorker({config,env,run}),next);
        assert.equal(promotions,1);
      }
      assert.equal(uploads,scenario.uploads);
    });
  }
});
