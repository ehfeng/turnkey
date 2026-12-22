// node tests/benchmarks/geometry.mjs [baseline checkout with dependencies]
// Alternate which build goes first and check identical output on every run.
// No project files, browser, or external services are needed.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {cpus,tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {BufferGeometry,Mesh,SphereGeometry} from 'three';
import {digest} from '../../server/authoring-scene.mjs';

async function target(root) {
  const load=file=>import(pathToFileURL(join(root,file)));
  const {validatePendingPlacements}=await load('server/retained-placements.mjs');
  const {placementRelationships}=await load('shared/placement-geometry.mjs');
  const {roomToLevel}=await load('shared/project-model.mjs');
  const {compileSourceInWorker}=await load('server/authoring-local.mjs');
  return {validatePendingPlacements,placementRelationships,roomToLevel,compileSourceInWorker};
}
const current=await target(fileURLToPath(new URL('../../',import.meta.url)));
const targets=process.argv[2] ? [await target(resolve(process.argv[2])),current] : [current];
const results={cpu:cpus()[0].model,node:process.version};
function median(values) {
  return Number(values.sort((a,b)=>a-b)[Math.floor(values.length/2)].toFixed(3));
}
async function measure(name,warmup,count,run) {
  const samples=targets.map(()=>[]);
  for(let i=0;i<warmup+count;i++) {
    const order=i%2 ? targets.toReversed() : targets;
    for(const version of order) {
      const row=await run(version,i);
      if(i>=warmup) samples[targets.indexOf(version)].push(row);
    }
  }
  const totals=samples.map(rows=>Object.fromEntries(Object.keys(rows[0]).map(key=>[key,median(rows.map(row=>row[key]))])));
  results[name]=targets.length===1 ? totals[0] : {before:totals[0],after:totals[1]};
}
function time(run) {
  const cpu=process.threadCpuUsage?.();
  const start=performance.now();
  run();
  const medianMs=performance.now()-start;
  if(!cpu) return {medianMs};
  const {user,system}=process.threadCpuUsage(cpu);
  return {medianMs,threadCpuMs:(user+system)/1000};
}

const geometry=new BufferGeometry().copy(new SphereGeometry(.3,384,192));
const mesh=new Mesh(geometry);
mesh.userData.itemId='spindle';
mesh.position.set(1.223,2.445,3.12);
mesh.rotation.set(.21,.4,-.12);
mesh.updateMatrixWorld(true);
const retained={document:mesh.toJSON(),pendingPlacements:[{itemId:'spindle'}]};
const edited=structuredClone(retained.document);
edited.materials[0].color=0x12c4dc;
await measure('retained '+geometry.index.count/3+' triangles',5,15,
  version=>time(()=>version.validatePendingPlacements(retained,edited)));

const levelId='terrace';
for(const n of [100,1000,2000]) {
  const roomId='gallery',side=Math.ceil(Math.sqrt(n)),size=side*1000;
  const instances=Array.from({length:n},(_,i)=>({id:'seat-'+i,roomId,assetRevision:'chair',
    xMm:500+(i%side)*1000,yMm:500+Math.floor(i/side)*1000,zMm:0,yawDeg:(i%4)*15}));
  const input={design:{instances},requireEnvelopes:true,walls:new Map(),openings:new Map(),
    rooms:new Map([[roomId,{id:roomId,levelId,polygonMm:[[0,0],[size,0],[size,size],[0,size]]}]]),
    assets:new Map([['chair',{placementEnvelope:{support:'floor',minMm:[-250,-250,0],maxMm:[250,250,820]}}]])};
  const check=version=>version.placementRelationships({...input,roomToLevel:version.roomToLevel});
  await measure('placements '+n,5,15,(version,i)=>{
    instances[0].xMm=500+i;
    return time(()=>assert.equal(check(version).length,0));
  });
  if(n===1000) {
    for(let i=0;i<=side;i++) {
      const id='partition-'+i;
      input.walls.set(id,{id,levelId,roomIds:[roomId],startMm:[0,i*1000],endMm:[size,i*1000],
        thicknessMm:100,heightMm:2800});
    }
    await measure('placements 1000 with walls',5,15,version=>time(()=>assert.equal(check(version).length,0)));
  }
  // Also compare ordered diagnostics with real intersections, outside the timing.
  for(let i=1;i<n;i+=9) {
    instances[i].xMm=instances[i-1].xMm+250;
    instances[i].yMm=instances[i-1].yMm;
  }
  if(input.walls.size) instances[0].yMm=0;
  const issues=check(current);
  assert.ok(issues.length);
  assert.deepEqual(issues,check(targets[0]));
}

async function preview(name,inputs) {
  let fingerprint;
  await measure(name,1,7,async({compileSourceInWorker})=>{
    const {state,blobs,strictValidated,profile,roomFingerprints,sharedFingerprint}=await compileSourceInWorker(inputs);
    assert.ok(strictValidated);
    for(const [id,bytes] of blobs) assert.equal(digest(bytes),id);
    const sum=digest(JSON.stringify([state,[...blobs.keys()],roomFingerprints,sharedFingerprint]));
    fingerprint??=sum;
    assert.equal(sum,fingerprint);
    return {medianMs:profile.elapsedMs,
      ...(profile.metrics.workerCpuMs!==undefined ? {threadCpuMs:profile.metrics.workerCpuMs} : {}),
      serializeInputsMs:profile.runtimeTimings.find(e=>e.stage==='Serialize builder inputs' && e.status==='completed').elapsedMs,
      serializeOutputMs:profile.runtimeTimings.find(e=>e.stage==='Serialize builder output' && e.status==='completed').elapsedMs,
      normalizeMs:profile.geometry.normalizeMs,assemblyParseBytes:profile.geometry.assemblyParseBytes,
      blobBytes:profile.geometry.output.bytes};
  });
  results[name].fingerprint=fingerprint;
}

const dir=mkdtempSync(join(tmpdir(),'turnkey-geometry-'));
try {
  const git=(...args)=>execFileSync('git',['-c','core.hooksPath=/dev/null','-c','commit.gpgSign=false',
    '-c','user.name=Fixture','-c','user.email=fixture@example.test',...args],{cwd:dir,encoding:'utf8'}).trim();
  git('init','-qb','main');
  git('commit','--allow-empty','-qm','Empty gallery');
  const baselineCommit=git('rev-parse','HEAD');
  const rooms=Array.from({length:8},(_,i)=>({id:'annex-'+i,name:'Annex '+i,levelId,
    polygonMm:[[i*5000,0],[i*5000+4800,0],[i*5000+4800,4500],[i*5000,4500]]}));
  const state={model:{schemaVersion:1,levels:[{id:levelId,name:'Terrace',elevationMm:0}],rooms,walls:[],openings:[]},
    design:{schemaVersion:1,geometryRevision:'fixture',instances:[]}};
  const path=id=>'rooms/'+id+'/model/build.mjs';
  for(const {id} of rooms) {
    const file=join(dir,path(id));
    mkdirSync(dirname(file),{recursive:true});
    writeFileSync(file,`export function buildRoom({THREE}) {
      const root=new THREE.Group(), material=new THREE.MeshStandardMaterial();
      root.name='${id}';
      for(let i=0;i<12;i++) {
        const mesh=new THREE.Mesh(new THREE.SphereGeometry(.12,24,16),material);
        mesh.position.set(.2+.4*(i%10),.2,-.2-.4*Math.floor(i/10));
        root.add(mesh);
      }
      return root;
    }
    export function editRetainedPart({document}) {return document;}`);
  }
  git('add','rooms');
  git('commit','-qm','Gallery builders');
  const inputs={repositoryPath:join(dir,'.git'),sourceCommit:git('rev-parse','HEAD'),blobRoot:dir,state,draftPreview:true};
  await preview('eight rooms',inputs);
  const part=new Mesh(new BufferGeometry().copy(new SphereGeometry(.12,96,48)));
  // Fix resource IDs so the retained hashes agree across processes.
  part.uuid='spindle';part.geometry.uuid='shape';part.material.uuid='finish';
  const bytes=Buffer.from(JSON.stringify(part.toJSON())),hash=digest(bytes);
  writeFileSync(join(dir,hash),bytes);
  state.model.meshes=rooms.map(({id})=>({id:'fixture-'+id,roomId:id,assetRevision:hash,editableParameters:[]}));
  state.importProvenance={sourceBindings:{version:1,baselineCommit,parts:state.model.meshes.map(({id,roomId})=>
    ({id,kind:'mesh',path:path(roomId),baselineSha256:hash}))}};
  await preview('eight retained parts',inputs);
} finally {
  rmSync(dir,{recursive:true,force:true});
}
console.log(JSON.stringify(results,null,2));
