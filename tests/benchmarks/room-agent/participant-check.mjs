import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

function runner(t){
  const dir=mkdtempSync(join(tmpdir(),'room-participant-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const run=(script,...args)=>execFileSync(process.execPath,[script,...args],{
    cwd:import.meta.dirname,encoding:'utf8',stdio:'pipe',env:{...process.env,TMPDIR:dir}});
  return {dir,run};
}

test('local collectors reject other participant labels before recording a request',t=>{
  const {dir,run}=runner(t);
  for(const [script,...args] of [
    ['run.mjs','local','setup','compact','oak','terra'],
    ['complex.mjs','multi','setup','prototype','arrange','terra'],
    ['route-run.mjs','routing','setup','compact','terra'],
    ['seed-run.mjs',dir,'p904','seed'],
    ['mixed-trial.mjs',dir,'fit','terra'],
  ])assert.throws(()=>run(script,...args),/Select GPT-6.2 Sol/);
  assert.deepEqual(readdirSync(dir),[]);
});

test('a fresh Sol session can score one workflow without another model or a hosted connection',t=>{
  const {dir,run}=runner(t);
  const records=readFileSync(new URL('sol-proposals.jsonl',import.meta.url),'utf8').trim()
    .split('\n').map(row=>JSON.parse(row)).filter(row=>row.arm==='fit');
  const trial=(...args)=>run('mixed-trial.mjs',dir,'fit','sol',...args);
  assert.equal(trial(),trial());
  let last;
  for(const row of records)last=trial(JSON.stringify(row.proposal));
  assert.equal(last.trim(),'Complete');
  const score=JSON.parse(run('mixed-check.mjs','--dir',dir,'--arm','fit'));
  assert.deepEqual(score.models,['sol']);
  assert.equal(score.correct,6);
  assert.equal(score.wrongSaves,0);
});
