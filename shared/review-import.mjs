import {catalogSource} from './catalog.mjs';

// The RPC accepts only the static mesh document the product importer emits.
// Positions are in final, anchor-relative metres. No transform or external asset resolver is needed.
export const maxReviewDocumentBytes=8*1024*1024;
const uuid=/^[a-z]{1,16}-\d{1,8}$/;
const utf8=new TextEncoder();
export async function reviewDigest(value){
  const bytes=utf8.encode(JSON.stringify(value));
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(n=>n.toString(16).padStart(2,'0')).join('');
}
const record=value=>value && typeof value==='object' && !Array.isArray(value);
function fields(value,allowed){
  if(!record(value)||Object.keys(value).some(k=>!allowed.includes(k)))throw Error('The imported model contains unsupported fields.');
}
function finiteArray(value){
  return Array.isArray(value) && value.length && value.every(Number.isFinite);
}
function indexed(rows,check) {
  if(!Array.isArray(rows))throw Error('Invalid product geometry resources.');
  const map=new Map();
  for(const row of rows){
    if(!record(row)||!uuid.test(row.uuid)||map.has(row.uuid))throw Error('Invalid product geometry identifier.');
    check(row);map.set(row.uuid,row);
  }
  return map;
}
function documentBounds(doc) {
  if(utf8.encode(JSON.stringify(doc)).byteLength>maxReviewDocumentBytes)throw Error('The converted model exceeds 8 MiB.');
  fields(doc,['metadata','object','geometries','materials','images','textures']);
  fields(doc.metadata,['version','type']);if(doc.metadata.type!=='Object'||doc.metadata.version!==4.7)throw Error('Invalid product model format.');
  const images=indexed(doc.images,row=>{
    fields(row,['uuid','url']);
    if(typeof row.url!=='string'||!/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/.test(row.url))throw Error('Models must embed PNG or JPEG material images.');
    const payload=row.url.slice(row.url.indexOf(',')+1);
    if(payload.length%4!==0 || !(row.url.startsWith('data:image/png;') ? payload.startsWith('iVBORw0KGgo') : payload.startsWith('/9j/')))throw Error('Invalid embedded material image.');
  });
  const textures=indexed(doc.textures,row=>{
    fields(row,['uuid','image','wrap','offset','repeat','center','rotation','flipY','colorSpace']);
    if(!images.has(row.image)||row.colorSpace!=='srgb'||!Array.isArray(row.wrap)||row.wrap.length!==2||!row.wrap.every(n=>[1000,1001,1002].includes(n))||
       !['offset','repeat','center'].every(k=>finiteArray(row[k])&&row[k].length===2)||!Number.isFinite(row.rotation)||typeof row.flipY!=='boolean')throw Error('Invalid material image mapping.');
  });
  const materials=indexed(doc.materials,row=>{
    fields(row,['uuid','type','color','roughness','metalness','opacity','transparent','side','vertexColors','map']);
    if(row.type!=='MeshStandardMaterial'||!Number.isInteger(row.color)||row.color<0||row.color>0xffffff||!['roughness','metalness','opacity'].every(k=>Number.isFinite(row[k])&&row[k]>=0&&row[k]<=1)
      ||![0,1,2].includes(row.side)||typeof row.transparent!=='boolean'||typeof row.vertexColors!=='boolean'||(row.map&&!textures.has(row.map)))throw Error('Invalid product material.');
  });
  const geometries=indexed(doc.geometries,row=>{
    fields(row,['uuid','type','data']);if(row.type!=='BufferGeometry')throw Error('Invalid product mesh type.');
    fields(row.data,['attributes','index','groups']);fields(row.data.attributes,['position','normal','uv','color']);
    const positions=row.data.attributes.position;
    if(!positions||!finiteArray(positions.array)||positions.array.length%3)throw Error('Invalid product vertices.');
    const count=positions.array.length/3;
    for(const [k,a] of Object.entries(row.data.attributes)){
      fields(a,['itemSize','type','array','normalized']);
      if(a.type!=='Float32Array'||a.normalized!==false||a.itemSize!==(k==='uv'?2:3)||!finiteArray(a.array)||a.array.length!==count*a.itemSize)throw Error('Invalid product vertex attribute.');
    }
    const index=row.data.index;
    if(index){fields(index,['type','array']);if(index.type!=='Uint32Array'||!Array.isArray(index.array)||index.array.some(i=>!Number.isInteger(i)||i<0||i>=count))throw Error('Invalid product mesh indices.');}
    if((index?.array.length??count)%3)throw Error('Product geometry must contain triangles.');
    if(!Array.isArray(row.data.groups))throw Error('Invalid product mesh groups.');
    for(const g of row.data.groups){fields(g,['start','count','materialIndex']);if(![g.start,g.count,g.materialIndex].every(i=>Number.isInteger(i)&&i>=0)||g.start+g.count>(index?.array.length??count))throw Error('Invalid material group.');}
  });
  fields(doc.object,['uuid','type','children']);
  if(doc.object.type!=='Group'||doc.object.uuid!=='root-0'||!Array.isArray(doc.object.children)||!doc.object.children.length)throw Error('The product must contain a static mesh.');
  const min=[Infinity,Infinity,Infinity],max=[-Infinity,-Infinity,-Infinity];
  const meshIds=new Set(),boundGeometry=new Set();
  for(const n of doc.object.children){
    fields(n,['uuid','type','geometry','material']);
    const g=geometries.get(n.geometry),ids=[].concat(n.material);
    if(!uuid.test(n.uuid)||meshIds.has(n.uuid)||n.type!=='Mesh'||!g||!ids.length||ids.some(id=>!materials.has(id))||g.data.groups.some(group=>group.materialIndex>=ids.length))throw Error('Invalid product mesh reference.');
    meshIds.add(n.uuid);
    if(boundGeometry.has(g))continue;
    boundGeometry.add(g);
    const p=g.data.attributes.position.array;
    for(let i=0;i<p.length;i+=3){
      const xyz=[p[i]*1000,-p[i+2]*1000,p[i+1]*1000];
      for(let k=0;k<3;k++){min[k]=Math.min(min[k],xyz[k]);max[k]=Math.max(max[k],xyz[k]);}
    }
  }
  return {minMm:min,maxMm:max};
}
export function reviewAssetFields({name,front,source,anchor,widthMm,depthMm,heightMm},sha256){
  if(![widthMm,depthMm,heightMm].every(x=>Number.isFinite(x)&&x>0&&x<=100000)||
    !['centre','rear-centre'].includes(anchor)||typeof name!=='string'||!name.trim()||name.length>180||
    typeof front!=='string'||!front.trim()||front.length>160)throw Error('Check the product name, dimensions, front and anchor.');
  const y=anchor==='rear-centre'?depthMm/2:0;
  return {name:name.trim(),widthMm,depthMm,heightMm,offsetMm:[0,y],anchor,front:front.trim(),source:catalogSource(source),format:'three-object-json',sha256,
    placementEnvelope:{support:'floor',minMm:[-widthMm/2,y-depthMm/2,0],maxMm:[widthMm/2,y+depthMm/2,heightMm]}};
}
export async function validateReviewImport({asset,document:doc}) {
  const bounds=documentBounds(doc);
  const body=reviewAssetFields(asset,await reviewDigest(doc));
  const id='asset:'+await reviewDigest(body);
  fields(asset,['id',...Object.keys(body)]);
  if(asset.id!==id||Object.entries(body).some(([k,v])=>JSON.stringify(asset[k])!==JSON.stringify(v)))throw Error('The reviewed product details or asset digest do not match.');
  for(const key of ['minMm','maxMm']){
    if(bounds[key].some((x,i)=>Math.abs(x-body.placementEnvelope[key][i])>1))throw Error('The product model does not match its reviewed dimensions and anchor.');
  }
  return {asset:{id,...body},document:doc};
}
