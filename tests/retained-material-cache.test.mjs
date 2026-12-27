import assert from 'node:assert/strict';
import test from 'node:test';
import {BoxGeometry,Mesh} from 'three';
import {compileSourceScene,digest} from '../server/authoring-scene.mjs';
import {retainedPartJobs} from '../server/authoring-retained.mjs';
import {inspectRetainedUnit,planRetainedUnit} from '../server/source-part-plan.mjs';

const path='parts/screen.mjs',palette='parts/finish.mjs';
const source=`import {paint} from './finish.mjs';
  export function editRetainedPart({document}) {
    Object.assign(document.materials[0],paint);
    return document;
  }`;
const finish=color=>`export const paint=Object.freeze({color:${color},opacity:0.5,transparent:true,name:'linen'});`;
const declaration="export const turnkeyIncremental='retained-document-v1';";
const runtimeDigest=digest('palette fixture');

test('captured baselines scan each collection once and recheck unchanged parts on later builds',async()=>{
  const parts=[],meshes=[],assets=[];
  let reads=0;
  for(let i=0;i<100;i++) {
    const id='screen-'+i,assetRevision=digest('mesh '+i),sha256=digest('asset '+i);
    meshes.push({get id(){reads++;return id;},assetRevision});
    assets.push({get id(){reads++;return id;},sha256});
    parts.push({kind:'mesh',id,baselineSha256:assetRevision},{kind:'asset',id,baselineSha256:sha256});
  }
  const state={model:{meshes},catalog:{assets},
    importProvenance:{sourceBindings:{version:1,baselineCommit:'1'.repeat(40),parts}}};
  const select=()=>retainedPartJobs({state,preview:state,changedPathsSince:()=>[]});
  assert.deepEqual(await select(),[]);
  assert.ok(reads<=parts.length*2);
  assets[99]={id:'screen-99',sha256:digest('replacement')};
  await assert.rejects(select(),/differs from its source binding: screen-99/);
});

test('retained changes follow Git order regardless of which set is smaller',async()=>{
  const bytes=Buffer.from('{}'),hash=digest(bytes);
  const state={model:{meshes:[{id:'screen',assetRevision:hash}]},
    importProvenance:{sourceBindings:{version:1,baselineCommit:'1'.repeat(40),workspaceRoot:'parts',
      parts:[{kind:'mesh',id:'screen',baselineSha256:hash,path}]}}};
  const read=name=>Buffer.from(name===path?source:finish(123));
  const select=changes=>retainedPartJobs({state,preview:state,changedPathsSince:()=>changes,read,readAsset:()=>bytes});
  for(const paths of [[palette,path],[palette,path,'parts/unrelated.mjs',palette]]) {
    const [job]=await select(paths);
    assert.deepEqual(job.retained.paths,[palette,path]);
  }
  await assert.rejects(select([palette,path,'outside.mjs']),/outside the verified captured-part bindings/);
});

test('only retained top-level literal palettes can use the built-in freeze during initialization',()=>{
  const job={path,method:'editRetainedPart',retained:{kind:'mesh',id:'screen'}};
  const files={[path]:declaration+source,[palette]:finish(123)};
  const read=name=>files[name]===undefined?null:Buffer.from(files[name]);
  const plan=()=>planRetainedUnit({job,read,runtimeDigest,assetDigest:digest('screen')});
  assert.ok(plan());
  files[palette]='const offset=Object.freeze([-0.25,-4]); export const paint={polygonOffsetFactor:offset[0]};';
  assert.ok(plan());
  for(const code of [
    'const Object={freeze:value=>value};'+finish(1),
    finish(1)+'function Object(){}',
    "import {Object} from './shadow.mjs';"+finish(1),
    'const data={color:1}; export const paint=Object.freeze(data);',
    'export const paint=Object.freeze({nested:{color:1}});',
    'export const paint=Object.freeze([{color:1}]);',
    'export const paint=Object.freeze({get color(){return 1;}});',
    'export const paint=Object.freeze({["color"]:1});',
    'export const paint=Object.freeze({"__proto__":null});',
    'export const paint=Object.freeze({color:Math.random()});',
    'export const paint=Object.freeze({...other});',
    'export const paint=Object.freeze({color:1},other);',
    'export const paint=Object["freeze"]({color:1});',
    'export const paint=Object.seal({color:1});',
    finish(1)+'export function change(){paint.color=2;}'
  ]) {
    files['parts/shadow.mjs']='export const Object={freeze:value=>value};';
    files[palette]=code;
    assert.equal(plan(),null,code);
  }
});

test('an audited palette survives unrelated edits and requires fresh approval when its source changes',async()=>{
  const assets=new Map(),cache=new Map();
  const files={[path]:source,[palette]:finish(123),'parts/pin.mjs':source};
  const parts=[],meshes=[];
  for(const id of ['screen','pin']) {
    const bytes=Buffer.from(JSON.stringify(new Mesh(new BoxGeometry(.6,.3,.1)).toJSON()));
    const hash=digest(bytes);
    assets.set(hash,bytes);
    parts.push({kind:'mesh',id,baselineSha256:hash,path:'parts/'+id+'.mjs'});
    meshes.push({id,roomId:'alcove',assetRevision:hash,editableParameters:[]});
  }
  const state={model:{schemaVersion:1,levels:[{id:'gallery',name:'Gallery',elevationMm:0}],
    rooms:[{id:'alcove',name:'Alcove',levelId:'gallery',polygonMm:[[0,0],[3000,0],[3000,3000],[0,3000]]}],
    walls:[],openings:[],meshes},design:{instances:[]},
    importProvenance:{sourceBindings:{version:1,baselineCommit:'1'.repeat(40),parts}}};
  const read=name=>files[name]===undefined?null:Buffer.from(files[name]);
  const partCache={get:async key=>cache.has(key)?JSON.parse(cache.get(key)):null,
    put:async(key,doc)=>cache.set(key,JSON.stringify(doc))};
  const graph=()=>inspectRetainedUnit({job:{path,method:'editRetainedPart'},read});
  const policy=[graph().sourceDigest];
  async function compile(incrementalPolicy,useCache=true) {
    const events=[];
    const result=await compileSourceScene({state,read,runtimeDigest,incrementalPolicy,partCache:useCache?partCache:undefined,
      changedPathsSince:()=>Object.keys(files),readAsset:key=>assets.get(key),onProfile:event=>events.push(event)});
    assert.equal(result.strictValidated,true);
    return {result,profile:events.find(event=>event.type==='incremental')};
  }
  const cold=await compile(policy);
  assert.equal(cold.profile.eligible,1);
  assert.equal(cold.profile.reused,0);
  files['parts/pin.mjs']='export function editRetainedPart({document}) {document.object.name="pin";return document;}';
  const warm=await compile(policy);
  assert.equal(warm.profile.reused,1);
  assert.deepEqual(warm.result,(await compile(policy,false)).result);
  assert.deepEqual(warm.result,(await compile(undefined,false)).result);
  files[palette]=finish(456);
  assert.notEqual(graph().sourceDigest,policy[0]);
  const edited=await compile(policy);
  assert.equal(edited.profile.eligible,0);
  assert.notEqual(edited.result.state.model.meshes[0].assetRevision,warm.result.state.model.meshes[0].assetRevision);
  policy[0]=graph().sourceDigest;
  const approved=await compile(policy);
  assert.equal(approved.profile.reused,0);
  assert.deepEqual(approved.result,edited.result);
  assert.equal((await compile(policy)).profile.reused,1);
  files[path]=declaration+source;
  await compile(policy);
  files[palette]=finish(789);
  const declared=await compile(policy);
  assert.equal(declared.profile.eligible,1);
  assert.equal(declared.profile.reused,0);
  assert.deepEqual(declared.result,(await compile(undefined,false)).result);
});
