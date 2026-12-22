// Worker routes are managed separately. Promote the exact version this build
// uploaded without reconciling the Worker's triggers or looking up a shared tag.
import {execFileSync} from 'node:child_process';
import {appendFile, mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {deployRetainedWorker} from './deploy-retained-worker.mjs';

const wranglerVersion = '4.162.0';
const versionId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function wrangler(args,env) {
  const options={env,stdio:'inherit'};
  if (env.TURNKEY_WRANGLER_BIN) {
    const bin=resolve(env.TURNKEY_WRANGLER_BIN);
    const version=execFileSync(process.execPath,[bin,'--version'],{env,encoding:'utf8'}).trim();
    if(version!==wranglerVersion) throw Error('Expected Wrangler '+wranglerVersion+' for this release.');
    return execFileSync(process.execPath,[bin,...args],options);
  }
  return execFileSync('npx',['--yes','wrangler@'+wranglerVersion,...args],options);
}

export async function deployWorker({config='dist/hosted/wrangler.json',env=process.env,run=wrangler}={}) {
  const configPath=resolve(config);
  const deployment=JSON.parse(await readFile(configPath,'utf8'));
  const {name,main}=deployment;
  if(typeof name!=='string' || !name.length) throw Error('The deployment config must name the Worker.');
  const commit=env.WORKERS_CI_COMMIT_SHA||env.GITHUB_SHA;
  if(commit && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commit)) throw Error('Invalid build commit.');
  const annotation=commit?['--message','Git '+commit]:[];
  const directory=await mkdtemp(join(tmpdir(),'turnkey-worker-release-'));
  try {
    if (main==='consolidated-worker.mjs') {
      const buildEnv={...env};
      delete buildEnv.CLOUDFLARE_API_TOKEN;
      await run(['versions','upload','--dry-run','--config',configPath,'--outdir',directory],buildEnv);
      const code=await readFile(join(directory,'consolidated-worker.js'));
      return await deployRetainedWorker({deployment,code,commit,env});
    }
    const output=join(directory,'upload.ndjson');
    await run(['versions','upload','--config',configPath,...annotation],{...env,WRANGLER_OUTPUT_FILE_PATH:output});
    const data=await readFile(output,'utf8');
    // Preserve the parent Builds runner's machine-readable upload event too.
    if(env.WRANGLER_OUTPUT_FILE_PATH) await appendFile(env.WRANGLER_OUTPUT_FILE_PATH,data);
    const uploads=data.trim().split(/\r?\n/).filter(Boolean).map(line=>JSON.parse(line)).filter(row=>row.type==='version-upload');
    if(uploads.length!==1 || uploads[0].worker_name!==name || !versionId.test(uploads[0].version_id))
      throw Error('Wrangler did not report exactly one uploaded version for '+name+'.');
    const id=uploads[0].version_id;
    await run(['versions','deploy',id+'@100%','--yes','--config',configPath,...annotation],env);
    return id;
  } finally {
    await rm(directory,{recursive:true,force:true});
  }
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const {values}=parseArgs({options:{config:{type:'string'}}});
  console.log('Deployed Worker version '+await deployWorker({config:values.config}));
}
