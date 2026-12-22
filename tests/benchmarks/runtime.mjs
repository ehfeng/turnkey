// Compare local runtime setup with the same locked npm cache. Run npm ci
// first. Excludes the network, R2, OS package installation and container boot.
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {runtimeSetup} from '../fixtures/runtime-setup.mjs';

execFileSync('git',['--version']); // Never run the system package installer in this benchmark.
const after=fileURLToPath(new URL('../../',import.meta.url));
const scratch=mkdtempSync(join(tmpdir(),'runtime-benchmark-'));
const env={...process.env,npm_config_offline:'true',npm_config_logs_dir:scratch,npm_config_update_notifier:'false'};
const hash=data=>createHash('sha256').update(data).digest('hex');

async function fixture(root,name) {
  const {SourceCompute}=await import(pathToFileURL(join(root,'server/source-container.mjs')));
  const archive=join(scratch,name+'.tgz');
  const args=[join(root,'templates/hosted-source/pack-runtime.mjs'),root,archive];
  if (name==='after') args.push('host');
  const digest=execFileSync(process.execPath,args,{env,encoding:'utf8'}).trim();
  const data=readFileSync(archive);
  assert.equal(hash(data),digest);
  const {command,env:runtimeEnv}=await runtimeSetup(SourceCompute,digest);
  const timings=[];
  return {name,bytes:data.length,timings,run(i){
    const cwd=mkdtempSync(join(scratch,'boot-'));
    try {
      const start=performance.now();
      const trace=spawnSync('sh',['-xc',command],{cwd,env:{...env,...runtimeEnv},input:data,encoding:'utf8'});
      assert.equal(trace.status,0,trace.stderr);
      assert.match(trace.stdout,/OK/);
      assert.equal(trace.stderr.includes('npm ci '),name==='before','Verify the selected setup path');
      if(i>0) timings.push(Math.round(performance.now()-start));
      const dir=join(cwd,'runtime');
      assert.equal(hash(readFileSync(join(dir,'package-lock.json'))),hash(readFileSync(join(root,'package-lock.json'))));
      // Exercise the extracted viewer including its Three addons once per
      // archive. Keep this build outside the timed installation.
      if (!i) execFileSync(process.execPath,['--input-type=module','-e',
        'import {sourcePreviewOutput} from "./server/authoring-output.mjs";' +
        'const preview = await sourcePreviewOutput({state:{},blobs:[]});' +
        'if (!preview.files.get("viewer.js")?.length) throw Error("Missing preview bundle");'],{cwd:dir,env});
      execFileSync(process.execPath,['--input-type=module','-e',
        'import "./server/source-compute-node.mjs"; import {getQuickJS} from "quickjs-emscripten"; await getQuickJS();'],
        {cwd:dir,env});
    } finally {rmSync(cwd,{recursive:true,force:true});}
  }};
}

try {
  const trials=[];
  if(process.argv[2]) trials.push(await fixture(resolve(process.argv[2]),'before'));
  trials.push(await fixture(after,'after'));
  for(let i=0;i<=5;i++) for(const t of (i%2 ? [...trials].reverse() : trials)) t.run(i);
  for (const {name,bytes,timings} of trials) console.log({name,bytes,timings,medianSetupMs:timings.slice().sort((a,b)=>a-b)[2]});
} finally {rmSync(scratch,{recursive:true,force:true});}
