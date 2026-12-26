// Exercise draft resume, private compute, Git, uploads, compilation and output
// storage locally. Only archive startup and object storage latency are simulated.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {delimiter,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Writable} from 'node:stream';
import {setTimeout as wait} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {BoxGeometry,BufferGeometry,Mesh} from 'three';
import {createRetainedProjectBlobs} from '../../server/project-coordinator-assets.mjs';
import {createCloudflareSourceHost,prepackSourceInputs} from '../../server/source-cloudflare.mjs';
import {createSourceComputeServer} from '../../server/source-compute-node.mjs';
import {SourceCompute} from '../../server/source-container.mjs';
import {createSourceWorkingCopies} from '../../server/source-working-copies.mjs';
import {digest,dispatch,remote,repositoryId,runtimeDigest} from '../fixtures/asset-transfer.mjs';

const [samples=5,startup=400,read=12,lead=450]=process.argv.slice(2).map(Number);
assert.ok(samples>0 && [samples,startup,read,lead].every(n=>Number.isSafeInteger(n)&&n>=0));
const projectId='birch-studio',context={actor:'editor'};
const db=new DatabaseSync(':memory:'),sql={exec:(q,...p)=>db.prepare(q).all(...p)};
const objects=new Map();
let reads=0,uploads=0;
const storage={
  async get(key) {
    reads++;
    if(read) await wait(read);
    const data=objects.get(key);
    return data && {body:new Response(data).body,size:data.length};
  },
  async list({prefix}) {
    if(read) await wait(read);
    const entries=[...objects].filter(([key])=>key.startsWith(prefix));
    return {truncated:false,objects:entries.map(([key,b])=>({key,size:b.length}))};
  },
  async put(key,data,{sha256}) {
    if(read && key.includes('/source-packets/')) await wait(read);
    assert.equal(digest(data),sha256);
    objects.set(key,data);
  }
};
const retained=createRetainedProjectBlobs({projectId,sql,bucket:storage});
async function register(bytes) {
  const sha256=digest(bytes);
  await retained.put({sha256,mimeType:'application/octet-stream',byteLength:bytes.length},bytes);
  return sha256;
}
async function fixture(dir) {
  const git=(...args)=>execFileSync('git',['-c','core.hooksPath=/dev/null','-c','user.name=Fixture',
    '-c','user.email=test@example.invalid',...args],{cwd:dir,encoding:'utf8'}).trim();
  git('init','-qb','main');
  git('commit','--allow-empty','-qm','Imported studio');
  const baselineCommit=git('rev-parse','HEAD');
  await writeFile(join(dir,'tile.mjs'),"export function editRetainedPart({document}) {document.object.name='Clay';return document;}");
  git('add','tile.mjs');git('commit','-qm','Edit tile');
  const commit=git('rev-parse','HEAD');
  const executable=execFileSync('/bin/sh',['-c','command -v git'],{encoding:'utf8'}).trim();
  const local=pathToFileURL(join(dir,'.git')).href;
  await writeFile(join(dir,'git'),'#!/bin/sh\nexec "'+executable+'" -c protocol.allow=never -c protocol.file.allow=always -c "url.'+local+'.insteadOf='+remote+'" "$@"\n',{mode:0o755});
  process.env.PATH=dir+delimiter+process.env.PATH;
  const tile=Buffer.from(JSON.stringify(new Mesh(new BufferGeometry().copy(new BoxGeometry(.4,.4,.4))).toJSON()));
  const assetRevision=await register(tile);
  // One real mesh and a large inventory of unused presentation alternatives.
  // These exercise the input pipeline without inflating compiler work.
  const presentationAssets={};
  let left=142532572-tile.length;
  for(let i=1;i<481;i++) {
    const bytes=Buffer.alloc(i<413?6000:Math.floor(left/(481-i)),173);
    bytes.writeUInt32BE(i);
    left-=bytes.length;
    presentationAssets[digest('surface-'+i)]=await register(bytes);
  }
  assert.equal(left,0);
  return {source:{commit,repositoryId},model:{schemaVersion:1,levels:[{id:'loft',name:'Loft',elevationMm:0}],
    rooms:[{id:'kiln',name:'Kiln',levelId:'loft',polygonMm:[[0,0],[4000,0],[4000,3300],[0,3300]]}],
    walls:[],openings:[],meshes:[{id:'tile',roomId:'kiln',assetRevision,editableParameters:[]}]},
    design:{instances:[]},importProvenance:{sourceBindings:{version:1,baselineCommit,presentationAssets,
      parts:[{id:'tile',kind:'mesh',path:'tile.mjs',baselineSha256:assetRevision}]}}};
}

// Supply a writable stream for the real Node server's output file responses.
function output(server,request) {
  return new Promise((resolve,reject)=>{
    const chunks=[];
    const response=new Writable({write(chunk,encoding,done){chunks.push(chunk);done();}});
    response.writeHead=(status,headers)=>Object.assign(response,{status,headers});
    response.on('error',reject).on('finish',()=>resolve(new Response(Buffer.concat(chunks),response)));
    server.emit('request',{method:'GET',url:new URL(request.url).pathname},response);
  });
}
let expected;
async function run(state,early,packs,empty=false) {
  if(empty) for(const key of objects.keys()) if(key.includes('/source-packets/')) objects.delete(key);
  const server=createSourceComputeServer({remotes:{[repositoryId]:remote},runtimeDigest});
  const container={
    running:false,start(){this.running=true;},async setInactivityTimeout(){},
    async exec([command]){return {output:()=>command==='sh'?{exitCode:0}:new Promise(()=>{})};},
    getTcpPort(){return {fetch:request=>{
      if(typeof request==='string') return dispatch(server,new Request(request));
      if(request.method==='PUT') uploads++;
      return request.method==='GET'?output(server,request):dispatch(server,request);
    }};}
  };
  const compute=new SourceCompute({container,storage:{async setAlarm(){},async getAlarm(){return null;}}},{
    SOURCE_RUNTIME_SHA256:runtimeDigest,SOURCE_REPOSITORY_ID:repositoryId,SOURCE_REPOSITORY_REMOTE:remote,
    SOURCE_RUNTIME:{async get(){if(startup) await wait(startup);return new Response('compiler fixture');}}
  });
  const repo={info:async()=>({id:repositoryId,remote}),createToken:async()=>({plaintext:'fixture',id:'fixture'}),revokeToken(){}};
  const outputs=new Map();
  const bucket={head:key=>outputs.has(key),async put(key,body,options) {
    const bytes=Buffer.from(await new Response(body).arrayBuffer());
    if(options) assert.equal(digest(bytes),options.sha256);
    outputs.set(key,bytes);
  }};
  const host=createCloudflareSourceHost({projectId,retained,bucket,compute,assetPacksEnabled:packs,
    runtimeDigest,artifacts:{get:()=>repo},name:'tiles',id:repositoryId,initialCommit:state.source.commit,
    previewOrigin:'https://preview.invalid',previewSecret:'z'.repeat(48),logSourcePerformance:false});
  const store={projectId,listBranches:()=>[{name:'main',headRevisionId:'base'}],getRevision:()=>({id:'base',state,completeness:'complete'})};
  const options={store,sql,transaction:fn=>fn(),...host};
  const opened=await createSourceWorkingCopies(options).open({branch:'main',fromRevisionId:'base',operationId:'open'},context);
  const tasks=[];
  const service=createSourceWorkingCopies({...options,waitUntil:p=>tasks.push(p),prewarm:early?host.prewarm:undefined});
  service.get(opened,context);
  assert.equal(tasks.length,Number(early));
  if(lead) await wait(lead);
  async function build(warm) {
    reads=uploads=0;
    const start=performance.now();
    // Match the existing just-in-time hint on unrendered draft previews.
    if(!early && !warm) tasks.push(host.prewarm());
    const result=await host.build({state,sourceCommit:state.source.commit,projectId,cacheOwner:'editor',draftPreview:true,deferValidation:true});
    const ms=performance.now()-start;
    assert.equal(result.status,'ready',JSON.stringify(result.diagnostics));
    expected??=result.outputId;
    assert.equal(result.outputId,expected);
    const h=result.profile.host;
    assert.equal(h.cachedAssets,warm?481:0);
    assert.equal(uploads,warm?0:94);
    assert.equal(reads,warm?0:empty?507:packs?94:481);
    assert.equal(h.packedAssets,packs&&!empty&&!warm?413:0);
    assert.equal(h.packetWrites,empty&&!warm?26:0);
    return {ms:Math.round(ms),reads,uploads,uploadMs:h.uploadMs,waitMs:h.computeWaitMs,compileMs:result.profile.elapsedMs};
  }
  try {
    const cold=await build(false),warm=await build(true);
    await Promise.all(tasks);
    return {cold,warm};
  } finally {await new Promise(resolve=>server.close(resolve));}
}
const median=values=>{
  const sorted=values.slice().sort((a,b)=>a-b);
  return (sorted[Math.floor((sorted.length-1)/2)]+sorted[Math.floor(sorted.length/2)])/2;
};
const dir=await mkdtemp(join(tmpdir(),'turnkey-cold-'));
const path=process.env.PATH;
try {
  const state=await fixture(dir);
  const start=performance.now(),seed=await prepackSourceInputs({state,retained});
  const seedMs=Math.round(performance.now()-start);
  assert.equal(seed.packetWrites,26);
  const modes={baseline:[false,false],early:[true,false],packed:[false,true],both:[true,true],firstFill:[true,true,true]};
  const rows=Object.fromEntries(Object.keys(modes).map(key=>[key,[]]));
  const order=Object.keys(modes);
  for(let i=0;i<samples;i++) {
    for(const key of order) rows[key].push(await run(state,...modes[key]));
    order.push(order.shift());
  }
  function summarize(items) {
    return Object.fromEntries(['cold','warm'].map(kind=>[kind,Object.fromEntries(
      Object.keys(items[0][kind]).map(key=>[key,median(items.map(item=>item[kind][key]))]))]));
  }
  const medians=Object.fromEntries(order.map(key=>[key,summarize(rows[key])]));
  console.log(JSON.stringify({samples,startup,read,lead,seedMs,seed,medians,rows},null,2));
} finally {
  process.env.PATH=path;
  db.close();
  await rm(dir,{recursive:true,force:true});
}
