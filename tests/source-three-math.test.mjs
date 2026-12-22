import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {runSourceBuilders} from '../server/authoring-runtime.mjs';
import {planRetainedUnit} from '../server/source-part-plan.mjs';
import {retainedMathSource} from '../server/source-three-math.mjs';

const path='parts/lamp.mjs',helper='parts/move.mjs';
const job={path,method:'editRetainedPart',retained:{kind:'mesh',id:'lamp',document:{object:{}}}};
const declaration="export const turnkeyIncremental='retained-document-v1';";
function plan(source,imports={}) {
  return planRetainedUnit({job,runtimeDigest:'a'.repeat(64),assetDigest:'b'.repeat(64),
    read:name=>Buffer.from(name===path?declaration+source:imports[name])});
}
async function run(source,math=true,other={}) {
  const loads=[];
  const [result]=await runSourceBuilders({jobs:[job],isolation:{allowedPaths:new Set([path,...Object.keys(other)]),math},
    read:name=>{loads.push(name);return Buffer.from(name===path?source:other[name]);}});
  return {result,loads};
}

test('the pinned math subset keeps exact class source and seeded behavior, other core versions fall back',async()=>{
  const core=readFileSync(new URL('./three.core.js',import.meta.resolve('three')),'utf8');
  const math=retainedMathSource(core);
  assert.ok(math.length<core.length/10);
  assert.equal(retainedMathSource(core+'\n'),undefined);
  const source=`import {move} from './move.mjs';
    export function editRetainedPart({THREE,document}) {
      const matrix=move(THREE);
      const value=new THREE.Vector3(2,-1,4).applyMatrix4(matrix);
      const eye=value.clone().normalize().multiplyScalar(2);
      const rotation=new THREE.Matrix4().lookAt(eye,new THREE.Vector3(),new THREE.Vector3(0,1,0));
      const result=rotation.clone().extractRotation(rotation).multiply(matrix).invert();
      document.object.data=[value.toArray(),result.toArray(),THREE.DoubleSide,Math.random(),
        String(THREE.Vector3),String(THREE.Matrix4),String(value.applyAxisAngle)];
      return document;
    }`;
  const modules={[helper]:`export function move(THREE) {
    return new THREE.Matrix4().makeTranslation(-2,4,6).multiply(new THREE.Matrix4().makeRotationY(.52));
  }`};
  const fast=await run(source,true,modules);
  assert.deepEqual(fast.loads,[path,helper]);
  assert.deepEqual(fast,await run(source,false,modules));
});

test('only eligible isolated graphs without library imports or known geometry use get the math subset',()=>{
  const source=`import {move} from './move.mjs';
    export function editRetainedPart({THREE,document}) {move(THREE);return document;}`;
  const modules={[helper]:'export function move(THREE){return new THREE.Matrix4();}'};
  assert.equal(plan(source,modules).math,true);
  for(const replacement of ['new THREE.Mesh()','THREE[name]','THREE.BoxGeometry'])
    assert.equal(plan(source,{[helper]:'export function move(THREE){return '+replacement+';}'}).math,false);
  assert.equal(plan("import 'three';"+source,modules).math,false);
  assert.equal(plan("import 'turnkey/frame';"+source,modules).math,false);
  assert.equal(plan(source.replace('THREE,document','state,document'),modules),null);
});

test('namespace reflection and unsupported indirect accesses restart in a complete fresh isolated VM',async()=>{
  for(const expression of ['T.Mesh.name','Object.keys(T).length','"Group" in T','Object.getOwnPropertyDescriptor(T,"DoubleSide").value']) {
    const source=`export function editRetainedPart({THREE:T,document}) {
      document.object.attempts=(document.object.attempts??0)+1;
      try {document.object.value=${expression};} catch {document.object.value='caught';}
      return document;
    }`;
    const fast=await run(source);
    assert.deepEqual(fast.loads,[path,path]);
    assert.deepEqual(fast.result,(await run(source,false)).result);
    assert.equal(fast.result.object.attempts,1);
  }
  const caught=`export function editRetainedPart(opts) {
    try {Object.keys(opts.THREE)}catch{} try {opts.state}catch{} return opts.document;
  }`;
  await assert.rejects(run(caught),{kind:'source_incremental_boundary'});
});

test('isolated math preserves Three line and column locations in caught errors',async()=>{
  const source=`export function editRetainedPart({THREE,document}) {
    try { new THREE.Vector3().getComponent(11); }
    catch(error) { document.object.vector = String(error.stack); }
    try { new THREE.Matrix4().makePerspective(-1,1,1,-1,.1,100,-1); }
    catch(error) { document.object.matrix = String(error.stack); }
    return document;
  }`;
  assert.equal(plan(source).math,true);
  const fast=await run(source);
  assert.deepEqual(fast.loads,[path]);
  assert.match(fast.result.object.vector,/getComponent \(three\/three.core.js:\d+:\d+\)/);
  assert.match(fast.result.object.matrix,/makePerspective \(three\/three.core.js:\d+:\d+\)/);
  assert.deepEqual(fast,await run(source,false));
});
