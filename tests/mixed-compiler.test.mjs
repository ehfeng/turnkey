import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {delimiter,join} from 'node:path';
import {Readable} from 'node:stream';
import test from 'node:test';
import {pathToFileURL} from 'node:url';
import {Group} from 'three';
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
    export function editRetainedPart({document}) {document.object.name='Stone';return document;}`);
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
  const bytes=Buffer.from(JSON.stringify(new Group().toJSON())),assetRevision=digest(bytes);
  const meshes=['stone','tile'].map(id=>({id,roomId:'gallery',assetRevision,editableParameters:[]}));
  const parts=meshes.map(({id})=>({id,kind:'mesh',path:id+'.mjs',baselineSha256:assetRevision}));
  const state={source:{commit},model:{schemaVersion:1,levels:[{id:'loft',name:'Loft',elevationMm:0}],
    rooms:[{id:'gallery',name:'Gallery',levelId:'loft',polygonMm:[[0,0],[4000,0],[4000,3300],[0,3300]]}],
    walls:[],openings:[],meshes},design:{instances:[]},importProvenance:{sourceBindings:{version:1,baselineCommit,parts}}};
  const server=createSourceComputeServer({remotes:{[repositoryId]:remote},runtimeDigest:digest('runtime'),incrementalPolicy:[digest('enabled')]});
  t.after(()=>server.close());
  // Drive Node's request handler in process, with no listening socket.
  const request=(url,data,method='POST')=>new Promise((resolve,reject)=>{
    const stream=Readable.from(data?[Buffer.isBuffer(data)?data:Buffer.from(JSON.stringify(data))]:[]);
    server.emit('request',Object.assign(stream,{url,method}),{writeHead(code){this.code=code;},
      end(body){if(this.code>=400) reject(Error(body));else resolve(JSON.parse(body));}});
  });
  async function run(cacheOwner,cleanBuild=false) {
    const url='/jobs/'+randomUUID();
    await request(url,{repositoryId});
    try {
      await request(url+'/assets/'+assetRevision,bytes,'PUT');
      const result=await request(url+'/build',{repositoryId,remote,token:'test',commit,state,cacheOwner,cleanBuild});
      assert.equal(result.strictValidated,true,JSON.stringify(result.diagnostics));
      assert.equal(result.profile.incremental.eligible,1);
      const {geometry,incremental}=result.profile;
      assert.equal(geometry.preparedHits,incremental.reused);
      assert.equal(geometry.output.blobs,2);
      assert.ok(geometry.output.sceneBytes>0);
      assert.equal(geometry.house.bytes,geometry.output.bytes);
      assert.deepEqual(geometry.rooms.gallery,geometry.house);
      assert.equal(geometry.originalParseBytes,bytes.length*(2-incremental.reused));
      if(incremental.reused) {
        assert.ok(geometry.preparedBytes>0);
        assert.equal(geometry.assemblyParseBytes,0);
        assert.ok(geometry.analysisHits>0);
      } else assert.equal(geometry.analysisHits,0);
      return [result.outputId,result.profile.incremental.reused];
    } finally {await request(url,null,'DELETE');}
  }
  const a=digest('editor'),b=digest('other');
  const [output,reused]=await run(a);
  assert.equal(reused,0);
  assert.deepEqual(await run(a),[output,1]);
  assert.deepEqual(await run(a,true),[output,0]);
  assert.deepEqual(await run(b,true),[output,0]);
  assert.deepEqual(await run(b),[output,0]);
  assert.deepEqual(await run(b),[output,1]);
  assert.deepEqual(await run(),[output,0]);
});
