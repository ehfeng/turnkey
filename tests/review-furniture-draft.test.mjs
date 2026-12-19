import assert from 'node:assert/strict';
import test from 'node:test';
import {publicProjection} from '../hosted/worker-projection.mjs';
import {furnitureBase, furnitureChanges, furnitureSnapshot, readFurnitureHistory} from '../preview/review-furniture-draft.mjs';

const chair={id:'seat',assetRevision:'woven',roomId:'well',xMm:1000,yMm:800,zMm:0,yawDeg:0};
const base={catalog:{assets:[{id:'woven',sha256:'a'.repeat(64)}]},design:{instances:[chair]}};
const move=(id,pose)=>({type:'move_furniture',id,pose});
const place=instance=>({type:'place_furniture',instance});
const remove=id=>({type:'remove_furniture',id});

test('many gestures save one final placement per changed item and omit abandoned experiments',()=>{
  const steps=[{edits:[place({...chair,id:'extra'}),place({...chair,id:'spare'})]}];
  for(let i=0;i<120;i++)steps.push({edits:[move('extra',{xMm:1800+i})]});
  steps.push({edits:[remove('spare'),move('seat',{yawDeg:90}),move('seat',{roomId:'hall'})]});
  const next=furnitureSnapshot(base,steps);
  assert.equal(next.edits.length,125);
  assert.deepEqual(furnitureChanges(base.design,next.design),[
    move('seat',{roomId:'hall',yawDeg:90}),place({...chair,id:'extra',xMm:1919}),
  ]);
  assert.equal(chair.yawDeg,0);
  assert.deepEqual(furnitureChanges(base.design,furnitureSnapshot(base,[{edits:[move('seat',{xMm:200}),move('seat',{xMm:1000})]}]).design),[]);
});

test('preserve imports and order from an older tab and allow undo after accepting a replacement',()=>{
  const product={asset:{id:'light'}};
  const edits=[move('seat',{xMm:300}),place({...chair,id:'lamp',assetRevision:'light'})];
  const {undo}=readFurnitureHistory({steps:['edit','import','edit'],imports:[product],edits});
  const shared={replace:true,edits:[remove('seat')]};
  const current=furnitureSnapshot(base,[...undo,shared]);
  assert.deepEqual(current.imports,[]);
  assert.deepEqual(current.design.instances,[]);
  assert.deepEqual(furnitureSnapshot(base,undo).edits,edits);
  assert.deepEqual(furnitureSnapshot(base,undo.slice(0,2)).imports,[product]);
  assert.deepEqual(furnitureSnapshot(base,undo.slice(0,1)).imports,[]);
});

test('reuse compiled geometry through projected aliases and retain a supporting instance',()=>{
  const stool={...chair,id:'step',supportInstanceId:chair.id,zMm:440};
  const design={instances:[chair,stool]};
  const compiled='b'.repeat(64);
  const {scene}=publicProjection({model:{},design,catalog:{assets:[{id:'woven',sha256:compiled}]}});
  assert.equal(scene.design.instances[1].supportInstanceId,chair.id);
  assert.notEqual(scene.design.instances[0].assetRevision,chair.assetRevision);
  const loaded=furnitureBase({design,catalog:base.catalog},scene);
  assert.equal(loaded.catalog.assets[0].sha256,compiled);
  assert.equal(loaded.catalog.assets[0].id,chair.assetRevision);
  assert.notEqual(loaded.catalog.assets[0].sha256,base.catalog.assets[0].sha256);
});

test('changing the asset with the same ID preserves both remove and place on Save',()=>{
  const replacement={...chair,assetRevision:'oak'};
  assert.deepEqual(furnitureChanges(base.design,{instances:[replacement]}),[remove('seat'),place(replacement)]);
});
