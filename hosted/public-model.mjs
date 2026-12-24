import {createHash} from 'node:crypto';
import {Box3,Vector3} from 'three';
import {validateProjectModel} from '../shared/project-model.mjs';
import {sampleFurniture} from './public-furniture.mjs';
import {model,layout} from './public-layouts.mjs';
import {sampleTree} from './public-tree.mjs';

// Build once alongside the Worker. Package the self-contained Three.js
// documents together so the public example needs no project or asset service.
export function sampleApartment() {
  const blobs={};
  const assets=Object.entries(sampleFurniture()).map(([id,object])=>{
    const bounds=new Box3().setFromObject(object);
    const size=bounds.getSize(new Vector3()).multiplyScalar(1000).round();
    const center=bounds.getCenter(new Vector3()).multiplyScalar(1000).round();
    const document=object.toJSON();
    const sha256=createHash('sha256').update(JSON.stringify(document)).digest('hex');
    blobs[sha256]=document;
    return {id,name:id.replaceAll('-',' '),sha256,format:'three-object-json',
      widthMm:size.x,depthMm:size.z,heightMm:size.y,offsetMm:[center.x,-center.z]};
  });
  const catalog={schemaVersion:1,assets},design=layout(false),alternate=layout(true);
  for(const option of [design,alternate])validateProjectModel(model,{},option,catalog);
  return {state:{model,catalog,design},alternate,blobs,scenery:sampleTree().toJSON()};
}
