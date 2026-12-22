import {Box3, Matrix4, Vector3} from 'three';
import {sourceFootprint} from './source-objects.mjs';

export const sourceBudget=()=>({nodes:10000,vertices:500000,objects:256});
const text=value=>typeof value==='string' && value.trim().slice(0,256);
const vector=(values,length)=>values?.length===length && values.every(Number.isFinite);

// Work from the serialized geometry on a server, or from the viewer's cached
// Object3D without modifying it. Never construct a procedural geometry from
// untrusted build parameters. A primitive's enclosing box can be conservative.
function meshBounds(geometry,world,budget) {
  if (!geometry) return;
  const p=geometry.parameters??geometry;
  let width,height,depth;
  switch (geometry.type) {
    case 'BoxGeometry': ({width,height,depth}=p); break;
    case 'PlaneGeometry': ({width,height}=p); depth=0; break;
    case 'CylinderGeometry':
    case 'ConeGeometry':
      width=depth=2*(geometry.type==='ConeGeometry'?p.radius:Math.max(p.radiusTop,p.radiusBottom));
      height=p.height; break;
    case 'SphereGeometry':
      width=height=depth=2*p.radius; break;
    default: {
      const data=geometry.data??geometry;
      const position=data.attributes?.position;
      if (!position || position.itemSize!==3 || position.normalized || data.morphAttributes?.position?.length) return;
      const values=position.array;
      if ((!Array.isArray(values) && !ArrayBuffer.isView(values)) || !values.length || values.length%3 ||
          (budget.vertices-=values.length/3)<0) return;
      const point=new Vector3(), bounds=new Box3();
      for (let i=0;i<values.length;i+=3) {
        if (!Number.isFinite(values[i]) || !Number.isFinite(values[i+1]) || !Number.isFinite(values[i+2])) return;
        bounds.expandByPoint(point.fromArray(values,i).applyMatrix4(world));
      }
      return bounds;
    }
  }
  if (![width,height,depth].every(n=>Number.isFinite(n) && n>=0)) return;
  const half=new Vector3(width/2,height/2,depth/2);
  return new Box3(half.clone().negate(),half).applyMatrix4(world);
}

function footprint({min,max}) {
  // Round outwards, allowing for floating-point noise at exact quarter turns.
  const low=n=>Math.floor(1000*n+1e-6)||0, high=n=>Math.ceil(1000*n-1e-6)||0;
  const values=[min.x,-max.z,max.x,-min.z,min.y,max.y];
  if (!values.every(n=>Number.isFinite(n) && Math.abs(n)<1e6)) return;
  const [x,y,right,top]=[low(min.x),low(-max.z),high(max.x),high(-min.z)];
  if (right>x && top>y) return {footprintMm:[[x,y],[right,y],[right,top],[x,top]],zRangeMm:[low(min.y),high(max.y)]};
}

function identify(node,nodePath,meshId,roomId) {
  const data=node.userData??{},tag=data.turnkeyObject;
  const declared=text(tag?.id)||text(data.turnkeyPlacement?.id), item=text(data.itemId);
  const label=text(tag?.label)||text(data.furnitureName)||text(node.name)||declared||item||meshId;
  const identity=declared?'declared':item?'item':'inferred';
  const id='source:'+encodeURIComponent(meshId)+':'+identity+':'+encodeURIComponent(declared||item||nodePath.join('.')||'root');
  return {id,roomId,meshId,nodePath,identity,label,kind:text(tag?.kind)||'furniture',
    ...(text(node.uuid)?{nodeId:text(node.uuid)}:{}),...(declared||item?{sourceId:declared||item}:{})};
}

// Each outermost recognized node owns its visible static descendants. Nested
// chair legs, table tops and hidden alternatives must not become extra items.
// The matrix order and Three.js axis conversion match measuredProceduralPlacements.
export function inspectSourceObjects(root,mesh,roomId,design,resources,budget=sourceBudget()) {
  const objects=[], typed=new Set((design?.instances??[]).map(instance=>instance.id));
  const [x,y,z]=mesh.positionMm??[0,0,0];
  const origin=new Matrix4().makeRotationY((mesh.yawDeg??0)*Math.PI/180).setPosition(x/1000,z/1000,-y/1000);
  let partial=false, visibleGeometry=false;
  function visit(node,path,parent,owner,staticParent) {
    if (--budget.nodes<0 || path.length>96 || !node || typeof node!=='object') {
      partial=true;
      if (owner) owner.incomplete=true;
      return;
    }
    const data=node.userData??{};
    const room=[data.turnkeyObject?.roomId,data.turnkeyPlacement?.roomId,data.roomId]
      .find(id=>typeof id==='string' && id.trim());
    // Only itemId links a node to a design instance. A source declaration
    // can reuse the same ID for an unrelated fixed object.
    if (node.visible===false || (room && room!==roomId) || typed.has(data.itemId)) return;
    const matrix=node.matrix?.elements??node.matrix;
    const world=parent.clone();
    let fixed=staticParent && !node.animations?.length && !node.morphTargetInfluences?.length &&
      ['Mesh','Scene','Group','Object3D'].includes(node.type);
    if (matrix && vector(matrix,16) && matrix[3]===0 && matrix[7]===0 && matrix[11]===0 && matrix[15]===1) {
      world.multiply(new Matrix4().fromArray(matrix));
    } else if (matrix || node.position || node.rotation || node.scale || node.quaternion) fixed=false;
    let selected=false;
    if (!owner && sourceFootprint(node)) {
      if (--budget.objects<0) {partial=true;return;}
      selected=true;
      owner={bounds:new Box3(),incomplete:false,visible:false};
    }
    if (node.geometry) {
      visibleGeometry=true;
      if (owner) {
        owner.visible=true;
        const geometry=resources?resources.get(node.geometry):node.geometry;
        const bounds=fixed && node.type==='Mesh' && meshBounds(geometry,world,budget);
        if (bounds) owner.bounds.union(bounds);
        else owner.incomplete=true;
      }
    }
    if (node.children && !Array.isArray(node.children)) {
      partial=true;
      if(owner) owner.incomplete=true;
      return;
    }
    for(let i=0;i<(node.children?.length??0);i++) {
      if (budget.nodes<=0 || budget.objects<0) {
        partial=true;
        if (owner) owner.incomplete=true;
        break;
      }
      visit(node.children[i],[...path,i],world,owner,fixed);
    }
    if (selected && owner.visible) {
      const extent=!owner.incomplete && footprint(owner.bounds);
      if (!extent) partial=true;
      objects.push({...identify(node,path,mesh.id,roomId),...extent});
    }
  }
  visit(root,[],origin,null,true);
  if (!objects.length && visibleGeometry && budget.objects>0) {
    // A locator for an unlabelled assembly is useful to a source author, but
    // its walls and floors are not a reliable furniture outline.
    budget.objects--;
    objects.push({id:'source:'+encodeURIComponent(mesh.id)+':mesh',meshId:mesh.id,roomId,
      kind:'mesh',label:text(root.name)||mesh.id,nodePath:[],identity:'mesh'});
  }
  return {objects,partial};
}

export function sourceFootprints(root,mesh,roomId,design,resources) {
  const {objects}=inspectSourceObjects(root,mesh,roomId,design,resources);
  return objects.filter(row=>row.footprintMm).map(({footprintMm,zRangeMm})=>({footprintMm,zRangeMm}));
}
