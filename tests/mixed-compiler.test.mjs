import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {delimiter,join} from 'node:path';
import {Readable} from 'node:stream';
import test from 'node:test';
import {pathToFileURL} from 'node:url';
import {BoxGeometry,BufferGeometry,Mesh} from 'three';
import {createSourceComputeServer} from 'turnkey/source-compute-node';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');

test('mixed compute builds isolate owners, bypass the cache for clean runs and preserve the full output',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'retained-studio-')),path=process.env.PATH;
  t.after(async()=>{process.env.PATH=path;await rm(directory,{recursive:true,force:true});});
  const git=(...args)=>execFileSync('git',['-c','core.hooksPath=/dev/null','-c','user.name=Fixture',
    '-c','user.email=test@example.invalid',...args],{cwd:directory,encoding:'utf8'}).trim();
  git('init','-qb','main');
  git('commit','--allow-empty','-qm','Imported studio');
  const baselineCommit=git('rev-parse','HEAD');
  await writeFile(join(directory,'stone.mjs'),`export const turnkeyIncremental='retained-document-v1';
    export function editRetainedPart({document}) {
      document.object.name='Stone';
      document.object.userData={turnkeyPlacement:{id:'stone',roomId:'gallery',support:'floor'}};
      return document;
    }`);
  await writeFile(join(directory,'tile.mjs'),`export function editRetainedPart({document,state}) {
    document.object.name=state.model.rooms[0].name;return document;}`);
  git('add','.');git('commit','-qm','Edit both parts');
  const commit=git('rev-parse','HEAD'),repositoryId='studio',remote='https://example.invalid/studio.git';
  // Keep the real pinned fetch, restricted to this local fixture.
  const executable=execFileSync('/bin/sh',['-c','command -v git'],{encoding:'utf8'}).trim();
  const local=pathToFileURL(join(directory,'.git')).href;
  await writeFile(join(directory,'git'),`#!/bin/sh
exec "${executable}" -c protocol.allow=never -c protocol.file.allow=always -c "url.${local}.insteadOf=${remote}" "$@"
`,{mode:0o755});
  process.env.PATH=directory+delimiter+path;
  const shape=new BufferGeometry().copy(new BoxGeometry(.4,.4,.4));
  const bytes=Buffer.from(JSON.stringify(new Mesh(shape).toJSON())),assetRevision=digest(bytes);
  const meshes=['stone','tile'].map(id=>({id,roomId:id==='stone'?'gallery':'annex',assetRevision,editableParameters:[]}));
  meshes[0].positionMm=[1500,1000,200];
  const parts=meshes.map(({id})=>({id,kind:'mesh',path:id+'.mjs',baselineSha256:assetRevision}));
  const state={source:{commit},model:{schemaVersion:1,levels:[{id:'loft',name:'Loft',elevationMm:0}],
    rooms:[{id:'gallery',name:'Gallery',levelId:'loft',polygonMm:[[0,0],[4000,0],[4000,3300],[0,3300]]},
      {id:'annex',name:'Annex',levelId:'loft',polygonMm:[[4000,0],[6000,0],[6000,3300],[4000,3300]]}],
    walls:[],openings:[],meshes},design:{instances:[]},importProvenance:{sourceBindings:{version:1,baselineCommit,parts}}};
  const runtimeDigest=digest('runtime');
  const server=createSourceComputeServer({remotes:{[repositoryId]:remote},runtimeDigest,incrementalPolicy:[digest('enabled')]});
  t.after(()=>server.close());
  // Drive Node's request handler in process, with no listening socket.
  const request=(url,data,method='POST')=>new Promise((resolve,reject)=>{
    const stream=Readable.from(data?[Buffer.isBuffer(data)?data:Buffer.from(JSON.stringify(data))]:[]);
    server.emit('request',Object.assign(stream,{url,method}),{writeHead(code){this.code=code;},
      end(body){if(this.code>=400) reject(Error(body));else resolve(JSON.parse(body));}});
  });
  const seeded=new Set();
  async function build(cacheOwner,options,status='ready') {
    const url='/jobs/'+randomUUID();
    const reuse=cacheOwner && !options.cleanBuild;
    const start=await request(url,{repositoryId,...(reuse?{cacheOwner,retainedAssets:[assetRevision],checkoutCommit:commit,runtimeDigest}:{})});
    try {
      assert.deepEqual(start.missingAssets,reuse ? (seeded.has(cacheOwner)?[]:[assetRevision]) : undefined);
      const source={repositoryId,remote,commit,cacheOwner},upload=()=>request(url+'/assets/'+assetRevision,bytes,'PUT');
      const parallel=reuse && start.missingAssets.length;
      if(parallel) {
        assert.equal(start.checkoutCommit,commit);
        assert.equal(start.runtimeDigest,runtimeDigest);
        const checkout=(changes={})=>request(url+'/checkout',{...source,token:'test',runtimeDigest,...changes});
        for(const changes of [{commit:baselineCommit},{cacheOwner:digest('outsider')},{runtimeDigest:digest('old')},{remote:remote+'/other'}])
          await assert.rejects(checkout(changes),/Invalid checkout binding/);
        const [receipt]=await Promise.all([checkout(),upload()]);
        assert.deepEqual(receipt,{id:start.id,commit,runtimeDigest});
        await assert.rejects(checkout(),/Invalid checkout binding/);
        for(const changes of [{commit:baselineCommit},{cacheOwner:digest('outsider')},{prepared:false},{token:'unexpected'}])
          await assert.rejects(request(url+'/build',{...source,prepared:true,...changes}),/Invalid job binding/);
      } else if(!reuse) await upload();
      if(reuse) seeded.add(cacheOwner);
      const result=await request(url+'/build',{...source,...(parallel?{prepared:true}:{token:'test'}),state,...options});
      assert.equal(result.status,status,JSON.stringify(result.diagnostics));
      return result;
    } finally {await request(url,null,'DELETE');}
  }
  async function run(cacheOwner,cleanBuild=false,options={}) {
    const result=await build(cacheOwner,{...options,cleanBuild});
    assert.equal(result.strictValidated,true);
    assert.equal(result.draftRoomId,undefined);
    const {geometry,incremental}=result.profile;
    assert.equal(incremental.eligible,1);
    assert.equal(geometry.preparedHits,incremental.reused);
    assert.equal(geometry.output.blobs,2);
    assert.ok(geometry.output.sceneBytes>0);
    assert.equal(geometry.house.bytes,geometry.output.bytes);
    assert.equal(geometry.rooms.gallery.blobs,1);
    assert.equal(geometry.rooms.gallery.bytes+geometry.rooms.annex.bytes,geometry.house.bytes);
    // Both source entries use the same verified input. Even a clean build
    // decodes it once, and the ordinary builder always runs.
    assert.equal(geometry.originalParseBytes,bytes.length);
    assert.equal(geometry.assemblyParseBytes,0);
    if(incremental.reused) {
      assert.ok(geometry.preparedBytes>0);
      assert.ok(geometry.analysisHits>0);
    } else assert.equal(geometry.analysisHits,0);
    return [result.outputId,incremental.reused];
  }
  const a=digest('editor'),b=digest('other');
  const render=(cacheOwner,outputId)=>request('/render',{repositoryId,runtimeDigest,cacheOwner,outputId});
  // A hit proceeds to capture with no job or Git token. Stop at the browser
  // boundary so this integration test needs no installed Chromium.
  const {chromium}=await import('playwright-core');
  const launch=t.mock.method(chromium,'launch',async()=>{throw Error('Fixture reached capture');});
  const scope={draftRoomId:'gallery',view:{roomId:'gallery'}};
  const draft=await build(a,{...scope,draftPreview:true});
  assert.equal(draft.draftRoomId,'gallery');
  assert.equal(draft.draftPreview,true);
  assert.equal(draft.strictValidated,undefined);
  assert.deepEqual(Object.keys(draft.roomFingerprints),['gallery']);
  assert.deepEqual(Object.keys(draft.profile.geometry.rooms),['gallery']);
  assert.equal(Object.keys(draft.manifest.files).filter(path=>path.startsWith('blobs/')).length,1);
  const repeat=await build(a,{...scope,draftPreview:true});
  assert.equal(repeat.outputId,draft.outputId);
  assert.equal(repeat.profile.geometry.preparedHits,1);
  assert.equal(repeat.strictValidated,undefined);
  assert.equal((await render(b,draft.outputId)).status,'missing');
  await assert.rejects(render(a,draft.outputId),/Fixture reached capture/);
  const [output,reused]=await run(a);
  assert.notEqual(draft.outputId,output);
  assert.equal(reused,0,'A partial draft must not populate the strict cache');
  assert.deepEqual(await run(a,false,scope),[output,1]);
  assert.deepEqual(await run(a,true,{...scope,draftPreview:true}),[output,0]);
  assert.deepEqual(await run(a),[output,1]);
  assert.deepEqual(await run(a,true),[output,0]);
  assert.deepEqual(await run(b,true,{draftPreview:true}),[output,0]);
  assert.deepEqual(await render(b,output),{status:'missing',runtimeDigest,outputId:output});
  assert.equal(launch.mock.callCount(),1);
  assert.deepEqual(await run(b),[output,0]);
  assert.deepEqual(await run(b),[output,1]);
  assert.deepEqual(await run(),[output,0]);

  // Only completed draft jobs publish the isolated part. A failed optional
  // capture, a clean run and a strict build must never seed its draft hits.
  const editor=digest('draft-editor'),house={draftPreview:true};
  meshes[0].positionMm[2]=900;
  await build(editor,{...house,view:{includeStill:true}},'failed');
  const first=await build(editor,house),second=await build(editor,house);
  assert.equal(first.profile.geometry.preparedHits,0);
  assert.equal(second.profile.geometry.preparedHits,1);
  assert.equal(second.profile.geometry.analysisHits,0);
  assert.equal(second.outputId,first.outputId);
  assert.equal(second.strictValidated,undefined);
  assert.equal(second.diagnostics[0].kind,'floor_contact');
  const clean=await build(editor,{...house,cleanBuild:true});
  assert.equal(clean.outputId,first.outputId);
  assert.equal(clean.profile.geometry.preparedHits,0);
  const rejected=await build(editor,{},'failed');
  assert.equal(rejected.profile.incremental.reused,0);
  meshes[0].positionMm[2]=200;
  assert.deepEqual(await run(editor),[output,0]);
});
