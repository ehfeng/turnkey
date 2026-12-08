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
