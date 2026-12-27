// node tests/benchmarks/hosted-builds.mjs /path/to/previous-checkout [rounds] [delayMs]
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {delimiter,join,resolve} from 'node:path';
import {Writable} from 'node:stream';
import {setTimeout as wait} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {digest,dispatch,remote,repositoryId,runtimeDigest} from '../fixtures/asset-transfer.mjs';

const [, ,previous,rounds='5',latency='0']=process.argv;
const samples=Number(rounds),delay=Number(latency);
assert.ok(Number.isSafeInteger(samples) && samples>0 && Number.isSafeInteger(delay) && delay>=0);
const directory=await mkdtemp(join(tmpdir(),'turnkey-paired-'));
const original={PATH:process.env.PATH,TMPDIR:process.env.TMPDIR};
const projectId='woodshop',roomId='gallery',levelId='landing';
const inputs=new Map(),meshes=[];
function add(index,size) {
  const id='panel-'+index;
  const data=Buffer.from(JSON.stringify({object:{type:'Group',uuid:id,userData:{label:'x'.repeat(size)}}}));
  const assetRevision=digest(data);
  inputs.set(assetRevision,data);
  return {id,assetRevision,roomId,editableParameters:[]};
}
for(let i=0;i<480;i++) meshes.push(add(i,i%7===6?1024*1024:6000));
const unused=add(480,4000).assetRevision;
const git=(...args)=>execFileSync('git',['-c','core.hooksPath=/dev/null','-c','commit.gpgSign=false',
  '-c','user.name=Fixture','-c','user.email=test@example.invalid',...args],{cwd:directory,encoding:'utf8'}).trim();
git('init','-qb','main');
git('commit','--allow-empty','-qm','Gallery');
const commit=git('rev-parse','HEAD');
const state={source:{commit,repositoryId},model:{schemaVersion:1,levels:[{id:levelId,name:'Landing',elevationMm:0}],
  rooms:[{id:roomId,name:'Gallery',levelId,polygonMm:[[0,0],[5000,0],[5000,3000],[0,3000]]}],walls:[],openings:[],meshes},
  design:{instances:[]},importProvenance:{sourceBindings:{version:1,baselineCommit:commit,parts:[],
    presentationAssets:{[digest('spare')]:unused}}}};
const executable=execFileSync('/bin/sh',['-c','command -v git'],{encoding:'utf8'}).trim();
const local=pathToFileURL(join(directory,'.git')).href;
await writeFile(join(directory,'git'),'#!/bin/sh\nexec "'+executable+'" -c protocol.allow=never -c protocol.file.allow=always -c "url.'+local+'.insteadOf='+remote+'" "$@"\n',{mode:0o755});
process.env.PATH=directory+delimiter+original.PATH;
process.env.TMPDIR=directory;

async function subject(root) {
  const {createCloudflareSourceHost}=await import(new URL('server/source-cloudflare.mjs',root));
  const {createSourceComputeServer}=await import(new URL('server/source-compute-node.mjs',root));
  const server=createSourceComputeServer({remotes:{[repositoryId]:remote},runtimeDigest});
  const outputs=new Set();
  let uploads,reads,duplicates;
  const compute={async fetch(request){
    const path=new URL(request.url).pathname;
    if(request.method==='PUT') {
      uploads++;
      if(delay) await wait(delay);
    }
    if(request.method==='GET') {
      const chunks=[];
      const stream=new Writable({write(chunk,encoding,done){chunks.push(chunk);done();}});
      stream.writeHead=(status,headers)=>Object.assign(stream,{status,headers});
      return new Promise((resolve,reject)=>{
        stream.on('error',reject).on('finish',()=>resolve(new Response(Buffer.concat(chunks),stream)));
        server.emit('request',{method:'GET',url:path},stream);
      });
    }
    const result=await dispatch(server,request);
    if(path.endsWith('/build') && (await result.clone().json()).status==='ready') {
      const jobs=(await readdir(directory)).filter(name=>name.startsWith('turnkey-build-'));
      assert.equal(jobs.length,1);
      const [job]=jobs;
      const files=await readdir(join(directory,job,'output','blobs'));
      duplicates=files.filter(hash=>inputs.has(hash)).length;
      const absent=await dispatch(server,new Request(new URL('output/blobs/'+unused,request.url)));
      assert.ok(!absent.ok);
    }
    return result;
  }};
  const retained={
    info:key=>({byteLength:inputs.get(key).length}),
    async verifiedHeads(keys){if(delay) await wait(delay);return new Set(keys.filter(k=>inputs.has(k)));},
    get(key){reads++;const bytes=inputs.get(key);return {byteLength:bytes.length,body:new Response(bytes).body};}
  };
  const bucket={
    head:key=>outputs.has(key),
    async put(key,body,options) {
      if(options) {
        const bytes=Buffer.from(await new Response(body).arrayBuffer());
        assert.equal(digest(bytes),options.sha256);
        outputs.add(key);
      }
    }
  };
  const repo={info:async()=>({id:repositoryId,remote}),createToken:async()=>({id:'test',plaintext:'test'}),revokeToken(){}};
  const host=createCloudflareSourceHost({projectId,artifacts:{get:()=>repo},name:'gallery',id:repositoryId,
    initialCommit:commit,runtimeDigest,compute,bucket,retained,previewOrigin:'https://preview.invalid',
    previewSecret:'z'.repeat(48),logSourcePerformance:false});
  return {close:()=>new Promise(resolve=>server.close(resolve)),async run(mode){
    reads=uploads=duplicates=0;
    const draftPreview=mode==='deferred',cleanBuild=mode==='clean';
    const start=performance.now();
    const result=await host.build({projectId,state,sourceCommit:commit,cacheOwner:'maker',draftPreview,deferValidation:draftPreview,cleanBuild});
    const ms=performance.now()-start;
    assert.equal(result.status,'ready',JSON.stringify(result.diagnostics));
    assert.equal(!!result.strictValidated,!draftPreview);
    assert.equal(reads,mode==='seed'||cleanBuild?481:0);
    return {outputId:result.outputId,ms,uploads,reads,duplicates};
  }};
}
try {
  const subjects=[await subject(pathToFileURL(resolve(previous)+'/')),await subject(new URL('../../',import.meta.url))];
  try {
    const medians=[];
    let strict;
    for(const mode of ['seed','deferred','review','clean']) {
      let expected;
      const times=[[],[]],counts=[];
      for(let i=0;i<(mode==='seed'?1:samples);i++) {
        for(const j of i%2?[1,0]:[0,1]) {
          const {outputId,ms,...work}=await subjects[j].run(mode);
          expected??=outputId;
          assert.equal(outputId,expected);
          if(mode!=='deferred') {strict??=outputId;assert.equal(outputId,strict);}
          times[j].push(ms);
          counts[j]??=work;
          assert.deepEqual(work,counts[j]);
        }
      }
      if(mode==='seed') continue;
      for(const [j,values] of times.entries()) {
        values.sort((a,b)=>a-b);
        const ms=Math.round((values[Math.floor(samples/2)]+values[Math.floor((samples-1)/2)])/2);
        medians.push({mode,version:j?'after':'before',ms,...counts[j]});
      }
    }
    console.log({samples,delay});
    console.table(medians);
  } finally {await Promise.all(subjects.map(s=>s.close()));}
} finally {
  process.env.PATH=original.PATH;
  if(original.TMPDIR===undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR=original.TMPDIR;
  await rm(directory,{recursive:true,force:true,maxRetries:3});
}
