import test from 'node:test';
import assert from 'node:assert/strict';
import { BoxGeometry, Group, Mesh, MeshBasicMaterial } from 'three';
import { validatePendingPlacements } from '../server/retained-placements.mjs';

test('captured fixtures retain their physical identity until a new shape or transform declares support',()=>{
  const room=new Group(), furniture=new Group();
  const stool=new Mesh(new BoxGeometry(.4,.5,.4),new MeshBasicMaterial());
  stool.userData.itemId='bench';
  furniture.add(stool);room.add(furniture);
  const doc=()=>{room.updateMatrixWorld(true);return structuredClone(room.toJSON());};
  const retained={document:doc(),pendingPlacements:[{meshId:'gallery',itemId:'bench',roomId:'gallery'}]};
  stool.material.color.set(0x224455);
  assert.doesNotThrow(()=>validatePendingPlacements(retained,doc()));
  furniture.position.y=.02;
  assert.throws(()=>validatePendingPlacements(retained,doc()),/support.*bench/);
  stool.userData.turnkeyPlacement={id:'bench',support:'floor'};
  assert.doesNotThrow(()=>validatePendingPlacements(retained,doc()));
  delete stool.userData.itemId;
  assert.throws(()=>validatePendingPlacements(retained,doc()),/mapped identity.*bench/);
  furniture.userData={itemId:'bench',turnkeyRemovedPlacement:'bench'};
  assert.throws(()=>validatePendingPlacements(retained,doc()),/Remove all geometry.*bench/);
  furniture.remove(stool);
  assert.doesNotThrow(()=>validatePendingPlacements(retained,doc()));
});
