import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {BufferAttribute, BufferGeometry, Group, InterleavedBuffer, InterleavedBufferAttribute, Mesh, Vector3} from 'three';
import {validatePendingPlacements} from '../server/retained-placements.mjs';

function mesh(position, index) {
  const geometry=new BufferGeometry().setAttribute('position',position);
  if(index) geometry.setIndex(index);
  return new Mesh(geometry);
}

function capture(...children) {
  const fixture=new Group();
  fixture.userData.itemId='lathe';
  fixture.add(...children);
  fixture.updateMatrixWorld(true);
  return {document:fixture.toJSON(),pendingPlacements:[{meshId:'workshop',roomId:'shed',itemId:'lathe'}]};
}

test('batched placement signatures match the original vertex stream across full batches and mesh tails',t=>{
  const packed=count=>new BufferAttribute(Float32Array.from({length:3*count},(_,i)=>Math.sin(i/11)),3);
  const indexed=mesh(packed(17),Array.from({length:3072},(_,i)=>i*7%17));
  indexed.rotation.y=.42;
  indexed.position.set(4,3,-2);
  const tail=mesh(packed(1026));
  tail.visible=false;
  const ties=mesh(new BufferAttribute(new Float64Array([-.5e-6,.5e-6,-1.5e-6,0,-.1e-6,0,1.5e-6,-2e-6,0]),3));
  const children=[mesh(packed(1023)),indexed,tail,ties];
  const retained=capture(...children);

  // Compare both digests with the vertex-at-a-time format. Comparing only
  // before and after could miss a byte-order or rounding change in both.
  const reference=createHash('sha256').update('1');
  const bytes=Buffer.alloc(24);
  for(const child of children) {
    const {index,attributes:{position}}=child.geometry;
    const count=index?.count??position.count;
    reference.update(JSON.stringify([child.visible,count]));
    for(let i=0;i<count;i++) {
      const point=new Vector3().fromBufferAttribute(position,index?index.getX(i):i).applyMatrix4(child.matrixWorld);
      point.toArray().forEach((n,axis)=>bytes.writeDoubleLE(Math.round(n*1e6)||0,axis*8));
      reference.update(bytes);
    }
  }
  const expected=reference.digest('hex');
  const prototype=Object.getPrototypeOf(reference);
  const digest=t.mock.method(prototype,'digest');
  const update=t.mock.method(prototype,'update');
  validatePendingPlacements(retained,retained.document);
  assert.deepEqual(digest.mock.calls.map(call=>call.result),[expected,expected]);
  assert.ok(update.mock.callCount()<100,'avoid a hash update per vertex');
});

test('normalized and interleaved source positions retain the same shape as packed floats',()=>{
  const coordinates=[1,0,-1, 0,1,0, -1,0,1];
  const retained=capture(mesh(new BufferAttribute(Float32Array.from(coordinates),3)));
  const normalized=new BufferAttribute(Int16Array.from(coordinates,n=>n*32767),3,true);
  const data=new InterleavedBuffer(Float32Array.of(9,1,0,-1, 8,0,1,0, 7,-1,0,1),4);
  const interleaved=new InterleavedBufferAttribute(data,3,1);
  for(const attribute of [normalized,interleaved]) {
    validatePendingPlacements(retained,capture(mesh(attribute)).document);
    attribute.setX(1,1);
    assert.throws(()=>validatePendingPlacements(retained,capture(mesh(attribute)).document),/support.*lathe/);
  }
});

test('changes and invalid vertices on either side of a batch boundary are detected',()=>{
  const positions=new BufferAttribute(new Float32Array(1026*3),3);
  const retained=capture(mesh(positions));
  for(const i of [1023,1024,1025]) {
    positions.setZ(i,1);
    assert.throws(()=>validatePendingPlacements(retained,capture(mesh(positions)).document),/support.*lathe/);
    positions.setZ(i,NaN);
    assert.throws(()=>validatePendingPlacements(retained,capture(mesh(positions)).document),/Invalid vertex.*lathe/);
    positions.setZ(i,0);
  }
  assert.throws(()=>validatePendingPlacements(retained,capture(mesh(positions,[0,1,1026])).document),/Invalid vertex.*lathe/);
});
