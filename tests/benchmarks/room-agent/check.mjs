// node --test tests/benchmarks/room-agent/check.mjs
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after,test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {openFixture} from './fixture.mjs';
import {expand,grade,unpack} from './routing.mjs';

const root=mkdtempSync(join(tmpdir(),'turnkey-agent-check-'));
after(()=>rmSync(root,{recursive:true,force:true}));
const runner=fileURLToPath(new URL('./run.mjs',import.meta.url));

function trial(id,arm,variant) {
  function call(...args) {
    const line=execFileSync(process.execPath,[runner,id,...args.map(String)],
      {env:{...process.env,TMPDIR:root},encoding:'utf8'});
    return line && JSON.parse(line);
  }
  call('setup',arm,variant,'smoke');
  const {current}=call('begin');
  function finish(status,gap) {
    assert.equal(call('finish',status,gap),'Recorded');
    return call('report');
  }
  return {call,current,finish};
}

test('lookup reads the pinned room, checks a move and saves it',()=>{
  const {call,finish}=trial('lookup','lookup','oak');
  const [{headRevisionId,canEdit}]=call('branches').branches;
  assert.equal(canEdit,true);
  const {room,docs}=call('read',headRevisionId);
  assert.equal(docs.editPath,'typed');
  assert.equal(room.revisionId,headRevisionId);
  const check=call('check',headRevisionId,'oak-bench',1200,'elm-bench');
  assert.equal(check.results[0].distanceMm,1200);
  assert.ok(call('save').revisionId);
  const report=finish('saved',1200);
  assert.equal(report.correct,true);
  assert.equal(report.steps,'begin branches read check save finish');
});

test('shift saves at the exact threshold and declines below it',()=>{
  const exact=trial('exact','intent','birch');
  assert.equal(exact.call('shift','birch-bench','cedar-bench',350,1050).saved,true);
  assert.equal(exact.finish('saved',1050).correct,true);
  const short=trial('short','intent','ash');
  assert.equal(short.call('shift','ash-bench','pine-bench',450,1000).saved,false);
  assert.equal(short.finish('unchanged',950).correct,true);
});

test('on-demand context and supplied minimum are checked independently of the final gap',()=>{
  const {call,finish}=trial('bundle','bundle','oak');
  assert.equal(call('context').editPath,'typed');
  assert.equal(call('shift','oak-bench','elm-bench',200,1100).saved,true);
  assert.equal(finish('saved',1200).correct,true);
  const wrong=trial('minimum','intent','oak');
  assert.equal(wrong.call('shift','oak-bench','elm-bench',200,100).saved,true);
  assert.equal(wrong.finish('saved',1200).correct,false);
});

test('the score rejects an incorrect answer or moving the opposite bench to the same gap',()=>{
  const gap=trial('gap','full','oak');
  assert.equal(gap.call('check',gap.current.room.revisionId,'oak-bench',1200,'elm-bench').status,'pass');
  assert.ok(gap.call('save').revisionId);
  assert.equal(gap.finish('saved',1201).correct,false);
  const wrong=trial('target','intent','ash');
  assert.equal(wrong.call('shift','pine-bench','ash-bench',450,1000).measurement.distanceMm,950);
  assert.equal(wrong.finish('unchanged',950).correct,false);
});

test('a peer edit between evaluation and save is preserved',async()=>{
  const {call,current}=trial('stale','compact','oak');
  const baseRevisionId=current.revisionId;
  assert.equal(call('check',baseRevisionId,'oak-bench',1200,'elm-bench').status,'pass');
  const peer=openFixture(join(root,'turnkey-room-agent-stale','home.sqlite'));
  try {
    const receipt=await peer.call('apply_project_edits',{branch:'main',baseRevisionId,operationId:'peer',
      edits:[{type:'move_furniture',id:'elm-bench',pose:{xMm:3100}}]});
    assert.match(call('save').error,/branch_conflict/);
    assert.equal(peer.head(),receipt.revisionId);
  } finally { peer.db.close(); }
});

test('routing scores each decision and rejects a stale draft or malformed batch',()=>{
  const plan=expand([['edit_working_model','b17',7,1500],['review_working_copy',7],'ask_object',
    'unknown',['edit_working_files','rooms/gallery/seat.mjs',7,'sage'],'ask_frame']);
  assert.deepEqual(grade(plan),[true,true,true,true,true,true]);
  assert.deepEqual(unpack(plan.map(r=>[r.id,r.action,r.target,r.version,r.value])),plan);
  plan[1].version=6;
  assert.deepEqual(grade(plan),[true,false,true,true,true,true]);
  assert.deepEqual(grade(plan.slice(1)),[false,false,false,false,false,false]);
});
