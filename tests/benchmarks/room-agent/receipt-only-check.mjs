import assert from 'node:assert/strict';
import test from 'node:test';
import {confirmation,replay,trial} from './receipt-only.mjs';
import {expectedInputs} from './input-cases.mjs';
import {expectedHoldouts} from './spec-holdout.mjs';

test('one local MCP apply produces exact labels, order and measured gaps for all three conditional saves',async()=>{
  const gaps={
    arrange:'sofa–table 1350 mm and bench–chair 1800 mm',
    aisles:'bench–sofa 2100 mm and chair–table 2500 mm',
    corner:'sofa–table 900 mm and table–chair 2300 mm',
  };
  for(const [name,text] of Object.entries(gaps)){
    assert.deepEqual(await replay(name,expectedInputs[name]),{
      saved:true,reply:'Saved all three edits. Proposed gaps were '+text+'.',
    });
  }
});

test('a missed guard leaves history unchanged and describes the proposed measurements',async()=>{
  assert.deepEqual(await replay('blocked',expectedHoldouts.blocked),{
    saved:false,reply:'Nothing was saved. Proposed gaps were sofa–table 1450 mm and bench–chair 1250 mm (below the 1251 mm minimum).',
  });
  const row=await trial('blocked',expectedHoldouts.blocked);
  for(const change of [r=>r.saved=true,r=>r.revisionId='wrong',r=>r.issues[0].kind='collision',
    r=>r.issues[0].distanceMm++,r=>r.clearances[1].met=true,r=>r.displayMode='preview']){
    const copy=structuredClone(row);
    change(copy.result);
    assert.throws(()=>confirmation(copy));
  }
});

test('reject ambiguous, wrong-target and incomplete commands before applying anything',async()=>{
  await assert.rejects(replay('ambiguous',null));
  for(const change of [c=>c.actions.reverse(),c=>c.actions[0].targetId='bench',c=>c.clearances.pop(),
    c=>c.clearances[0].minimumMm--,c=>c.branch='elsewhere']){
    const input=structuredClone(expectedInputs.arrange);
    change(input);
    await assert.rejects(replay('arrange',input));
  }
});

test('no automated confirmation for warnings, unknowns, mismatched receipts or changed scope',async()=>{
  const row=await trial('arrange',expectedInputs.arrange);
  for(const change of [r=>r.warnings.push({}),r=>r.counts.warnings++,r=>r.issues.push({}),
    r=>r.truncated=true,r=>r.status='conflict',r=>r.saved=false,r=>r.projectId='another',
    r=>r.baseRevisionId='wrong',r=>r.headRevisionId='later',r=>r.context.stale=true,
    r=>r.context.incomplete=true,r=>r.context.canEdit=false,r=>r.context.branch='other',
    r=>r.edits[0].pose.xMm++,r=>r.affectedObjectIds.pop(),r=>r.units='cm',
    r=>r.clearances[0].status='unknown',r=>r.clearances.reverse(),r=>r.clearances.pop(),
    r=>r.clearances[1].distanceMm=null,r=>r.clearances[0].minimumMm--]){
    const copy=structuredClone(row);
    change(copy.result);
    assert.throws(()=>confirmation(copy));
  }
});
