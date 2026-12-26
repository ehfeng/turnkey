// node tests/benchmarks/preview-reuse.mjs [previous checkout with dependencies]
// Passing a checkout compares actual compiler workers and generated outputs.
// Otherwise compare both cache policies in process with in-memory inputs.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {join,resolve} from 'node:path';
import {compileSourceScene,digest} from '../../server/authoring-scene.mjs';
import {createPartCache,openPartCache} from '../../server/source-part-cache.mjs';
import {inspectRetainedUnit} from '../../server/source-part-plan.mjs';

const samples=4;
const smallCount=50,largeSizes=[21_630_000,12_500_000,10_680_000],sharedCount=51;
const sizes=[
  ...Array(smallCount).fill(37_000),...largeSizes,
  ...Array(sharedCount).fill(Math.round(4_600_000/sharedCount))
];
const inventory=[...sizes,...Array(337).fill(51_820)];
const runtimeDigest=digest('preview benchmark runtime');
const scope=JSON.stringify(['workshop',runtimeDigest,'editor']);

// Each document contains one non-indexed mesh with complete triangles.
// Fixed-width decimal coordinates keep the byte distribution repeatable.
const coordinates=Array.from({length:9000},(_,i)=>
  (1_000_001+10*((i*i+997*i)%900_000))/10_000_000).join(',')+',';
function meshBytes(id,target) {
  const data={attributes:{position:{itemSize:3,type:'Float32Array',array:[]}}};
  const template=JSON.stringify({
    geometries:[{uuid:'shape',type:'BufferGeometry',data}],
    materials:[{uuid:'paint',type:'MeshBasicMaterial',color:0x956912}],
    object:{uuid:id,type:'Mesh',name:id,material:'paint',geometry:'shape'}
  });
  const length=90*Math.floor((target-template.length)/90)-1;
  const values=coordinates.repeat(Math.ceil(length/coordinates.length)).slice(0,length);
  return Buffer.from(template.replace('[]','['+values+']'));
}

function fixture() {
  const assets=new Map(),files=new Map(),parts=[],meshes=[];
  const roomId='loft',levelId='workshop',baselineCommit='1'.repeat(40);
  const builder=color=>Buffer.from(`export function editRetainedPart({document}) {
    document.materials[0].color=${color};
    return document;
  }`);
  for(const [index,size] of inventory.entries()) {
    const id='panel-'+index,path='parts/'+id+'.mjs';
    const bytes=meshBytes(id,size),hash=digest(bytes);
    assets.set(hash,bytes);
    meshes.push({id,assetRevision:hash,roomId,editableParameters:[]});
    if(index<sizes.length) {
      // The largest builder clones and rebinds a material. Fresh UUIDs
      // must normalize to identical bytes in shared and isolated runs.
      files.set(path,index===smallCount ? Buffer.from(`export function editRetainedPart({document,THREE}) {
        const paint={...document.materials[0],uuid:THREE.MathUtils.generateUUID(),color:0x654321};
        document.materials[0]=paint;
        document.object.material=paint.uuid;
        return document;
      }`) : builder(0x654321+index));
      parts.push({id,path,kind:'mesh',baselineSha256:hash});
    }
  }
  const state={model:{schemaVersion:1,levels:[{id:levelId,name:'Workshop',elevationMm:0}],
    rooms:[{id:roomId,name:'Loft',levelId,polygonMm:[[0,0],[4000,0],[4000,3000],[0,3000]]}],
    walls:[],openings:[],meshes},design:{instances:[]},
    importProvenance:{sourceBindings:{version:1,baselineCommit,parts}}};
  const read=path=>files.get(path);
  const policy=parts.slice(0,smallCount+largeSizes.length).map(({path})=>
    inspectRetainedUnit({job:{path,method:'editRetainedPart'},read}).sourceDigest);
  return {
    policy,assets,files,
    inputs:{state,read,readAsset:hash=>assets.get(hash),runtimeDigest,changedPathsSince:()=>[...files.keys()]},
    edit(revision) {
      // The edit belongs to the shared group in both policies. No other
      // builder, input or cache key changes between successive revisions.
      state.source={commit:digest('revision '+revision).slice(0,40)};
      files.set(parts.at(-1).path,builder(0x123456+revision));
    }
  };
}

const {policy,inputs,edit,files,assets}=fixture();
const previousCheckout=process.argv[2];
const current=fileURLToPath(new URL('../../',import.meta.url));

async function target(extra) {
  const incrementalPolicy=policy.slice(0,smallCount+extra);
  if(!previousCheckout) return {extra,incrementalPolicy,cache:createPartCache()};
  const root=extra?current:resolve(previousCheckout);
  const load=name=>import(pathToFileURL(join(root,'server',name+'.mjs')));
  const {compileSourceInWorker}=await load('authoring-local');
  const {sourcePreviewOutput}=await load('authoring-output');
  const cache=(await load('source-part-cache')).createPartCache();
  return {extra,incrementalPolicy,cache,compileSourceInWorker,sourcePreviewOutput};
}

async function checkout(root) {
  const source=join(root,'source'),blobRoot=join(root,'blobs');
  const git=(...args)=>execFileSync('git',['-c','core.hooksPath=/dev/null','-c','commit.gpgSign=false',
    '-c','user.name=Fixture','-c','user.email=fixture@example.test',...args],{cwd:source,encoding:'utf8'}).trim();
  await mkdir(join(source,'parts'),{recursive:true});
  await mkdir(blobRoot);
  for(const [key,bytes] of assets) await writeFile(join(blobRoot,key),bytes);
  assets.clear();
  git('init','-qb','main');
  git('commit','--allow-empty','-qm','Capture');
  const {state}=inputs;
  state.importProvenance.sourceBindings.baselineCommit=git('rev-parse','HEAD');
  return async revision=>{
    edit(revision);
    for(const [path,bytes] of files) await writeFile(join(source,path),bytes);
    git('add','parts');
    git('commit','-qm','Material '+revision);
    const sourceCommit=git('rev-parse','HEAD');
    state.source={commit:sourceCommit};
    return {state,sourceCommit,repositoryPath:join(source,'.git'),blobRoot,runtimeDigest};
  };
}

async function direct(request) {
  const partCache=openPartCache(structuredClone(request.partCache));
  const profile={serializeOutputMs:0};
  function onProfile(event) {
    if(event.type==='geometry') profile.geometry=event.summary;
    if(event.type==='incremental') profile.incremental=event;
    if(event.stage==='Serialize builder output' && event.status==='completed') profile.serializeOutputMs+=event.elapsedMs;
  }
  const result=await compileSourceScene({...request,partCache,onProfile});
  return {...result,profile,partCacheUpdates:partCache.updates()};
}

const policies=await Promise.all([target(0),target(largeSizes.length)]);
const root=await mkdtemp(join(tmpdir(),'turnkey-preview-benchmark-'));
async function compile({cache,incrementalPolicy,compileSourceInWorker,sourcePreviewOutput},source,draft,receipts=false) {
  const directory=await mkdtemp(join(root,'build-'));
  let peakRss=0;
  const monitor=compileSourceInWorker && setInterval(()=>{peakRss=Math.max(peakRss,process.memoryUsage.rss());},10);
  try {
    const start=performance.now();
    const snapshot=cache.snapshot(scope,directory,undefined,draft);
    if(!compileSourceInWorker && draft && !receipts) snapshot.analysis.clear();
    const compiled=await (compileSourceInWorker??direct)({...source,incrementalPolicy,partCache:snapshot,
      draftPreview:draft,deferValidation:draft});
    const built=performance.now();
    const {blobs,profile,partCacheUpdates,...scene}=compiled;
    const {geometry,incremental}=profile;
    const metrics={};
    if(sourcePreviewOutput) {
      const {files,outputId}=await sourcePreviewOutput(compiled);
      scene.outputId=outputId;
      const generated=performance.now();
      await mkdir(join(directory,'blobs'));
      const entries=files.entries();
      await Promise.all(Array.from({length:4},async()=>{
        for(const [path,bytes] of entries) await writeFile(join(directory,path),bytes);
      }));
      metrics.compileMs=Math.round(built-start);
      metrics.generateMs=Math.round(generated-built);
      metrics.writeMs=Math.round(performance.now()-generated);
      metrics.peakProcessRssMiB=Math.round(peakRss/1048576);
      metrics.finalWorkerHeapMiB=Math.round(profile.metrics.workerHeapUsedBytes/1048576);
      if(profile.metrics.workerCpuMs!==undefined) metrics.workerCpuMs=profile.metrics.workerCpuMs;
    } else metrics.serializeOutputMs=profile.serializeOutputMs;
    await cache.promote(scope,snapshot,partCacheUpdates,scene.strictValidated);
    const elapsedMs=Math.round(performance.now()-start);

    // Check every returned byte outside the timed region. A digest list
    // stands in for the large buffers when comparing full results.
    assert.equal(scene.strictValidated,!draft);
    assert.equal(blobs.size,inventory.length);
    for(const [hash,bytes] of blobs) assert.equal(digest(bytes),hash);
    assert.equal(incremental.eligible,incrementalPolicy.length);
    assert.equal(incremental.reused,draft?incrementalPolicy.length:0);
    assert.equal(incremental.rebuilt,sizes.length-incremental.reused);
    if(draft) assert.equal(geometry.analysisHits,receipts?inventory.length-1:0);
    const {analysisHits,assemblyParseBytes,assemblyParseMs,normalizeMs,preparedHits,preparedBytes}=geometry;
    return {scene,hashes:[...blobs.keys()],output:geometry.output,
      metrics:{elapsedMs,...metrics,normalizeMs,assemblyParseMs,assemblyParseBytes,preparedHits,preparedBytes,analysisHits}};
  } finally {
    clearInterval(monitor);
    await rm(directory,{recursive:true,force:true});
  }
}

function median(values) {
  const sorted=values.toSorted((a,b)=>a-b),middle=Math.floor(values.length/2);
  return (sorted[middle]+sorted[values.length-1-middle])/2;
}

try {
  const initialization=[];
  let previous;
  const prepare=previousCheckout ? await checkout(root) : revision=>{edit(revision);return inputs;};
  const seed=await prepare(0);
  for(const variant of policies) {
    const {scene,hashes,metrics}=await compile(variant,seed,false);
    if(previous) assert.deepEqual({scene,hashes},previous);
    previous={scene,hashes};
    initialization.push({extra:variant.extra,...metrics});
  }
  const cases=policies.flatMap(variant=>{
    const settings=previousCheckout ? [variant.extra>0] : [false,true];
    return settings.map(receipts=>({variant,receipts,runs:[]}));
  });
  let output;
  for(let revision=1;revision<=samples;revision++) {
    const source=await prepare(revision);
    let expected;
    // Rotate order so every configuration runs first equally often. Only the two
    // strict seed builds write new entries because every eligible job hits.
    for(let i=0;i<cases.length;i++) {
      const {variant,receipts,runs}=cases[(revision-1+i)%cases.length];
      const result=await compile(variant,source,true,receipts);
      const {scene,hashes,metrics}=result;
      if(expected) assert.deepEqual({scene,hashes},expected);
      else {
        expected={scene,hashes};
        output=result.output;
        const before=previous.scene.state.model.meshes;
        const changed=scene.state.model.meshes.filter((mesh,j)=>mesh.assetRevision!==before[j].assetRevision);
        assert.deepEqual(changed.map(mesh=>mesh.id),[before[sizes.length-1].id]);
      }
      runs.push(metrics);
    }
    previous=expected;
  }
  const warm=cases.map(({variant,receipts,runs})=>({
    extra:variant.extra,receipts,elapsedMs:runs.map(r=>r.elapsedMs),
    medians:Object.fromEntries(Object.keys(runs[0]).map(key=>[key,median(runs.map(row=>row[key]))]))
  }));
  console.log(JSON.stringify({node:process.version,platform:process.platform,arch:process.arch,samples,previousCheckout,output,initialization,warm},null,2));
} finally {
  await Promise.all(policies.map(({cache})=>cache.close()));
  await rm(root,{recursive:true,force:true});
}
