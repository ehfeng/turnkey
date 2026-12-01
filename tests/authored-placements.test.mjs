import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {measuredProceduralPlacements,validateProceduralPlacements} from '../server/authored-placements.mjs';

test('procedural couch actual transforms are validated alongside other visible furniture',()=>{
  const room={id:'loft',name:'Loft',levelId:'upper',originMm:[1000,2000],yawDeg:90,polygonMm:[[-3000,1000],[3000,1000],[3000,6000],[-3000,6000]]};
  const model={schemaVersion:1,placementValidationVersion:1,levels:[{id:'upper',name:'Upper',elevationMm:4000}],rooms:[room],walls:[],openings:[]};
  const state={model,design:{instances:[]},catalog:{assets:[]},records:{}};
  const make=(id,height)=>{
    const couch=new THREE.Mesh(new THREE.BoxGeometry(1,1,1),new THREE.MeshStandardMaterial());
    couch.position.set(0.5,height,-0.5);couch.userData.turnkeyPlacement={id,support:'floor'};
    couch.updateMatrixWorld(true);
    return measuredProceduralPlacements(model,{roomId:'loft',positionMm:[1000,2000,0],yawDeg:90},couch.toJSON())[0];
  };
  const valid=make('sofa',0.5);validateProceduralPlacements(state,[valid]);
  assert.throws(()=>validateProceduralPlacements(state,[make('sofa',0.7)]),error=>error.details.kind==='floor_contact'&&Math.round(error.details.gapMm)===200);
  assert.throws(()=>validateProceduralPlacements(state,[valid,make('bench',0.5)]),error=>error.details.kind==='solid_overlap');
  const diagnostics=[];
  validateProceduralPlacements(state,[make('sofa',0.7),make('bench',0.7)],diagnostics);
  assert.deepEqual(diagnostics.map(issue=>issue.kind),['floor_contact','floor_contact','solid_overlap']);
  assert.throws(()=>validateProceduralPlacements(state,[valid,valid],[]),/Duplicate physical instance/);
  const captured=new THREE.Mesh(new THREE.BoxGeometry(1,1,1),new THREE.MeshStandardMaterial());
  captured.userData.itemId='unmeasured-bench';captured.position.set(.5,.502,-.5);captured.updateMatrixWorld(true);
  const pending=measuredProceduralPlacements(model,{id:'capture',roomId:'loft',positionMm:[1000,2000,0],yawDeg:90},
    captured.toJSON(),[{roomId:'loft',itemId:'unmeasured-bench'}]);
  validateProceduralPlacements(state,pending);
  assert.throws(()=>validateProceduralPlacements(state,[valid,...pending]),error=>error.details.kind==='solid_overlap');
});
