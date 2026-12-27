import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,readdir,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable,Writable} from 'node:stream';

export const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
export const runtimeDigest=digest('fixture runtime');
export const repositoryId='gallery';
export const remote='https://example.invalid/gallery.git';

// Exercise the real private container handlers in process, without a socket.
export function dispatch(server,request) {
  return new Promise((resolve,reject)=>{
    const stream=request.body ? Readable.fromWeb(request.body) : Readable.from([]);
    const chunks=[];
    const response=new Writable({write(chunk,encoding,done){chunks.push(chunk);done();}});
    response.writeHead=(status,headers)=>Object.assign(response,{status,headers});
    response.on('error',reject).on('finish',()=>resolve(new Response(Buffer.concat(chunks),response)));
    server.emit('request',Object.assign(stream,{url:new URL(request.url).pathname,method:request.method}),response);
  });
}

// A fresh private temp root lets us inspect exactly what reached the compiler.
// Run transfers sequentially in a process dedicated to this fixture.
export async function transferFixture(createCloudflareSourceHost,createSourceComputeServer) {
  const prior=process.env.TMPDIR;
  const directory=await mkdtemp(join(tmpdir(),'turnkey-transfer-'));
  process.env.TMPDIR=directory;
  const server=createSourceComputeServer({remotes:{[repositoryId]:remote},runtimeDigest});
  const blobs=new Map(),projectId='gallery-model';
  let counts;
  const retained={
    info:hash=>blobs.has(hash) && {byteLength:blobs.get(hash).length},
    async get(hash,{headOnly=false}={}) {
      const data=blobs.get(hash);
      if(!data) return null;
      if(headOnly) {counts.heads++;return {byteLength:data.length};}
      counts.reads++;
      counts.bytes+=data.length;
      return {body:new Response(data).body,byteLength:data.length};
    }
  };
  const compute={async fetch(request) {
    if(request.method==='PUT') counts.uploads++;
    return dispatch(server,request);
  }};
  // Stop exactly where the host would acquire a Git token, after every upload.
  const transferred=Error('Input transfer complete');
  const repo={info:async()=>({id:repositoryId,remote})};
  const options={projectId,artifacts:{get:async()=>repo},name:'model',id:repositoryId,initialCommit:'a'.repeat(40),
    runtimeDigest,compute,bucket:{put(){}},retained,previewOrigin:'https://preview.invalid',previewSecret:'z'.repeat(48)};
  async function transfer(hashes,overrides={},hostOptions={}) {
    counts={reads:0,heads:0,uploads:0,bytes:0};
    const host=createCloudflareSourceHost({...options,logSourcePerformance:false,...hostOptions});
    const state={model:{meshes:hashes.map((assetRevision,i)=>({id:'piece-'+i,assetRevision,roomId:'atrium'}))}};
    repo.createToken=async()=>{
      counts.ms=performance.now()-started;
      const expected=[...new Set(hashes)].filter(hash=>blobs.has(hash)).sort();
      assert.deepEqual(await inventory(),expected);
      throw transferred;
    };
    const started=performance.now();
    await assert.rejects(host.build({projectId,state,cacheOwner:'member',...overrides}),error=>error===transferred);
    return counts;
  }
  async function inventory() {
    const jobs=(await readdir(directory)).filter(name=>name.startsWith('turnkey-build-'));
    assert.equal(jobs.length,1);
    const root=join(directory,jobs[0],'blobs');
    const hashes=(await readdir(root)).sort();
    for(const hash of hashes) assert.equal(digest(await readFile(join(root,hash))),hash);
    return hashes;
  }
  return {blobs,options,transfer,server,directory,async close() {
    if(prior===undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR=prior;
    await new Promise(resolve=>server.close(()=>resolve()));
    await rm(directory,{recursive:true,force:true,maxRetries:3});
  }};
}
