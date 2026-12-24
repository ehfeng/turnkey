import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import * as THREE from 'three';
import {createHouseModelScene} from 'turnkey/house-model';
import {sampleApartment} from '../hosted/public-model.mjs';
import {publicGeometry,publicProjection} from '../hosted/worker-projection.mjs';
import {createFloorCover} from '../preview/floor-focus.mjs';
import {mallornHouseState} from '../server/mallorn-house.mjs';
import {createRetainedProjectBlobs} from '../server/project-coordinator-assets.mjs';
import {validateNativePreview} from '../server/project-native-preview.mjs';

function fixture(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const sql={exec:(query,...args)=>db.prepare(query).all(...args)};
  const files=new Map();
  const bucket={
    put(key,bytes) { files.set(key,bytes); },
    get(key) { const body=files.get(key); return {size:body.byteLength,body}; },
  };
  return createRetainedProjectBlobs({projectId:'pavilion',sql,bucket});
}

test('each Mallorn layout gets independent furniture, the full catalog and the original geometry',async t=>{
  const bundle=JSON.parse(JSON.stringify(sampleApartment()));
  const initial=JSON.stringify(bundle);
  for (const layout of ['fireside','table-for-eight']) {
    const retained=fixture(t);
    const state=await mallornHouseState(bundle,retained,layout);
    validateNativePreview(state,retained);
    assert.deepEqual(state.design,layout==='fireside'?bundle.state.design:bundle.alternate);
    const furniture=new Set([...bundle.state.design.instances,...bundle.alternate.instances].map(item=>item.assetRevision));
    assert.deepEqual(new Set(state.catalog.assets.map(asset=>asset.id)),furniture);
    for (const {sha256} of bundle.state.catalog.assets) assert.equal(retained.info(sha256).mimeType,'application/json');
    const {scene,hashes}=publicProjection(state);
    const assets=new Map();
    for (const hash of hashes) {
      const document=await new Response((await retained.get(hash)).body).json();
      assets.set(hash,new THREE.ObjectLoader().parse(publicGeometry(document)));
    }
    for (const {id,sha256} of scene.catalog.assets) assets.set(id,assets.get(sha256));
    const model=createHouseModelScene({THREE,resolveAsset:id=>assets.get(id)});
    t.after(()=>model.dispose());
    const root=model.update(scene.model,scene);
    assert.deepEqual(root.userData.unavailableAssetIds,[]);
    const tree=new THREE.Box3();
    const geometries=new Set();
    for (const {id} of scene.model.levels) {
      model.update(scene.model,{...scene,levelId:id});
      const trunk=root.getObjectByName('mesh:tree-'+id+'-section');
      tree.expandByObject(trunk);
      trunk.traverse(node=>{if (node.geometry) geometries.add(node.geometry.uuid);});
      const hideCover=createFloorCover();
      const covers=[];
      root.traverse(node=>{if(node.userData.roof) covers.push(node);});
      assert.equal(covers.length,1);
      hideCover(root);
      assert.equal(covers[0].visible,false);
      assert.ok(trunk.visible);
      hideCover(null);
      assert.ok(covers[0].visible);
    }
    assert.deepEqual(geometries,new Set(bundle.scenery.geometries.map(row=>row.uuid)));
    assert.deepEqual(tree,new THREE.Box3().setFromObject(new THREE.ObjectLoader().parse(bundle.scenery)));
    for (const {id} of scene.model.rooms) {
      model.update(scene.model,{...scene,roomId:id});
      assert.deepEqual(root.userData.unavailableAssetIds,[]);
      const visible=root.children.filter(node=>node.userData.kind==='furniture').map(node=>node.userData.itemId);
      assert.deepEqual(visible,state.design.instances.filter(item=>item.roomId===id).map(item=>item.id));
    }
    state.design.instances[0].xMm+=100;
    state.model.rooms[0].name='Personal study';
    state.catalog.assets[0].name='Custom sofa';
    assert.equal(JSON.stringify(bundle),initial);
  }
});

test('the native projector keeps only boolean roof flags from private roof metadata',()=>{
  const roof=new THREE.Group();
  roof.userData={roof:true,owner:'private'};
  assert.deepEqual(publicGeometry(roof.toJSON()).object.userData,{roof:true});
  roof.userData={roof:'private'};
  assert.deepEqual(publicGeometry(roof.toJSON()).object.userData,{});
});
