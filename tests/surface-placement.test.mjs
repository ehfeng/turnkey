import test from 'node:test';
import assert from 'node:assert/strict';
import {poseOnSurface} from '../preview/surface-placement.mjs';
import {validateProjectModel} from '../shared/project-model.mjs';

test('a click on a retained wall face yields a supported sconce in its room and level frame',()=>{
  const model={schemaVersion:1,placementValidationVersion:1,levels:[{id:'top',name:'Top',elevationMm:3000}],
    rooms:[{id:'study',name:'Study',levelId:'top',originMm:[1500,1000],yawDeg:90,polygonMm:[[0,50],[3000,50],[3000,3000],[0,3000]]}],
    walls:[{id:'south',roomIds:['study'],startMm:[0,0],endMm:[3000,0],thicknessMm:100,heightMm:2700}],openings:[]};
  const catalog={assets:[{id:'sconce',placementEnvelope:{support:'wall',minMm:[-50,-20,-80],maxMm:[50,60,80]}}]};
  const state={model:{...model,meshes:[{id:'old-wall',replaces:{group:'walls',id:'south'}}]},catalog};
  const pose=poseOnSurface(state,{kind:'mesh',id:'old-wall',point:[1.2,4.4,-.05]},'study','sconce');
  assert.deepEqual(pose.wallMount,{wallId:'south',side:'left'});assert.equal(Math.round(pose.zMm),1400);
  validateProjectModel(model,{}, {instances:[{id:'lamp',assetRevision:'sconce',...pose}]},catalog);
  assert.throws(()=>poseOnSurface(state,{kind:'room',id:'study',point:[1.2,3,-1]},'study','sconce'),/wall face/);
});
