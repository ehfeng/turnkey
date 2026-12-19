// Display-only derivatives of verified Three JSON. Keep all identity, pose,
// materials and texture settings on the original objects. Never feed these
// approximations into placement checks, review or the retained asset store.
import {crc32} from 'node:zlib';

const pngPrefix='data:image/png;base64,';
const pngSignature=Buffer.from('89504e470d0a1a0a','hex');
const pngEnd=Buffer.from('0000000049454e44ae426082','hex');
const pngChunks=new Set(['IDAT','IEND','sRGB','gAMA','cHRM','pHYs','tRNS','sBIT','bKGD']);
const maxPixels=8*1024*1024;

async function downsample(row,limit,budget) {
  const url=row?.url;
  if(typeof url!=='string'||!url.startsWith(pngPrefix)||url.length>budget.encoded) return row;
  budget.encoded-=url.length;
  const bytes=Buffer.from(url.slice(pngPrefix.length),'base64');
  if(bytes.length<45 || !bytes.subarray(0,8).equals(pngSignature) || bytes.readUInt32BE(8)!==13 ||
     bytes.toString('latin1',12,16)!=='IHDR' || !bytes.subarray(-12).equals(pngEnd)) return row;
  const width=bytes.readUInt32BE(16),height=bytes.readUInt32BE(20),longest=Math.max(width,height);
  if(!width || !height || longest<=limit || width*height>Math.min(maxPixels,budget.pixels) ||
     bytes[24]!==8 || ![2,6].includes(bytes[25])) return row;
  // Avoid animation, compressed metadata and unusual extension chunks.
  for(let i=33,chunks=0;i<bytes.length;) {
    if(i+12>bytes.length || ++chunks>4096) return row;
    const type=bytes.toString('latin1',i+4,i+8),end=i+12+bytes.readUInt32BE(i);
    if(!pngChunks.has(type) || end>bytes.length || (type==='IEND' && end!==bytes.length) ||
       crc32(bytes.subarray(i+4,end-4))!==bytes.readUInt32BE(end-4)) return row;
    i=end;
  }
  budget.pixels-=width*height;
  const {PngDecoder,Transform,Interpolation,encodePng}=await import('image-in-browser');
  const source=new PngDecoder(maxPixels).decode({bytes,frameIndex:0});
  if(!source || source.width!==width || source.height!==height) return row;
  const size=n=>Math.max(1,Math.round(n*limit/longest));
  const image=Transform.copyResize({image:source,width:size(width),height:size(height),interpolation:Interpolation.average});
  const small=encodePng({image,level:3});
  return {...row,url:pngPrefix+Buffer.from(small).toString('base64')};
}

// Non-indexed triangle batches repeat each vertex once per incident face.
// Weld only identical tuples. Matching positions with distinct normals, UVs
// or colors must remain separate at seams.
function weld(simplifier,positions,attributes) {
  const indices=simplifier.generatePositionRemap(positions,3),seams=new Map();
  for(let i=0;i<indices.length;i++) {
    const first=indices[i];
    if(first===i) continue;
    if(attributes.every(({array,itemSize:n})=>{
      for(let k=0;k<n;k++) if(array[i*n+k]!==array[first*n+k]) return false;
      return true;
    })) continue;
    const tuple=[first];
    for(const {array,itemSize:n} of attributes) for(let k=0;k<n;k++) tuple.push(array[i*n+k]);
    const key=tuple.join(',');
    if(!seams.has(key)) seams.set(key,i);
    indices[i]=seams.get(key);
  }
  const [remap,count]=simplifier.compactMesh(indices);
  const sources=new Uint32Array(count);
  for(let i=0;i<remap.length;i++) if(remap[i]<count) sources[remap[i]]=i;
  return {indices,sources};
}

function gather({array,itemSize:n},sources) {
  const values=new Array(sources.length*n);
  for(let i=0;i<sources.length;i++) for(let k=0;k<n;k++) values[i*n+k]=array[sources[i]*n+k];
  return values;
}

async function simplify(row,budget) {
  const data=row.data,attrs=data?.attributes,pos=attrs?.position;
  if(row.type!=='BufferGeometry' || !Array.isArray(pos?.array) || pos.itemSize!==3 || pos.type!=='Float32Array' ||
     data.groups?.length || data.morphAttributes || data.drawRange || data.interleavedBuffers) return row;
  const vertices=pos.array.length/3,length=data.index?.array?.length??vertices;
  if(!Number.isInteger(vertices) || length<600 || length%3 || vertices>budget.vertices || length>budget.indices) return row;
  budget.vertices-=vertices;
  budget.indices-=length;
  const attrsList=Object.entries(attrs);
  for(const [name,attr] of attrsList) {
    if(!['position','normal','color','uv','uv1','uv2','uv3','tangent'].includes(name) ||
       !Number.isInteger(attr.itemSize) || attr.itemSize<1 || attr.itemSize>4 || !Array.isArray(attr.array) ||
       attr.array.length!==vertices*attr.itemSize || !attr.array.every(Number.isFinite)) return row;
  }
  if(data.index && (!Array.isArray(data.index.array) ||
      !data.index.array.every(i=>Number.isInteger(i)&&i>=0&&i<vertices))) return row;
  const {MeshoptSimplifier:s}=await import('three/addons/libs/meshopt_simplifier.module.js');
  await s.ready;
  let positions=new Float32Array(pos.array);
  if(!positions.every(Number.isFinite)) return row;
  const {indices,sources}=data.index ? {indices:new Uint32Array(data.index.array)} :
    weld(s,positions,attrsList.map(([,attr])=>attr).filter(attr=>attr!==pos));
  if(sources) positions=new Float32Array(gather(pos,sources));
  // Limit the geometric error to 0.1% of the mesh extent. Slender hooks
  // and folded fabric can retain more faces than the target when needed.
  const [triangles]=s.simplify(indices,positions,3,Math.ceil(length/15)*3,.001);
  const [remap,count]=s.compactMesh(triangles);
  if(!count || count>=vertices) return row;
  const kept=new Uint32Array(count);
  for(let i=0;i<remap.length;i++) if(remap[i]<count) kept[remap[i]]=sources?sources[i]:i;
  const attributes=Object.fromEntries(attrsList.map(([name,attr])=>[name,{...attr,array:gather(attr,kept)}]));
  const index={type:count<65536?'Uint16Array':'Uint32Array',array:Array.from(triangles)};
  return {...row,data:{...data,attributes,index}};
}

function clothing(root,names,suffixes) {
  const selected=new Set(),other=new Set(),stack=[root];
  while(stack.length) {
    const node=stack.pop();
    if(!node) continue;
    if(node.geometry) {
      const name=node.name;
      const matched=node.type==='Mesh' && typeof name==='string' &&
        (names.includes(name) || suffixes.some(s=>s&&name.endsWith(s)));
      (matched?selected:other).add(node.geometry);
    }
    for(const child of node.children??[]) stack.push(child);
  }
  // A shared geometry must not change an unselected mesh.
  for(const id of other) selected.delete(id);
  return selected;
}

export async function draftDetail(document,{maxTextureSize,clothingNames=[],clothingSuffixes=[]}={}) {
  const budget={encoded:32*1024*1024,pixels:16*1024*1024,vertices:500000,indices:1500000};
  let result=document;
  async function transform(key,convert) {
    const rows=document[key];
    if(!Array.isArray(rows)) return;
    for(const [i,row] of rows.entries()) {
      let next;
      try {next=await convert(row);} catch {continue;} // Unsupported data keeps its verified original.
      if(next===row) continue;
      if(result[key]===rows) result={...result,[key]:rows.slice()};
      result[key][i]=next;
    }
  }
  if(clothingNames.length || clothingSuffixes.length) {
    const selected=clothing(document.object,clothingNames,clothingSuffixes);
    await transform('geometries',row=>selected.has(row.uuid)?simplify(row,budget):row);
  }
  if(Number.isInteger(maxTextureSize) && maxTextureSize>0) {
    await transform('images',row=>downsample(row,maxTextureSize,budget));
  }
  return result;
}
