import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {delimiter,dirname,join} from 'node:path';
import test from 'node:test';
import {compileSourceInWorker,sourceBuildFailure} from '../server/authoring-local.mjs';

const first='north-pottery',second='south-woodwork';
const level='works-level';
const privateText='private-project-source-canary';
const complete=`if (typeof globalThis.__turnkeyBuildProgress !== 'undefined') throw Error('Project code received the builder timing callback.');
export function buildRoom({THREE}) {
  // ${privateText}
  return new THREE.Mesh(new THREE.BoxGeometry(.5,.6,.7),new THREE.MeshStandardMaterial());
}\n`;
const buildPath=roomId=>`rooms/${roomId}/model/build.mjs`;

async function sourceFixture(t,secondBuilder=complete,extraFiles={}) {
  const directory=await mkdtemp(join(tmpdir(),'turnkey-source-budget-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const git=(...args)=>execFileSync('git',['-c','core.hooksPath=/dev/null',...args],{cwd:directory,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  const files={[buildPath(first)]:complete,[buildPath(second)]:secondBuilder,...extraFiles};
  for(const [path,text] of Object.entries(files)) {
    const destination=join(directory,path);
    await mkdir(dirname(destination),{recursive:true});
    await writeFile(destination,text);
  }
  git('init','-b','main');
  git('add','rooms');
  git('-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-m','Preview budget fixture');
  const rooms=[first,second].map((id,index)=>({id,name:id,levelId:level,polygonMm:
    [[index*4000,0],[index*4000+3800,0],[index*4000+3800,3200],[index*4000,3200]]}));
  const state={model:{schemaVersion:1,levels:[{id:level,name:'Workshop floor',elevationMm:0}],rooms,walls:[],openings:[]},
    design:{schemaVersion:1,geometryRevision:privateText,instances:[]}};
  return {git,directory,inputs:{repositoryPath:join(directory,'.git'),sourceCommit:git('rev-parse','HEAD'),blobRoot:directory,state,draftPreview:true}};
}

function timeoutDiagnostic(error) {
  assert.equal(error.kind,'source_preview_timeout');
  const failure=sourceBuildFailure(error);
  assert.equal(failure.status,'failed');
  assert.deepEqual(sourceBuildFailure(error,{flattenDetails:true}),failure);
  const [diagnostic]=failure.diagnostics;
  assert.deepEqual(Object.keys(diagnostic).sort(),['details','kind','message']);
  assert.equal(diagnostic.kind,'source_preview_timeout');
  assert.ok(!JSON.stringify(diagnostic).includes(privateText));
  return diagnostic.details;
}

test('source preview reports completed builder timings without project source text',async t=>{
  const {inputs}=await sourceFixture(t);
  const {profile,roomFingerprints}=await compileSourceInWorker(inputs);
  assert.ok(roomFingerprints[first]);
  assert.ok(roomFingerprints[second]);
  assert.deepEqual(profile.builderTimings.map(({roomId,status})=>[roomId,status]),[[first,'completed'],[second,'completed']]);
  assert.ok(profile.builderTimings.every(({elapsedMs,inputBytes})=>elapsedMs>=0&&inputBytes>0));
  assert.equal(profile.work.builderRuns,2);
  assert.equal(profile.work.builderInputBytes,profile.builderTimings.reduce((sum,event)=>sum+event.inputBytes,0));
  assert.equal(profile.work.builderExecMs,profile.builderTimings.reduce((sum,event)=>sum+event.elapsedMs,0));
  assert.ok(profile.work.builderOutputBytes>0 && profile.work.serializeOutputMs>=0);
  assert.ok(profile.completedStagesMs['Read source tree']>=0);
  assert.ok(profile.completedStagesMs['Run source builders']>=0);
  assert.ok(profile.completedStagesMs['Validate placements']>=0);
  assert.ok(profile.runtimeTimings.length>0);
  assert.ok(!JSON.stringify(profile).includes(privateText));
});

test('QuickJS interrupts the active builder within the compiler budget and retains completed timings',{timeout:12_000},async t=>{
  const {inputs}=await sourceFixture(t,`export function buildRoom() { /* ${privateText} */ while (true) {} }`);
  await assert.rejects(compileSourceInWorker(inputs,{compilerTimeoutMs:4000,quickjsTimeoutMs:8000,assemblyReserveMs:1800}),error=>{
    const details=timeoutDiagnostic(error);
    assert.equal(details.timeoutScope,'quickjs');
    assert.equal(details.stage,'Run source builders');
    assert.equal(details.compilerTimeoutMs,4000);
    assert.equal(details.quickjsTimeoutMs,8000);
    assert.ok(details.timeoutMs>0 && details.timeoutMs<=2200);
    assert.ok(details.completedStagesMs['Read source tree']>=0);
    const completed=details.builderTimings.find(row=>row.roomId===first);
    const interrupted=details.builderTimings.find(row=>row.roomId===second);
    assert.equal(completed?.status,'completed');
    assert.equal(interrupted?.status,'interrupted');
    assert.ok(completed.elapsedMs>=0 && interrupted.elapsedMs>0);
    return true;
  });
});

test('outer compiler timeout keeps its active builder and completed stage history',{timeout:12_000},async t=>{
  const dependency='rooms/'+second+'/model/delayed.mjs';
  const {git,directory,inputs}=await sourceFixture(t,
    `export async function buildRoom({THREE}) { const {size}=await import('./delayed.mjs'); return new THREE.Mesh(new THREE.BoxGeometry(size,1,1),new THREE.MeshStandardMaterial()); }`,
    {[dependency]:`// ${privateText}\nexport const size=.8;\n`});
  const oid=git('rev-parse','HEAD:'+dependency);
  const gitPath=execFileSync('/bin/sh',['-c','command -v git'],{encoding:'utf8'}).trim();
  const quote=value=>"'"+value.replaceAll("'","'\\''")+"'";
  const pathBeforeTest=process.env.PATH;
  await writeFile(join(directory,'git'),`#!/bin/sh
if [ "$3" = cat-file ] && [ "$5" = ${quote(oid)} ]; then sleep 7; fi
exec ${quote(gitPath)} "$@"
`,{mode:0o755});
  process.env.PATH=directory+delimiter+pathBeforeTest;
  t.after(()=>{process.env.PATH=pathBeforeTest;});
  await assert.rejects(compileSourceInWorker(inputs,{compilerTimeoutMs:5000,quickjsTimeoutMs:6000,assemblyReserveMs:100}),error=>{
    const details=timeoutDiagnostic(error);
    assert.equal(details.timeoutScope,'compiler');
    assert.equal(details.stage,'Run source builders');
    assert.ok(details.completedStagesMs['Read source tree']>=0);
    assert.ok(details.stageElapsedMs>0);
    assert.ok(details.builderTimings.some(row=>row.roomId===first&&row.status==='completed'));
    assert.equal(details.activeBuilder?.roomId,second);
    assert.ok(details.activeBuilder.elapsedMs>0);
    return true;
  });
});
