import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const command=fileURLToPath(new URL('../bin/audit-source-profile.mjs',import.meta.url));
const timing=(index,inputBytes,elapsedMs)=>({index,inputBytes,elapsedMs,status:'completed',
  path:'private/finish.mjs',partId:'fixture-panel',scopeRoomId:'fixture-hall'});
function run(input,...args) {
  return spawnSync(process.execPath,[command,...args],{input:typeof input==='string'?input:JSON.stringify(input),encoding:'utf8'});
}

test('the profile audit ranks original job indices and keeps identifiers private by default',()=>{
  const profile={incremental:{eligible:2,reused:1,rebuilt:2,handoffHits:1,parts:[
    {status:'rebuilt'},{status:'reused'},{status:'reused',reason:'handoff'},{status:'rebuilt',reason:'ineligible'}]},
    builderTimings:[timing(3,500,20),timing(0,6000,1)]};
  const audit=run({result:{structuredContent:{profile}}});
  assert.equal(audit.status,0,audit.stderr);
  assert.doesNotMatch(audit.stdout,/private|fixture/);
  const {ranked,measured,handoffHits}=JSON.parse(audit.stdout);
  assert.equal(handoffHits,1);
  assert.deepEqual(ranked.map(row=>row.index),[0,3]);
  assert.deepEqual(measured,{isolated:{jobs:1,inputBytes:6000,elapsedMs:1},shared:{jobs:1,inputBytes:500,elapsedMs:20}});
  const detailed=JSON.parse(run(profile,'--sort','elapsedMs','--paths').stdout);
  assert.deepEqual(detailed.ranked.map(row=>row.index),[3,0]);
  assert.equal(detailed.ranked[0].path,'private/finish.mjs');
  assert.equal(detailed.ranked[0].scopeRoomId,'fixture-hall');
});

test('the audit distinguishes retries, truncation and scene replays without echoing private input',()=>{
  const profile={incremental:{eligible:0,reused:0,rebuilt:1,reason:'boundary'},
    builderTimings:[timing(0,500,20),timing(0,500,4)]};
  const {fallback,excludedAttempts,measured}=JSON.parse(run({profile}).stdout);
  assert.equal(fallback,'boundary');
  assert.equal(excludedAttempts,1);
  assert.deepEqual(measured.shared,{jobs:1,inputBytes:500,elapsedMs:4});
  for(const input of [{...profile,reusedBuildFrom:'preview'},{...profile,omittedBuilderTimings:1},
    '{"private":',{}, {...profile,builderTimings:[]}]) {
    const audit=run(input);
    assert.equal(audit.status,1);
    assert.equal(audit.stdout,'');
    assert.doesNotMatch(audit.stderr,/private\/finish|"private"|fixture/);
  }
  const truncated=JSON.parse(run({incremental:{eligible:0,reused:0,rebuilt:2,reason:'unconfigured'},
    omittedBuilderTimings:1,builderTimings:[timing(0,400,3)]}).stdout);
  assert.equal(truncated.omittedBuilderTimings,1);
  assert.equal(truncated.measured.shared.jobs,1);
});
