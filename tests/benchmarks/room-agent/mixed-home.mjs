// Combine the rooms on one synthetic level for the hosted pilot. Shift the
// galley on the level without changing room-local measurements or furniture.
import {checkNativePaintScene} from './finish-cases.mjs';
import {cases,packet,compile} from './mixed-study.mjs';
import assert from 'node:assert/strict';
import {applyModelOperations} from '../../../shared/project-model.mjs';
import {openFixture} from './fixture.mjs';

export function mixedHome() {
  const env=openFixture(':memory:','oak',state=>{
    for(const key of ['paint','add','swap'])cases[key].setup(state);
    const room=state.model.rooms.find(r=>r.id===cases.swap.roomId);
    room.originMm[0]+=6000;
    for(const point of room.polygonMm) point[0]+=6000;
    // The authored trim in the local test uses a synthetic THREE mesh.
    // Hosted tests use the native cutout without an unresolvable asset.
    delete state.model.meshes;
  });
  try {
    const {model,catalog,design}=env.state();
    return {model,catalog,design};
  } finally {env.db.close();}
}

export function pilotPacket(name,room,assets) {
  const p=packet('fit',name,room,assets);
  if(name==='paint') p.request=p.request.replace('window, oak trim, and','window and');
  return p;
}

// For a hosted run, only forward proposals that also pass the independent
// oracle on a private copy of the exact synthetic starting state.
export function checkHosted(name,before,after) {
  if(name==='paint') {
    // The hosted seed has a native window and no simulated THREE trim asset.
    const expected=structuredClone(before),actual=structuredClone(after);
    expected.model.walls.find(w=>w.id==='breezeway-wall-0').finishId='sage';
    for(const state of [expected,actual])state.model.walls.sort((a,b)=>a.id.localeCompare(b.id));
    assert.deepEqual(actual,expected);
    checkNativePaintScene(before,after);
  } else if(name==='tweak'){
    const expected=structuredClone(before);
    const table=expected.design.instances.find(i=>i.assetRevision==='meadow');
    assert.equal(table.xMm,3500);
    table.xMm=3550;
    assert.deepEqual(after,expected);
  } else cases[name].check(before,after);
}
export function dispatch(name,proposal,before) {
  const command=compile('fit',name,proposal,before);
  assert.equal(!command,name==='tight');
  if(name==='tweak'){
    const table=before.design.instances.find(i=>i.assetRevision==='meadow');
    const {id}=table;
    assert.deepEqual(command.args.actions,[{type:'move_toward',id,targetId:'bookcase',distanceMm:50}]);
    const pairs=command.args.clearances.map(c=>{
      assert.equal(c.minimumMm,150);
      return [...c.instanceIds].sort().join('/');
    }).sort();
    assert.deepEqual(pairs,['bookcase','sofa'].map(k=>[k,id].sort().join('/')).sort());
  } else checkHosted(name,before,command?applyModelOperations(before,command.args.edits):before);
  return command;
}
