import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {bindReviewFixtures} from '../preview/review-fixtures.mjs';

test('a captured fixture moves only its leaf and retains independent lamp materials',()=>{
  const root=new THREE.Group(),entry=new THREE.Group(),asset=new THREE.Group(),leaf=new THREE.Group();
  const shade=new THREE.Mesh(new THREE.BoxGeometry(),new THREE.MeshStandardMaterial({emissive:0xffeeee}));
  const stationary=shade.clone(),lamp=new THREE.PointLight(0xffffff,3);
  const jamb=new THREE.Mesh(new THREE.BoxGeometry(),new THREE.MeshBasicMaterial());
  entry.userData.entityId='canal-threshold';
  asset.userData.reviewFixtureAsset='captured-entry';
  root.add(entry);entry.add(asset);asset.add(jamb,leaf,shade,lamp,stationary);leaf.add(new THREE.Mesh());
  const records={'captured-entry':[
    {kind:'door',id:'fold',label:'East screen',initial:1,targets:[[1]],tracks:[
      {path:[1],closed:[0,0,0,0,0,0,1],open:[.7,0,0,0,0,0,1]}],
      endStates:[{path:[1,0],closed:[1,true],open:[0,true]}]},
    {kind:'light',id:'lamp',label:'Stair lantern',targets:[[2]],lights:[[3]],emitters:[{path:[2],intensity:2}]},
  ]};
  const result=bindReviewFixtures(root,records);
  const [door,light]=result.fixtures;
  assert.equal(result.targets.get(leaf),door);
  door.apply(1);assert.equal(leaf.position.x,.7);assert.equal(leaf.children[0].layers.mask,0);
  door.apply(.5);assert.equal(leaf.position.x,.35);assert.equal(leaf.children[0].layers.mask,1);
  assert.equal(jamb.position.x,0);assert.equal(jamb.layers.mask,1);
  light.apply(0);assert.equal(lamp.visible,false);assert.equal(shade.material.emissiveIntensity,0);
  assert.equal(stationary.material.emissiveIntensity,1);
  light.apply(1);assert.equal(lamp.visible,true);assert.equal(shade.material.emissiveIntensity,2);
  result.dispose();assert.equal(shade.material,stationary.material);
  assert.equal(bindReviewFixtures(root,{}).fixtures.length,0);
  assert.equal(bindReviewFixtures(root,{'captured-entry':[{...records['captured-entry'][0],targets:[[49]]}]}).fixtures.length,0);
});
