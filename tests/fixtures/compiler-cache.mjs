// Small fixtures run the same Git, storage, compute and compiler paths as the
// benchmark. Only the number of vertices and simulated store delay change.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {delimiter,join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {digest,dispatch,remote,repositoryId,runtimeDigest} from './asset-transfer.mjs';

const optIn="export const turnkeyIncremental='retained-document-v1';";
const paint=value=>'export function editRetainedPart({document}) {document.materials[0].color='+value+';return document;}';
const roomId='kiln',levelId='workshop',projectId='ceramics';
const positions=Array.from({length:9000},(_,i)=>(1_000_001+10*((i*i+997*i)%900_000))/10_000_000).join(',')+',';
function mesh(id,blocks) {
  const template=JSON.stringify({
    geometries:[{uuid:'shape',type:'BufferGeometry',data:{attributes:{position:{itemSize:3,type:'Float32Array',array:[]}}}}],
    materials:[{uuid:'paint',type:'MeshBasicMaterial',color:0x956912}],
    object:{uuid:id,type:'Mesh',name:id,material:'paint',geometry:'shape'}
  });
  return Buffer.from(template.replace('[]','['+positions.repeat(blocks).slice(0,-1)+']'));
}

export async function compilerFixture({scale=1,delay=0,editPosition=false}={}) {
  const directory=await mkdtemp(join(tmpdir(),'turnkey-kiln-')),original=process.env.PATH;
  const git=(...args)=>execFileSync('git',['-c','core.hooksPath=/dev/null','-c','commit.gpgSign=false',
    '-c','user.name=Fixture','-c','user.email=test@example.invalid',...args],{cwd:directory,encoding:'utf8'}).trim();
  git('init','-qb','main');
  git('commit','--allow-empty','-qm','Capture');
  const baselineCommit=git('rev-parse','HEAD'),parts=[],meshes=[],inputs=new Map();
  for(const [id,n] of [['lining',3],['door',2],['frame',1]]) {
    const bytes=mesh(id,scale*n),assetRevision=digest(bytes);
    inputs.set(assetRevision,bytes);
    parts.push({kind:'mesh',id,path:id+'.mjs',baselineSha256:assetRevision});
    meshes.push({id,roomId,assetRevision,editableParameters:[]});
  }
  await writeFile(join(directory,'lining.mjs'),optIn+'const coat=Object.freeze({color:456});'+paint('coat.color'));
  await writeFile(join(directory,'frame.mjs'),optIn+paint(357));
  const executable=execFileSync('/bin/sh',['-c','command -v git'],{encoding:'utf8'}).trim();
  const local=pathToFileURL(join(directory,'.git')).href;
  await writeFile(join(directory,'git'),'#!/bin/sh\nexec "'+executable+'" -c protocol.allow=never -c protocol.file.allow=always -c "url.'+local+'.insteadOf='+remote+'" "$@"\n',{mode:0o755});
  process.env.PATH=directory+delimiter+original;
  const state={model:{schemaVersion:1,levels:[{id:levelId,name:'Workshop',elevationMm:0}],
    rooms:[{id:roomId,name:'Kiln',levelId,polygonMm:[[0,0],[4000,0],[4000,3000],[0,3000]]}],walls:[],openings:[],meshes},
    design:{instances:[]},importProvenance:{sourceBindings:{version:1,baselineCommit,parts}}};
  let draftVersion;
  async function edit(revision,{shared=false}={}) {
    const edit=editPosition ? 'export function editRetainedPart({document}) {'+
      'document.geometries[0].data.attributes.position.array[0]='+((revision+1)/100)+';return document;}' :
      paint(shared ? 'Math.abs(-'+(670+revision)+')' : 670+revision);
    await writeFile(join(directory,'door.mjs'),edit);
    git('add',...parts.map(p=>p.path));
    git('commit','-qm','Paint '+revision);
    state.source={commit:git('rev-parse','HEAD'),repositoryId};
    draftVersion=revision;
  }
  const servers=new Set();
  async function subject(root=new URL('../../',import.meta.url)) {
    const {createCloudflareSourceHost}=await import(new URL('server/source-cloudflare.mjs',root));
    const {createSourceComputeServer}=await import(new URL('server/source-compute-node.mjs',root));
    const objects=new Map();
    let server,requests;
    const compute={fetch(request){
      const path=new URL(request.url).pathname;
      if(path.endsWith('/parts')) requests++;
      return dispatch(server,request);
    }};
    const bucket={
      head:key=>objects.has(key)?{size:objects.get(key).length}:null,
      async get(key){
        if(delay) await wait(delay);
        const bytes=objects.get(key);
        return bytes && {size:bytes.length,body:new Response(bytes).body};
      },
      async put(key,body,options){
        const bytes=Buffer.from(await new Response(body).arrayBuffer());
        if(options) assert.equal(digest(bytes),options.sha256);
        if(delay) await wait(delay);
        objects.set(key,bytes);
      }
    };
    const retained={
      info:hash=>({byteLength:inputs.get(hash).length}),
      async verifiedHeads(hashes){return new Set(hashes);},
      async get(hash){if(delay) await wait(delay);const bytes=inputs.get(hash);return {body:new Response(bytes).body,byteLength:bytes.length};}
    };
    const repo={info:async()=>({id:repositoryId,remote}),createToken:async()=>({id:'fixture',plaintext:'fixture'}),revokeToken(){}};
    const host=createCloudflareSourceHost({projectId,artifacts:{get:()=>repo},name:'ceramics',id:repositoryId,
      initialCommit:baselineCommit,runtimeDigest,compute,bucket,retained,previewOrigin:'https://preview.invalid',
      previewSecret:'z'.repeat(48),logSourcePerformance:false});
    async function restart(policy=[digest('enabled')]) {
      if(server) {
        servers.delete(server);
        await new Promise(resolve=>server.close(resolve));
      }
      server=createSourceComputeServer({remotes:{[repositoryId]:remote},runtimeDigest,incrementalPolicy:policy});
      servers.add(server);
    }
    await restart();
    return {restart,objects,async build(mode='strict',overrides={}){
      requests=0;
      const draftPreview=mode==='fast';
      const started=performance.now();
      const result=await host.build({projectId,state,workingCopyId:'sample',draftVersion,sourceCommit:state.source.commit,
        cacheOwner:'operator',draftPreview,deferValidation:draftPreview,cleanBuild:mode==='clean',...overrides});
      const ms=performance.now()-started;
      assert.equal(result.status,'ready',JSON.stringify(result.diagnostics));
      assert.equal(!!result.strictValidated,!draftPreview);
      assert.equal(result.persistParts,undefined);
      return {...result,ms,requests};
    }};
  }
  return {subject,edit,async close(){
    process.env.PATH=original;
    await Promise.all([...servers].map(s=>new Promise(resolve=>s.close(resolve))));
    await rm(directory,{recursive:true,force:true,maxRetries:3});
  }};
}
