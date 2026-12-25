import assert from 'node:assert/strict';
import test from 'node:test';
import {Group,Mesh,MeshStandardMaterial,Texture} from 'three';
import {applyRoomEnvironments} from '../preview/room-environment.mjs';

test('reflection profiles affect only the opted-in room and preserve original material settings when unloaded',()=>{
  const house=new Group(), room=new Group(), matte=new MeshStandardMaterial({metalness:0,envMapIntensity:2});
  const mirror=new MeshStandardMaterial({metalness:1,envMapIntensity:1.5});
  const wall=new Mesh(undefined,[matte,mirror]),neighbor=new Mesh(undefined,matte);
  room.userData.turnkeyRoomEnvironment={sigma:.035,matteScale:.25,reflectiveMetalness:.5};
  house.add(room,neighbor);room.add(wall);
  const texture=new Texture(),saved=wall.material;
  const restore=applyRoomEnvironments(house,sigma=>{assert.equal(sigma,.035);return texture;});
  assert.equal(wall.material[0].envMap,texture);
  assert.equal(wall.material[0].envMapIntensity,.5);
  assert.equal(wall.material[1].envMapIntensity,1.5);
  assert.equal(neighbor.material.envMap,null);
  const copies=wall.material;
  let disposed=0;
  for (const material of copies) material.addEventListener('dispose',()=>disposed++);
  const dispose=restore();
  assert.equal(wall.material,saved);assert.equal(matte.envMapIntensity,2);
  assert.equal(disposed,0,'the replacements can still reuse these shaders');
  dispose();
  assert.equal(disposed,2);
});
