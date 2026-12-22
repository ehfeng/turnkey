import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {MemoryImage,encodePng,decodePng} from 'image-in-browser';
import {draftDetail} from '../server/draft-detail.mjs';

function fixture() {
  const root=new THREE.Group(),material=new THREE.MeshStandardMaterial({vertexColors:true});
  root.position.set(2,3,-1);
  function add(name,geometry) {
    const mesh=new THREE.Mesh(geometry,material);
    mesh.name=name;
    mesh.position.set(.5,1,root.children.length*.25);
    mesh.rotateY(.5);
    root.add(mesh);
  }
  const profile=[[.22,0],[.2,.4],[.23,.55],[.08,.63],[.08,.67]].map(p=>new THREE.Vector2(...p));
  const shirt=new THREE.LatheGeometry(profile,96).scale(1,1,.13).toNonIndexed();
  const colors=new THREE.Float32BufferAttribute(new Float32Array(shirt.attributes.position.count*3),3);
  for(let i=0;i<colors.count;i++) colors.setXYZ(i,.7,shirt.attributes.uv.getY(i),.5);
  shirt.setAttribute('color',colors);
  add('rack-shirt',shirt);
  add('hook',new THREE.BufferGeometry().copy(new THREE.TorusGeometry(.03,.002,16,48,Math.PI*1.5)));
  add('rail',new THREE.BufferGeometry().copy(new THREE.SphereGeometry(.1,32,32)));
  return root.toJSON();
}

test('draft clothing simplifies triangle batches and indexed meshes, preserving the scene and vertex data',async()=>{
  const doc=fixture(),original=structuredClone(doc);
  const draft=await draftDetail(doc,{clothingNames:['hook'],clothingSuffixes:['-shirt']});
  assert.deepEqual(doc,original);
  assert.equal(draft.object,doc.object);
  assert.equal(draft.materials,doc.materials);
  assert.equal(draft.geometries[2],doc.geometries[2]);
  const source=new THREE.ObjectLoader().parse(doc),result=new THREE.ObjectLoader().parse(draft);
  for(const i of [0,1]) {
    const before=source.children[i],after=result.children[i];
    const full=before.geometry,light=after.geometry;
    assert.equal(light.uuid,full.uuid);
    assert.ok(light.attributes.position.count<full.attributes.position.count);
    assert.ok(light.index.count<(full.index?.count??full.attributes.position.count));
    assert.ok(light.index.array.every(j=>j<light.attributes.position.count));
    const a=new THREE.Box3().setFromObject(before),b=new THREE.Box3().setFromObject(after);
    assert.ok(a.min.distanceTo(b.min)<.005 && a.max.distanceTo(b.max)<.005);
    const tuples=geometry=>Array.from({length:geometry.attributes.position.count},(_,j)=>
      Object.values(geometry.attributes).flatMap(attr=>Array.from(attr.array.slice(j*attr.itemSize,(j+1)*attr.itemSize))).join(','));
    const vertices=new Set(tuples(full));
    assert.ok(tuples(light).every(tuple=>vertices.has(tuple)));
  }
});

test('unselected, shared, malformed and oversized geometries keep the verified original',async()=>{
  const doc=fixture();
  assert.equal(await draftDetail(doc),doc);
  doc.object.children[2].geometry=doc.object.children[0].geometry;
  const hook=doc.geometries[1];
  hook.data.index.array[0]=999999;
  const policy={clothingNames:['rack-shirt','hook']};
  assert.equal(await draftDetail(doc,policy),doc);
  hook.data.index.array[0]=0;
  hook.data.attributes.position.array.length=1500003;
  assert.equal(await draftDetail(doc,policy),doc);
});

const prefix='data:image/png;base64,';
const url=bytes=>prefix+Buffer.from(bytes).toString('base64');
function pixels() {
  const image=new MemoryImage({width:128,height:64,numChannels:4});
  for(let y=0;y<64;y++) for(let x=0;x<128;x++) image.setPixelRgba(x,y,x<64?240:32,60,140,x<64?255:128);
  return Buffer.from(encodePng({image}));
}

test('draft textures retain aspect ratio, colors, transparency and sampler settings',async()=>{
  const image={uuid:'map',url:url(pixels())};
  const doc={object:{},images:[image],textures:[{image:'map',repeat:[3,4],wrap:[1000,1000]}]};
  const draft=await draftDetail(doc,{maxTextureSize:32});
  assert.equal(doc.images[0],image);
  assert.equal(draft.textures,doc.textures);
  assert.equal(draft.images[0].uuid,'map');
  const reduced=decodePng({data:Buffer.from(draft.images[0].url.slice(prefix.length),'base64')});
  assert.deepEqual([reduced.width,reduced.height],[32,16]);
  assert.deepEqual(reduced.getPixel(2,2).toArray(),[240,60,140,255]);
  assert.deepEqual(reduced.getPixel(28,2).toArray(),[32,60,140,128]);
  assert.equal(await draftDetail(draft,{maxTextureSize:32}),draft);
});

test('damaged, oversized and unsupported image data remain untouched',async()=>{
  const huge=pixels(),corrupt=pixels();
  huge.writeUInt32BE(10000000,16);
  corrupt[corrupt.length-14]^=1;
  const images=[url(huge),url(corrupt),url(corrupt.subarray(0,30)),'data:image/jpeg;base64,abc',[]].map(url=>({url}));
  const doc={object:{},images};
  assert.equal(await draftDetail(doc,{maxTextureSize:16}),doc);
});
