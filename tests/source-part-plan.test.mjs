import assert from 'node:assert/strict';
import test from 'node:test';
import {inspectRetainedUnit,planRetainedUnit,planGeometryUnit} from '../server/source-part-plan.mjs';

const declaration="export const turnkeyIncremental='retained-document-v1';";
const builder="export function editRetainedPart({document,furniture}) {document.width=furniture[0].width;return document;}";
const entry='studio/arch.mjs';
function fixture() {
  const files={
    [entry]:declaration+"import {paint} from 'palette'; import 'three'; import 'turnkey/frame';"+builder,
    'paint/index.js':"export {paint} from './shared.js';",
    'paint/shared.js':"import tone from '../tone.json'; export const paint=()=>tone.name;",
    'tone.json':'{"name":"amber"}',
    'measures.csv':'width\n400',
    'unused.js':'throw Error("unrelated")'
  };
  const options={
    job:{path:entry,method:'editRetainedPart',option:'studio',furniture:[{width:400}],
      retained:{kind:'mesh',id:'arch',pendingPlacements:[],document:{object:{}}}},
    inputs:['measures.csv'],imports:{palette:'paint/index.js'},read:path=>Object.hasOwn(files,path)?Buffer.from(files[path]):null,
    runtimeDigest:'a'.repeat(64),assetDigest:'b'.repeat(64),modelDependencies:{room:'east'},assetDependencies:['c'.repeat(64)]
  };
  return {files,options};
}

test('retained plans key exact source closures and explicit auxiliary files',()=>{
  const {files,options}=fixture();
  const first=planRetainedUnit(options);
  assert.deepEqual(first.allowedPaths,['paint/index.js','paint/shared.js',entry,'tone.json']);
  assert.deepEqual(first.moduleSizes,inspectRetainedUnit(options).moduleSizes);
  assert.deepEqual(first.moduleSizes.slice().sort(),first.allowedPaths.map(path=>[path,Buffer.byteLength(files[path])]));
  assert.match(first.key,/^[a-f0-9]{64}$/);
  files['unused.js']='unrelated change';
  assert.deepEqual(planRetainedUnit(options),first);
  for(const path of [...first.allowedPaths,...options.inputs]) {
    const before=files[path];
    files[path]+=' ';
    const next=planRetainedUnit(options);
    assert.notEqual(next.key,first.key,path);
    assert.notEqual(next.sourceDigest,first.sourceDigest,path);
    delete files[path];
    assert.equal(planRetainedUnit(options),null,path);
    files[path]=before;
  }
  files['paint/other.js']=files['paint/index.js'];
  options.imports.palette='paint/other.js';
  assert.notEqual(planRetainedUnit(options).sourceDigest,first.sourceDigest);
});

test('the full graph digest can approve one undeclared builder but cannot authorize changed code',()=>{
  const {files,options}=fixture();
  files[entry]=files[entry].replace(declaration,'// '+declaration+'\n');
  files['paint/shared.js']+=declaration;
  const audit=inspectRetainedUnit(options);
  assert.equal(audit.declared,false);
  assert.equal(planRetainedUnit(options),null);
  options.policy=[audit.sourceDigest];
  assert.ok(planRetainedUnit(options));
  options.policy=new Set(options.policy);
  assert.ok(planRetainedUnit(options));
  files['studio/copy.mjs']=files[entry];
  assert.equal(planRetainedUnit({...options,job:{...options.job,path:'studio/copy.mjs'}}),null);
  files['tone.json']='{"name":"blue"}';
  assert.equal(planRetainedUnit(options),null);
});

test('the cache key distinguishes exact runtime, identity, scopes, placement, model and asset inputs',()=>{
  const {options}=fixture(),{job}=options;
  const first=planRetainedUnit(options);
  const changed=overrides=>assert.notEqual(planRetainedUnit({...options,...overrides}).key,first.key);
  for(const field of ['assetDigest','runtimeDigest']) {
    changed({[field]:'d'.repeat(64)});
    assert.equal(planRetainedUnit({...options,[field]:undefined}),null);
  }
  for(const fields of [{roomId:'east'},{option:'night'},{furniture:[{width:450}]}]) changed({job:{...job,...fields}});
  for(const fields of [{kind:'asset'},{id:'pier'},{scopeRoomId:'west'},{pendingPlacements:[{itemId:'light'}]},{poseChanged:true}])
    changed({job:{...job,retained:{...job.retained,...fields}}});
  changed({modelDependencies:{room:'west'}});
  changed({assetDependencies:['e'.repeat(64)]});
  job.retained.document.toJSON=()=>{throw Error('Large geometry must not be serialized by the planner.');};
  assert.deepEqual(planRetainedUnit(options),first);
});

test('only retained resource identifiers admit the seeded Three.js UUID call',()=>{
  const {files,options}=fixture();
  const allocate='THREE.MathUtils.generateUUID()';
  const body=property=>'export function editRetainedPart({THREE,document}) {return {...document,'+property+'};}';
  files[entry]=body('uuid:'+allocate);
  const graph=inspectRetainedUnit(options);
  assert.equal(graph.math,false);
  assert.equal(planRetainedUnit(options),null,'still requires opt-in');
  assert.ok(planRetainedUnit({...options,policy:[graph.sourceDigest]}));
  for(const property of ['name:'+allocate,'uuid:'+allocate+'.slice(0,3)',
    'uuid:THREE.MathUtils.generateUUID(1)','uuid:other.generateUUID()',
    'uuid:THREE.MathUtils["generateUUID"]()','uuid:'+allocate+',value:Math.random()']) {
    files[entry]=declaration+body(property);
    assert.equal(inspectRetainedUnit(options),null,property);
  }
  files[entry]=declaration+'const value={uuid:'+allocate+'};'+builder;
  assert.equal(inspectRetainedUnit(options),null);
  files[entry]="export const turnkeyIncremental='geometry-v1';"+body('uuid:'+allocate).replace('editRetainedPart','buildRoom');
  assert.equal(planGeometryUnit({...options,job:{path:entry,method:'buildRoom'}}),null);
});

test('unsafe or unresolved modules fall back even with a declaration',()=>{
  const {files,options}=fixture();
  for(const source of [
    'export function editRetainedPart({state:x}) {return x;}',
    'export function editRetainedPart({...opts}) {return opts;}',
    'export function editRetainedPart(arg) {return arg;}',
    'export function editRetainedPart({document}) {return arguments[0];}',
    "import '../absent.mjs';"+builder,"import '../../escape.js';"+builder,"import 'unknown';"+builder,
    "import 'three/addons/unknown.js';"+builder,
    'let count=0;'+builder,
    'const values=[]; export function editRetainedPart({document}) {values.push(document);return document;}',
    'const counter={n:0}; export function editRetainedPart({document}) {counter.n++;return document;}',
    'const seed=readFromSomewhere();'+builder,
    'export function editRetainedPart({document,THREE}) {THREE.cache=1;return document;}',
    ...["import('./patch.js')","import(document.path)","eval('1')","new Function('return 1')","Date.now()",
      "globalThis.data","Math.random()","Math['random']()","Math['ran'+'dom']()","performance.now()",
      "document.constructor","crypto.getRandomValues([])"].map(expression=>'export function editRetainedPart({document}){return '+expression+';}')
  ]) {
    files[entry]=declaration+source;
    assert.equal(inspectRetainedUnit(options),null,source);
  }
  files[entry]=declaration+"import 'palette';"+builder;
  files['paint/shared.js']='export const paint=()=>Date.now();';
  assert.equal(planRetainedUnit(options),null);
  files[entry]=declaration+builder;
  options.imports['project/'+entry]='studio/swapped.js';
  assert.equal(planRetainedUnit(options),null);
});

test('cyclic dependencies are pinned once and alias edges follow the runtime',()=>{
  const {files,options}=fixture();
  files['paint/shared.js']="export * from './index.js'; export const paint=()=>1;";
  const first=planRetainedUnit(options);
  assert.deepEqual(first.allowedPaths,['paint/index.js','paint/shared.js',entry]);
  options.imports['./index.js']='tone.json';
  const next=planRetainedUnit(options);
  assert.notEqual(next.key,first.key);
  assert.ok(next.allowedPaths.includes('tone.json'));
  files['tone.json']='{';
  assert.equal(planRetainedUnit(options),null);
  files[entry]=declaration+"import 'turnkey/furniture';"+builder;
  options.imports['./frame.mjs']='paint/index.js';
  assert.equal(planRetainedUnit(options),null);
});

test('an alias to an extensionless re-export tracks its exact transitive helper',()=>{
  const {files,options}=fixture();
  options.imports.palette='colors/index';
  files['colors/index']="export {paint} from './mix';";
  files['colors/mix']='export const paint=()=>1;';
  const first=planRetainedUnit(options);
  assert.deepEqual(first.allowedPaths,['colors/index','colors/mix',entry]);
  files['colors/mix.js']='export const paint=()=>2;';
  assert.deepEqual(planRetainedUnit(options),first);
  files['colors/mix']='export const paint=()=>3;';
  assert.notEqual(planRetainedUnit(options).key,first.key);
  delete files['colors/mix'];
  assert.equal(planRetainedUnit(options),null);
});
