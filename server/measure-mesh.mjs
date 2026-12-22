// Measure immutable geometry data without instantiating a scene or resolving materials.
import {Matrix4, Vector3} from 'three';
import {maxGeometryBytes, readGeometryDocument, readPinnedBuildScene} from './pinned-build-scene.mjs';

export const axisFaces=['x+','x-','y+','y-','z+','z-'];
const hashOf = value => /^(?:sha256:)?([0-9a-f]{64})$/.exec(value)?.[1];
const maxNodes=10000, maxTriangles=200000;
class GeometryGap extends Error {}
const gap=message=>{throw new GeometryGap(message);};

export function measurementGeometryAssets(state, assets) {
  const output=state.source?.build?.outputId;
  let remaining=maxGeometryBytes, built, previousHash, previousNodes;
  const budget={nodes:maxNodes,triangles:maxTriangles};
  // Reserve the entire declared size before consuming the body. Corrupt or
  // missing files must not reset the budget for subsequent selections.
  function reserve(size) {
    if (!Number.isSafeInteger(size) || size<1 || size>remaining) gap('The geometry exceeds the per-request byte limit.');
    remaining-=size;
  }
  async function readBuild() {
    const result=await readPinnedBuildScene(output,assets);
    if (!result) gap('The saved build scene is unavailable, too large, or differs from its digest.');
    remaining-=result.byteLength;
    return result;
  }
  return async function measure(target) {
    try {
      if (output) built??=readBuild();
      const {state:scene,files}=output?await built:{state};
      const assetId=target.type==='furniture'?scene.design?.instances?.find(row=>row.id===target.id)?.assetRevision:target.id;
      const mesh=target.type==='mesh' && scene.model?.meshes?.find(row=>row.id===target.id);
      const catalogId=mesh?mesh.assetRevision:assetId;
      const catalog=scene.catalog?.assets?.find(row=>row.id===catalogId);
      if (target.type==='mesh'?!mesh:!catalog) gap('The selected object has no geometry record at this revision.');
      if (mesh?.replaces) gap('This imported mesh may be superseded by a typed surface. Measure the '+mesh.replaces.group+' record '+mesh.replaces.id+' instead.');
      const sourceHash=hashOf(catalog?.sha256??catalogId);
      if (!sourceHash) gap('The selected object has no retained geometry digest.');
      const hash=scene.presentationAssets && Object.hasOwn(scene.presentationAssets,sourceHash)
        ? hashOf(scene.presentationAssets[sourceHash]) : sourceHash;
      if (!hash) gap('The selected object has no retained geometry digest.');
      // The displayed asset key and the bytes retained for it may differ.
      const fileHash=output ? files['blobs/'+hash] : hash;
      if (!fileHash || fileHash!==hashOf(fileHash)) gap('The saved source build is missing this geometry.');
      if (fileHash!==previousHash) {
        let blob, size;
        if (output) {
          if (!remaining) gap('The geometry exceeds the per-request byte limit.');
          blob=await assets.readBuildFile(output,'blobs/'+hash,fileHash,remaining);
          if (!blob) gap('The pinned geometry is unavailable.');
          size=blob.size??blob.byteLength;
          reserve(size);
        } else {
          const info=assets?.retained?.info(hash);
          if (info?.mimeType!=='application/json' && info?.mimeType!=='application/json; charset=utf-8') gap('The retained static mesh is unavailable.');
          size=info.byteLength;
          reserve(size);
          blob=await assets.retained.get(hash);
        }
        const data=await readGeometryDocument({body:blob?.body,size},fileHash,size);
        if (!data) gap('The pinned geometry is unavailable, exceeds the byte limit, or differs from its digest.');
        previousNodes=meshNodes(data.document,budget);
        previousHash=fileHash;
      }
      const provenance={assetSha256:fileHash,...(fileHash!==hash?{logicalAssetId:hash}:{}),
        geometryScope:'whole-project',...(output?{outputId:output}:{})};
      if (!target.nodeId) {
        const query=(target.nodeQuery??'').toLowerCase();
        const offset=target.nodeOffset??0;
        const matches=previousNodes.filter(row=>(row.name+' '+row.nodeId).toLowerCase().includes(query));
        return {...provenance,issue:'Select a static mesh node ID and one or more local-axis faces.',matchingNodes:matches.length,
          nextNodeOffset:offset+40<matches.length?offset+40:null,
          nodes:matches.slice(offset,offset+40).map(({nodeId,name,geometry})=>({nodeId,name,geometryType:geometry?.type??null}))};
      }
      const node=previousNodes.find(row=>row.nodeId===target.nodeId);
      if (!node) gap('The selected mesh node ID was not found.');
      if (!node.supported) gap('The selected node is hidden, animated, instanced, or has an unsupported transform.');
      if (!target.faces?.length || target.faces.some(face=>!axisFaces.includes(face))) gap('Select local-axis faces x+, x-, y+, y-, z+, or z-.');
      const areas=nodeFaceAreas(node,budget);
      if (target.faces.some(face=>!(areas[face]>0) || !Number.isFinite(areas[face]*1e6))) gap('A selected direction has no measured planar facet on that node.');
      return {...provenance,nodeId:node.nodeId,nodeName:node.name,basis:'Planar facets with the selected mesh-local normals. Includes every matching triangle on this node, including concealed facets.',
        surfaces:target.faces.map(face=>({face,areaMm2:areas[face]*1e6}))};
    } catch(error) {
      if (error.code==='missing_blob') return {issue:'The retained static mesh is unavailable.'};
      if (!(error instanceof GeometryGap)) throw error;
      return {issue:error.message};
    }
  };
}

function meshNodes(doc,budget) {
  if (!doc?.object || !Array.isArray(doc.geometries)) gap('The retained document has no supported static mesh.');
  const geometries=new Map();
  for (const row of doc.geometries) {
    if (typeof row?.uuid!=='string' || geometries.has(row.uuid)) gap('Invalid or ambiguous geometry resource ID.');
    geometries.set(row.uuid,row);
  }
  const stack=[{node:doc.object,matrix:new Matrix4(),supported:!doc.animations?.length}];
  const nodes=[], ids=new Set();
  while (stack.length) {
    if (--budget.nodes<0) gap('The geometry exceeds the per-request node limit.');
    const {node,matrix,supported}=stack.pop();
    if (!node || typeof node!=='object') gap('The mesh hierarchy is incomplete.');
    let usable=supported && node.visible!==false && !node.animations?.length && !node.morphTargetInfluences?.length &&
      ['Group','Scene','Object3D','Mesh'].includes(node.type);
    const world=matrix.clone();
    if (node.matrix) {
      const a=node.matrix;
      if (!Array.isArray(a) || a.length!==16 || !a.every(Number.isFinite) || a[3]!==0 || a[7]!==0 || a[11]!==0 || a[15]!==1) usable=false;
      else world.multiply(new Matrix4().fromArray(a));
    } else if (node.position || node.rotation || node.quaternion || node.scale) usable=false;
    if (node.geometry) {
      if (typeof node.uuid!=='string' || !node.uuid || node.uuid.length>1024 || ids.has(node.uuid)) gap('Invalid or ambiguous mesh node ID.');
      ids.add(node.uuid);
      const name=typeof node.name==='string'?node.name.slice(0,256):'';
      nodes.push({nodeId:node.uuid,name,geometry:geometries.get(node.geometry),matrix:world,supported:usable});
    }
    if (node.children) {
      if (!Array.isArray(node.children) || node.children.length+stack.length>budget.nodes) gap('The geometry exceeds the per-request node limit.');
      for (let i=node.children.length-1;i>=0;i--) stack.push({node:node.children[i],matrix:world,supported:usable});
    }
  }
  return nodes;
}

function nodeFaceAreas({geometry,matrix},budget) {
  const areas=Object.fromEntries(axisFaces.map(f=>[f,0]));
  const a=new Vector3(),b=new Vector3(),c=new Vector3(),ab=new Vector3(),ac=new Vector3(),normal=new Vector3();
  function faceArea() {
    ab.subVectors(b,a);ac.subVectors(c,a);normal.crossVectors(ab,ac);
    const length=normal.length();
    if (!length) return;
    for (const [i,axis] of ['x','y','z'].entries()) {
      if (Math.abs(normal.getComponent(i))/length<1-1e-10) continue;
      const face=axis+(normal.getComponent(i)>0?'+':'-');
      a.applyMatrix4(matrix);b.applyMatrix4(matrix);c.applyMatrix4(matrix);
      areas[face]+=ab.subVectors(b,a).cross(ac.subVectors(c,a)).length()/2;
      break;
    }
  }
  if (geometry?.type==='BoxGeometry') {
    const dimensions=[geometry.width??1,geometry.height??1,geometry.depth??1];
    if (!dimensions.every(n=>Number.isFinite(n)&&n>0)) gap('Invalid box dimensions.');
    for (let i=0;i<3;i++) {
      const j=(i+1)%3,k=(i+2)%3;
      a.set(0,0,0).applyMatrix4(matrix);
      b.set(0,0,0).setComponent(j,dimensions[j]).applyMatrix4(matrix);
      c.set(0,0,0).setComponent(k,dimensions[k]).applyMatrix4(matrix);
      const area=ab.subVectors(b,a).cross(ac.subVectors(c,a)).length();
      areas[axisFaces[2*i]]=areas[axisFaces[2*i+1]]=area;
    }
  } else {
    const data=geometry?.data, pos=data?.attributes?.position;
    if (geometry?.type!=='BufferGeometry' || !data || data.morphAttributes && Object.keys(data.morphAttributes).length ||
        pos?.itemSize!==3 || !['Float32Array','Float64Array'].includes(pos.type) || pos.normalized ||
        !Array.isArray(pos.array) || pos.array.length%3 || !pos.array.every(Number.isFinite) || data.drawRange)
      gap('This mesh needs static triangles or a rectangular BoxGeometry.');
    const indices=data.index?.array, count=indices?.length??pos.array.length/3;
    if (count%3 || (data.index && (!Array.isArray(indices) || !indices.every(v=>Number.isSafeInteger(v)&&v>=0&&v<pos.array.length/3))))
      gap('Invalid triangle indices.');
    budget.triangles-=count/3;
    if (budget.triangles<0) gap('The geometry exceeds the per-request triangle limit.');
    for (let i=0;i<count;i+=3) {
      a.fromArray(pos.array,(indices?.[i]??i)*3);
      b.fromArray(pos.array,(indices?.[i+1]??i+1)*3);
      c.fromArray(pos.array,(indices?.[i+2]??i+2)*3);
      faceArea();
    }
  }
  if (Object.values(areas).some(n=>!Number.isFinite(n))) gap('The mesh has a non-finite surface area.');
  return areas;
}
