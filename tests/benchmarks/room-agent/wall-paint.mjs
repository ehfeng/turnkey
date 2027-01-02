// Local benchmark only. Submit this batch atomically against the same pinned
// revision used for expansion. Never remove a wall in a separate request.
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {applyModelOperations} from '../../../shared/project-model.mjs';

export const guide='Repaint one typed wall using an existing finish. Return {"paint":{"wall":"wall ID","finish":"finish ID"}}. Keep its openings and trim.';

export function expand(state,roomId,command) {
  const {model,design}=state;
  const {wall:id,finish}=command.paint;
  assert.deepEqual(command,{paint:{wall:id,finish}},'Expected only paint.wall and paint.finish');
  const wall=model.walls.find(w=>w.id===id);
  assert.ok(wall && wall.roomIds.length===1 && wall.roomIds[0]===roomId,'Expected a wall exclusive to this room');
  assert.ok(finish!==wall.finishId && model.finishes?.some(f=>f.id===finish),'Choose a different existing finish');
  assert.ok(wall.boundaryAttachments===undefined && !design.instances.some(i=>i.wallMount?.wallId===id),
    'Cannot reconstruct a wall with attachments');

  const openings=model.openings.filter(o=>o.wallId===id);
  // An imported wall can drop its authored details when its finish ID changes.
  // Restrict this experiment to typed geometry and known opening details.
  for (const mesh of model.meshes??[]) {
    const b=mesh.replaces;
    if (b?.group==='walls' && b.id!==id && mesh.wallId===undefined) continue;
    assert.ok(b?.group==='openings' && mesh.wallId===undefined,'Unsupported wall mesh or attachment');
    const opening=model.openings.find(o=>o.id===b.id);
    assert.ok(opening && opening.wallId===b.record?.wallId,'Unknown retained opening');
    if (opening.wallId===id) {
      assert.deepEqual(b.record,opening,'Mismatched opening detail');
      const {startMm,endMm,thicknessMm}=wall;
      assert.deepEqual(b.wallFrame,{startMm,endMm,thicknessMm},'Mismatched opening frame');
    }
  }
  const edits=[{type:'remove_wall',id},{type:'add_wall',...structuredClone(wall),finishId:finish}];
  for (const {kind,...opening} of structuredClone(openings)) {
    assert.ok(kind==='window'||kind==='door','Unsupported opening');
    edits.push({type:'add_'+kind,...opening});
  }
  // Refuse unknown wall/opening fields, invalid dimensions and oversized batches
  // before dispatch. Check that reconstruction changes only the finish, ignoring
  // the order in which stable wall and opening IDs were inserted.
  const result=applyModelOperations(state,edits).model;
  const expected=structuredClone(model);
  expected.walls.find(w=>w.id===id).finishId=finish;
  for (const m of [result,expected]) for (const key of ['walls','openings']) {
    m[key].sort((a,b)=>a.id.localeCompare(b.id));
  }
  assert.deepEqual(result,expected);
  return edits;
}

if (process.argv[1]===fileURLToPath(import.meta.url)) {
  const {openFixture}=await import('./fixture.mjs');
  const {cases:{paint}}=await import('./finish-cases.mjs');
  const env=openFixture(':memory:','oak',paint.setup);
  try {
    const state=env.state(),{roomId}=paint;
    const wall=state.model.openings[0].wallId;
    const finish=state.model.walls.find(w=>w.finishId!==state.model.walls.find(t=>t.id===wall).finishId).finishId;
    const command={paint:{wall,finish}};
    const edits=expand(state,roomId,command);
    assert.deepEqual(state,env.state());
    paint.check(state,applyModelOperations(state,edits));
    assert.throws(()=>expand(state,roomId,{paint:{wall,finish:'absent'}}),/existing finish/);
    for (const mutate of [
      m=>m.meshes.push({replaces:{group:'walls',id:wall}}),
      m=>m.walls.find(w=>w.id===wall).roomIds.push('other'),
      m=>m.walls.find(w=>w.id===wall).boundaryAttachments=[{}],
      m=>m.openings[0].kind='unsupported',
      m=>m.openings[0].extraDetail=true,
    ]) {
      const copy=structuredClone(state);
      mutate(copy.model);
      assert.throws(()=>expand(copy,roomId,command));
    }
  } finally { env.db.close(); }
}
