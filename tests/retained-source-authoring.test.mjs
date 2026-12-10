import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { compileSourceScene,digest } from '../server/authoring-scene.mjs';
import { retainedPartJobs } from '../server/authoring-retained.mjs';
import { prepareCapturedSource } from '../server/prepare-captured-source.mjs';
import { mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

test('a pose change rebuilds only the mesh and keeps its pending placements in order', async () => {
  const bytes = Buffer.from('{"object":{}}');
  const hash = digest(bytes);
  const parts = [
    {kind:'mesh', id:'desk', path:'parts/desk.mjs', baselineSha256:hash},
    {kind:'asset', id:'desk', path:'assets/desk.mjs', baselineSha256:hash},
  ];
  const pendingPlacements = [
    {meshId:'desk', itemId:'lamp', roomId:'office'},
    {meshId:'other', itemId:'chair'},
    {meshId:'desk', itemId:'tray'},
  ];
  const jobs = await retainedPartJobs({
    state:{importProvenance:{sourceBindings:{version:1, baselineCommit:'a'.repeat(40), parts, pendingPlacements}}},
    preview:{model:{meshes:[{id:'desk', roomId:'studio', assetRevision:hash}]}, catalog:{assets:[{id:'desk', sha256:hash}]}},
    changedPathsSince:() => [], read:() => null, readAsset:() => bytes,
  });
  assert.deepEqual(jobs.map(job => job.path), ['parts/desk.mjs']);
  assert.deepEqual(jobs[0].retained.pendingPlacements, [pendingPlacements[0], pendingPlacements[2]]);
});

test('captured source edits preserve native assembly, support refactors, and diagnose unmapped inputs',async()=>{
  const bytes=Buffer.from(JSON.stringify(new THREE.Mesh(new THREE.BoxGeometry(.1,.2,.3)).toJSON()));
  const hash=digest(bytes), path='project/lamp.mjs', baselineCommit='a'.repeat(40);
  const state={
    model:{schemaVersion:1,levels:[{id:'upper',name:'Upper',elevationMm:3000}],
      rooms:[{id:'study',name:'Study',levelId:'upper',polygonMm:[[0,0],[4000,0],[4000,3000],[0,3000]]}],
      walls:[],openings:[],meshes:[{id:'oldLamp',roomId:'study',assetRevision:hash,positionMm:[100,100,1500],editableParameters:[]}]},
    design:{instances:[]},importProvenance:{sourceBindings:{version:1,baselineCommit,
      parts:[{kind:'mesh',id:'oldLamp',baselineSha256:hash,path}]}},
  };
  let changes=[],code='export function editRetainedPart({document}){ return document; }';
  const compile=()=>compileSourceScene({state,read:p=>p===path?Buffer.from(code):p==='project/radius.mjs'?Buffer.from('export const radius=.22;'):null,readAsset:()=>bytes,
    changedPathsSince:commit=>{assert.equal(commit,baselineCommit);return changes;}});
  const original=await compile();
  assert.deepEqual(original.state.model.meshes,state.model.meshes);
  changes=['rooms/another/build.mjs'];await assert.rejects(compile,/outside the verified/);
  changes=[path];assert.deepEqual((await compile()).state.model.meshes,state.model.meshes);
  code='import {radius} from "./radius.mjs";export function editRetainedPart({THREE,document}){const g=new THREE.SphereGeometry(radius); const json=g.toJSON();json.uuid=document.geometries[0].uuid;document.geometries[0]=json;return document;}';
  changes=['project/radius.mjs'];
  const revised=await compile();
  const [mesh]=revised.state.model.meshes;
  assert.equal(revised.state.model.meshes.length,1);
  assert.deepEqual({...mesh,assetRevision:hash},state.model.meshes[0]);
  assert.equal(JSON.parse(revised.blobs.get(mesh.assetRevision)).geometries[0].type,'SphereGeometry');
  assert.notEqual(revised.roomFingerprints.study,original.roomFingerprints.study);
});

test('a retained builder edits both the whole-house part and its distinct standalone room geometry',async()=>{
  function box(width) {
    return Buffer.from(JSON.stringify(new THREE.Mesh(new THREE.BoxGeometry(width,1,1),new THREE.MeshStandardMaterial()).toJSON()));
  }
  const whole=box(3),single=box(1);
  const hash=digest(whole),roomHash=digest(single),path='parts/alcove.mjs';
  const state={model:{schemaVersion:1,levels:[{id:'ground',name:'Ground',elevationMm:0}],
    rooms:[{id:'alcove',name:'Alcove',levelId:'ground',polygonMm:[[0,0],[4000,0],[4000,3000],[0,3000]]}],
    walls:[],openings:[],meshes:[{id:'casework',levelId:'ground',assetRevision:hash,editableParameters:[]}]},design:{instances:[]},
    importProvenance:{sourceBindings:{version:1,baselineCommit:'b'.repeat(40),parts:[{id:'casework',kind:'mesh',path,baselineSha256:hash}],
      roomScopes:{alcove:{parts:{casework:{baselineSha256:hash,sha256:roomHash}}}}}}};
  const code='export function editRetainedPart({document,roomId}){document.object.name=roomId??"building";document.materials[0].color=123;return document;}';
  const result=await compileSourceScene({state,read:p=>p===path?Buffer.from(code):null,changedPathsSince:()=>[path],
    readAsset:key=>new Map([[hash,whole],[roomHash,single]]).get(key)});
  const scoped=JSON.parse(result.blobs.get(result.state.roomContext[0].assetRevision));
  const full=JSON.parse(result.blobs.get(result.state.model.meshes[0].assetRevision));
  assert.deepEqual([full.object.name,scoped.object.name],['building','alcove']);
  assert.deepEqual([full.geometries[0].width,scoped.geometries[0].width],[3,1]);
  assert.equal(scoped.materials[0].color,123);
});

test('prepare-source makes an independently rebuildable module for every native mesh and catalog asset',t=>{
  const dir=mkdtempSync(join(tmpdir(),'captured-source-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const old=join(dir,'original'),db=new DatabaseSync(join(dir,'project.sqlite'));
  const git=(...args)=>execFileSync('git',['-c','core.hooksPath=/dev/null','-c','user.name=Test','-c','user.email=t@local.invalid',...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  git('init',old);git('-C',old,'commit','--allow-empty','-m','baseline');
  const sourceCommit=git('-C',old,'rev-parse','HEAD');
  const bytes=Buffer.from(JSON.stringify(new THREE.Group().toJSON())),hash=digest(bytes);
  mkdirSync(join(dir,'blobs'));writeFileSync(join(dir,'blobs',hash),bytes);
  db.exec('CREATE TABLE project_branches(project,name,head);CREATE TABLE project_revisions(project,id,document);CREATE TABLE project_components(project,id,kind,content);');
  db.prepare('INSERT INTO project_branches VALUES (?,?,?)').run('test','main','r1');
  db.prepare('INSERT INTO project_revisions VALUES (?,?,?)').run('test','r1',JSON.stringify({createdAt:'2025-01-01T00:00:00Z',completeness:'complete',components:{model:'m',catalog:'c'}}));
  const put=(id,kind,data)=>db.prepare('INSERT INTO project_components VALUES (?,?,?,?)').run('test',id,kind,JSON.stringify(data));
  put('m','model',{meshes:[{id:'west/wall',roomId:'gallery',assetRevision:hash},{id:'wall',levelId:'floor',assetRevision:hash}]});
  put('c','catalog',{assets:[{id:'lamp',sha256:hash}]});db.close();
  const result=prepareCapturedSource({projectDirectory:dir,projectId:'test',branch:'main',repository:old,sourceCommit,output:join(dir,'seed')});
  assert.equal(result.meshes,2);assert.equal(result.assets,1);
  const bindings=JSON.parse(readFileSync(result.bindings));
  assert.deepEqual(bindings.parts.map(p=>p.kind),['mesh','mesh','asset']);
  assert.equal(git('--git-dir',result.repository,'rev-parse','HEAD^'),sourceCommit);
  for(const part of bindings.parts) assert.match(git('--git-dir',result.repository,'show','HEAD:'+part.path),/export function editRetainedPart/);
  assert.equal(git('-C',old,'rev-parse','HEAD'),sourceCommit);
});
