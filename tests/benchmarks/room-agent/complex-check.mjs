// node --test tests/benchmarks/room-agent/complex-check.mjs
import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {cases} from './complex-fixture.mjs';

const root=mkdtempSync(join(tmpdir(),'complex-check-'));
after(()=>rmSync(root,{recursive:true,force:true}));
const runner=fileURLToPath(new URL('./complex.mjs',import.meta.url));
const toward=(id,targetId,distanceMm)=>({type:'move_toward',id,targetId,distanceMm});
const turn=id=>({type:'rotate_by',id,degrees:90});
const actions={
  arrange:[toward('sofa','table',450),turn('bench'),toward('chair','bench',600)],
  diagonal:[toward('chair','sofa',2500),toward('table','sofa',900)],
  study:[turn('table'),toward('bench','chair',750)],
};

function run(id,...args){
  const raw=execFileSync(process.execPath,[runner,id,...args],{encoding:'utf8',env:{...process.env,TMPDIR:root}});
  const data=raw&&JSON.parse(raw);
  assert.ok(!data?.error,data?.error);
  return data;
}

for(const arm of ['baseline','preload','prototype']) {
  for(const [name,scenario] of Object.entries(cases)) {
    const id=arm+'-'+name;
    test(id,()=>{
      run(id,'setup',arm,name,'fixture');
      const {context}=run(id,'begin');
      if(arm==='baseline'){
        assert.equal(context,undefined);
        run(id,'list_branches');
        assert.equal(run(id,'read_room').docs.editPath,'typed');
      }else{
        assert.equal(context.editPath,'typed');
        assert.equal(context.furniture.length,5);
      }
      const pairs=scenario.gaps.map(([a,b])=>[a,b]);
      if(arm==='prototype'){
        const clearances=pairs.map((instanceIds,i)=>{
          const minimumMm=scenario.gaps[i][2];
          return minimumMm===null?{instanceIds}:{instanceIds,minimumMm};
        });
        const nameOfTool=scenario.outcome==='preview'?'evaluate_room_edit':'apply_room_edit';
        const result=run(id,nameOfTool,JSON.stringify({actions:actions[name],clearances}));
        assert.equal(result.saved,scenario.outcome==='saved');
        assert.equal(result.status,scenario.outcome==='unchanged'?'blocked':'pass');
      }else{
        const edits=Object.entries(scenario.poses).map(([id,pose])=>({type:'move_furniture',id,pose}));
        const queries=pairs.map(instanceIds=>({type:'clearance',instanceIds}));
        const result=run(id,'evaluate_project_edits',JSON.stringify({edits,queries}));
        assert.equal(result.status,'pass');
        if(scenario.outcome==='saved')run(id,'apply_project_edits');
      }
      run(id,'finish',scenario.outcome,scenario.gaps.map(gap=>gap[3]+' mm').join(' and '));
      const report=run(id,'report');
      assert.equal(report.correct,true,JSON.stringify(report));
      assert.ok(report.prepareMs<=report.receiptMs&&report.receiptMs<=report.ms);
    });
  }
}
