// Narrow native case. A typed wall, a retained window and two existing finishes.
// Removing a wall cascades to openings. The oracle must catch even a valid save
// that loses the window. Do not generalize this to imported wall meshes, where
// changing finishId can select the typed fallback and lose the authored detail.
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {createHouseModelScene} from '../../../lib/house-model.mjs';

const roomId='breezeway',target=roomId+'-wall-0';
const ivory='#f1eadc',sage='#92a88c',trim='#705239';

function setup({model}) {
  model.finishes=[{id:'linen',name:'Linen',color:ivory},{id:'sage',name:'Sage',color:sage}];
  // get_room_context returns only referenced finishes. The opposite wall
  // provides the existing swatch. The side walls share the original paint.
  for (const wall of model.walls) wall.finishId=wall.id===roomId+'-wall-2'?'sage':'linen';
  const {startMm,endMm,thicknessMm}=model.walls.find(w=>w.id===target);
  const window={id:'garden-window',kind:'window',wallId:target,
    offsetMm:1300,widthMm:1400,sillMm:900,heightMm:1200};
  model.openings.push(window);
  model.meshes=[{id:'oak-frame',levelId:'stone',assetRevision:'oak-trim',editableParameters:[],
    positionMm:[2000,0,900],replaces:{group:'openings',id:window.id,record:structuredClone(window),
      wallFrame:{startMm,endMm,thicknessMm}}}];
}

function check(before,after) {
  const expected=structuredClone(before),actual=structuredClone(after);
  expected.model.walls.find(w=>w.id===target).finishId='sage';
  // Native replacement appends the wall to the array. All persisted fields,
  // IDs, openings, shared swatches and untouched furniture must match.
  for (const state of [expected,actual]) state.model.walls.sort((a,b)=>a.id.localeCompare(b.id));
  assert.deepEqual(actual,expected);
  checkScene(before.model,after.model,true);
}

// Consume the actual saved native states. Hosted fixtures have a typed window
// cutout but no imported trim asset. A single live scene tests update behavior.
export function checkNativePaintScene(before,after) {
  checkScene(before.model,after.model,false);
}

function checkScene(before,after,withTrim) {
  // Resolve an actual trim mesh and update the same scene to catch stale paint
  // and lost window cutouts, even when the saved finish label looks right.
  const sill=withTrim?new THREE.Mesh(new THREE.BoxGeometry(1.4,.04,.18),new THREE.MeshStandardMaterial({color:trim})):null;
  const scene=createHouseModelScene({THREE,resolveAsset:id=>id==='oak-trim'?sill:null});
  try {
    for (const model of [before,after]) {
      const root=scene.update(model);
      assert.deepEqual(root.userData.unavailableAssetIds,[]);
      if (sill) {
        const frame=root.getObjectByName('mesh:oak-frame')?.children[0];
        assert.equal(frame?.geometry,sill.geometry);
        assert.equal('#'+frame.material.color.getHexString(),trim);
      }
      const palette=[model===before?ivory:sage,ivory,sage,ivory];
      for (const [i,color] of palette.entries()) {
        const solids=root.getObjectByName('wall:'+roomId+'-wall-'+i).children;
        if (i===0) {
          // Four wall segments around the garden window, expressed as
          // [left,bottom,right,top] in millimeters in the wall frame.
          const bounds=solids.map(({position:{x,y},geometry:{parameters:{width,height}}})=>
            [x-width/2,y-height/2,x+width/2,y+height/2].map(v=>Math.round(v*1000)));
          bounds.sort((a,b)=>a[0]-b[0]||a[1]-b[1]);
          assert.deepEqual(bounds,[[0,0,1300,2600],[1300,0,2700,900],
            [1300,2100,2700,2600],[2700,0,4000,2600]]);
        } else assert.equal(solids.length,1);
        for (const solid of solids) assert.equal('#'+solid.material.color.getHexString(),color);
      }
    }
  } finally {
    scene.dispose();sill?.geometry.dispose();sill?.material.dispose();
  }
}

export const cases={paint:{roomId,setup,check,
  request:'Paint the wall with the garden window to match the sage wall opposite. Save just that paint change. Keep the window, oak trim, and all other surfaces intact.',
}};
