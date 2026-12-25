import {sha256Hex as digest} from '../shared/digest.mjs';
import {projectError} from '../shared/project.mjs';
import {nativeRenderer} from './project-native-preview.mjs';

const encoder = new TextEncoder();
const encode = document => encoder.encode(JSON.stringify(document));

// The demo draws the tree outside the model. Turn its world-space sections
// into retained level details so the native viewer can isolate each floor.
function treeSection(scenery,level,levels) {
  const name='trunk-'+level.id;
  const children=scenery.object.children.filter(node=>
    node.name===name || (node.name==='trunk-crown' && level===levels.at(-1)) ||
    ((!node.name || node.name==='trunk-base') && level===levels[0]));
  if (!children.some(node=>node.name===name)) throw Error('Missing tree section for '+level.id);
  const geometries=new Set(),materials=new Set();
  function collect(node) {
    geometries.add(node.geometry);
    materials.add(node.material);
    node.children?.forEach(collect);
  }
  children.forEach(collect);
  // A name ending in "roof" marks removable cover geometry on a focused floor.
  const sections=children.map(node=>node.name===name?{...node,name:name+'-section'}:node);
  return {...scenery,object:{...scenery.object,children:sections},
    geometries:scenery.geometries.filter(row=>geometries.has(row.uuid)),
    materials:scenery.materials.filter(row=>materials.has(row.uuid))};
}

// Only the packaged sample supplies geometry. Retain both furniture sets so
// either layout can be redesigned using every piece from the public project.
export async function mallornHouseState({state,alternate,blobs,scenery},retained,layout='fireside') {
  if (layout!=='fireside' && layout!=='table-for-eight') throw projectError(400,'invalid_layout','Choose a Mallorn House layout.');
  const {model,catalog,design}=structuredClone({model:state.model,catalog:state.catalog,
    design:layout==='table-for-eight'?alternate:state.design});
  const files=new Map();
  for (const {sha256,id} of catalog.assets) {
    if (!blobs[sha256]?.object) throw Error('Missing geometry for '+id);
    files.set(sha256,encode(blobs[sha256]));
  }
  // Keep the pavilions as building details, outside the furniture picker.
  const byId=new Map(catalog.assets.map(asset=>[asset.id,asset]));
  for (const mesh of model.meshes) mesh.assetRevision=byId.get(mesh.assetRevision).sha256;
  const details=new Set(model.meshes.map(mesh=>mesh.assetRevision));
  catalog.assets=catalog.assets.filter(asset=>!details.has(asset.sha256));
  const levels=[...model.levels].sort((a,b)=>a.elevationMm-b.elevationMm);
  for (const level of levels) {
    const bytes=encode(treeSection(scenery,level,levels));
    const sha256=await digest(bytes);
    files.set(sha256,bytes);
    model.meshes.push({id:'tree-'+level.id+'-section',levelId:level.id,assetRevision:sha256,
      positionMm:[0,0,0-level.elevationMm],editableParameters:[]});
  }
  // A failed fork may be cleaned up as soon as this returns. Drain every write.
  const writes=await Promise.allSettled(Array.from(files,([sha256,bytes])=>
    retained.put({sha256,mimeType:'application/json',byteLength:bytes.byteLength},bytes)));
  const failure=writes.find(write=>write.status==='rejected');
  if (failure) throw failure.reason;
  return {model,catalog,design,viewer:{schemaVersion:1,renderer:nativeRenderer},
    boards:{schemaVersion:1,floorPlans:[],pins:[],memberships:[],assets:[]}};
}
