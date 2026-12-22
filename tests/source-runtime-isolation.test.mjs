import test from 'node:test';
import assert from 'node:assert/strict';
import { runSourceBuilders } from '../server/authoring-runtime.mjs';
import { compileSourceScene,digest } from '../server/authoring-scene.mjs';

const path='workshop/part.mjs';
const boundary={kind:'source_incremental_boundary'};
const part=(id='rack')=>({path,method:'editRetainedPart',retained:{kind:'mesh',id,document:{object:{name:id}}}});
function run(source,options={}) {
  return runSourceBuilders({
    jobs:[part()],isolation:{allowedPaths:new Set([path])},
    read:name=>name===path?Buffer.from(source):null,...options
  });
}

test('isolated jobs have separate guest and module globals, with a deterministic sequence per part',async()=>{
  const source=`
    let n=0;
    const first=Math.random();
    export function editRetainedPart({document}) {
      document.object.values=[++n,globalThis.count=(globalThis.count??0)+1,first,Math.random()];
      return document;
    }`;
  const [one]=await run(source);
  const [other]=await run(source,{jobs:[part('shelf')]});
  const [repeat]=await run(source);
  assert.deepEqual(one,repeat);
  assert.deepEqual(one.object.values.slice(0,2),[1,1]);
  assert.notDeepEqual(one.object.values,other.object.values);
  const shared=await run(source,{isolation:undefined,state:{},jobs:[part(),part('shelf')]});
  assert.deepEqual(shared[1].object.values.slice(0,2),[2,2]);
});

test('ambient and state access invalidate isolation even when a builder catches the error',async()=>{
  for(const access of [
    'options.state?.model','Date.now()','new Date()','performance.now()','crypto.randomUUID()',
    'new WeakRef({})','new FinalizationRegistry(()=>{})','setTimeout(()=>{},0)','fetch("unused")'
  ]) {
    await assert.rejects(run(`
      export function editRetainedPart(options) {
        try { ${access}; } catch {}
        return options.document;
      }`),boundary,access);
  }
  await assert.rejects(run(`
    try { Date.now(); } catch {}
    export function editRetainedPart({document}) {return document}
  `),boundary);
  await assert.rejects(run(`
    export function editRetainedPart({document}) {
      document.toJSON=()=>{try { Date.now() } catch {} return {object:{}} };
      return document;
    }`),boundary);
});

test('only planned resolved project modules are read, including aliases and nested dynamic imports',async()=>{
  const helper='workshop/helper.mjs', values='workshop/values.json';
  const files=new Map([
    [path,`import {load} from 'common'; export async function editRetainedPart({document}) {
      try {document.object.value=await load()} catch {}
      return document;
    }`],
    [helper,`export async function load() {return (await import('./'+['values','json'].join('.'))).default.value}`],
    [values,'{"value":37}']
  ]);
  const reads=[];
  const build=allowedPaths=>run(null,{read:name=>{
    reads.push(name);
    return Buffer.from(files.get(name));
  },imports:{common:helper},isolation:{allowedPaths:new Set(allowedPaths)}});
  await assert.rejects(build([path]),boundary);
  assert.deepEqual(reads,[path]);
  reads.length=0;
  await assert.rejects(build([path,helper]),boundary);
  assert.deepEqual(reads,[path,helper]);
  const [result]=await build([path,helper,values]);
  assert.equal(result.object.value,37);
  await assert.rejects(run(`export async function editRetainedPart({document}) {
    try {await import('missing-alias')}catch{}
    return document;
  }`),boundary);
});

test('isolated jobs require one retained QuickJS entry without state and respect the absolute deadline',async()=>{
  for(const options of [{state:{}},{jobs:[]},{jobs:[part(),part()]},{runtime:'browser'},
    {isolation:{allowedPaths:new Set()}},{jobs:[{path,method:'buildRoom'}]}]) {
    await assert.rejects(run('',options),boundary);
  }
  await assert.rejects(run('',{deadlineAt:Date.now()-1}),{kind:'source_preview_timeout'});
});

test('isolated Three material and geometry UUIDs normalize to the exact legacy scene bytes',async()=>{
  const source=`export function editRetainedPart({THREE}) {
    return new THREE.Mesh(new THREE.BoxGeometry(.1,.2,.3),new THREE.MeshStandardMaterial({color:0x84b8ac}));
  }`;
  const [isolated]=await run(source);
  assert.equal(isolated.object.material,isolated.materials[0].uuid);
  assert.equal(isolated.object.geometry,isolated.geometries[0].uuid);
  assert.deepEqual((await run(source))[0],isolated);
  const bytes=Buffer.from(JSON.stringify(isolated)),hash=digest(bytes);
  const state={
    model:{schemaVersion:1,levels:[{id:'floor',name:'Floor',elevationMm:0}],
      rooms:[{id:'kiln',name:'Kiln',levelId:'floor',polygonMm:[[0,0],[3000,0],[3000,3000],[0,3000]]}],
      walls:[],openings:[],meshes:[{id:'rack',roomId:'kiln',assetRevision:hash,positionMm:[0,0,0],editableParameters:[]}]},
    design:{instances:[]},importProvenance:{sourceBindings:{version:1,baselineCommit:'a'.repeat(40),
      parts:[{kind:'mesh',id:'rack',baselineSha256:hash,path}]}}
  };
  const compiled=await compileSourceScene({state,changedPathsSince:()=>[path],readAsset:()=>bytes,
    read:name=>name===path?Buffer.from(source):null});
  assert.equal(compiled.state.model.meshes[0].assetRevision,hash);
  assert.deepEqual(compiled.blobs.get(hash),bytes);
});
