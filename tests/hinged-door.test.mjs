import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { hingedDoorHit, setHingedDoorPosition, validHingedDoor } from '../lib/doors.mjs';
import {publicGeometry} from '../hosted/worker-projection.mjs';

test('serialized inward hinge pivots around its authored jamb and reverses', () => {
  const hinge = new THREE.Group();
  hinge.position.set(1, 0, 2);
  hinge.userData.hingedDoor = {position:0, angleRad:-Math.PI/2, closedRotationY:0};
  const panel = new THREE.Mesh(new THREE.BoxGeometry(.9,2,.04), new THREE.MeshBasicMaterial());
  panel.position.set(-.45,1,0);
  hinge.add(panel);
  setHingedDoorPosition(hinge, 0);
  const loaded = new THREE.ObjectLoader().parse(publicGeometry(hinge.toJSON()));
  assert.deepEqual(hingedDoorHit(loaded.children[0]), {group:loaded, side:1, hinged:true});
  setHingedDoorPosition(loaded, 1);
  assert.deepEqual(loaded.position.toArray(), [1,0,2]);
  assert.ok(Math.abs(loaded.children[0].getWorldPosition(new THREE.Vector3()).z-1.55)<1e-8);
  setHingedDoorPosition(loaded, 0);
  assert.ok(Math.abs(loaded.children[0].getWorldPosition(new THREE.Vector3()).x-.55)<1e-8);
  assert.equal(loaded.userData.hingedDoor.position,0);
  assert.equal(validHingedDoor({...loaded.userData.hingedDoor, position:2}),false);
  assert.throws(()=>setHingedDoorPosition(loaded,-1),RangeError);
});
