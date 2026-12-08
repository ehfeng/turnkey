import * as THREE from 'three';
import {dimensions,maxModelBytes,normalizeCatalogDraft,reviewedModel,units} from '../shared/catalog.mjs';
import {reviewAssetFields,reviewDigest,validateReviewImport} from '../shared/review-import.mjs';
import {buildCatalogAsset} from './catalog-runtime.mjs';

function encoded(bytes) {
  let value='';
  for(let start=0;start<bytes.length;start+=8192)value+=String.fromCharCode(...bytes.subarray(start,start+8192));
  return btoa(value);
}

// Publish inert triangles with final, asset-local coordinates. Other glTF data,
// including node extras, author fields, lights, cameras and animations, stays in the local file.
function measuredProductDocument(root) {
  const doc={metadata:{version:4.7,type:'Object'},object:{uuid:'root-0',type:'Group',children:[]},geometries:[],materials:[],images:[],textures:[]};
  const materials=new Map(),images=new Map(),textures=new Map();
  function texture(source) {
    if(!textures.has(source)){
      const img=source.image;
      if(!img)throw Error('An embedded material image is missing.');
      if(!images.has(img)){
        const c=document.createElement('canvas');c.width=img.width;c.height=img.height;
        if(!c.width||!c.height)throw Error('An embedded material image has no dimensions.');
        c.getContext('2d').drawImage(img,0,0);
        const image='image-'+doc.images.length;
        doc.images.push({uuid:image,url:c.toDataURL('image/png')});images.set(img,image);
      }
      const id='texture-'+doc.textures.length;
      doc.textures.push({uuid:id,image:images.get(img),wrap:[source.wrapS,source.wrapT],repeat:source.repeat.toArray(),offset:source.offset.toArray(),
        center:source.center.toArray(),rotation:source.rotation,flipY:source.flipY,colorSpace:'srgb'});
      textures.set(source,id);
    }
    return textures.get(source);
  }
  function material(source) {
    if(!materials.has(source)){
      const id='material-'+doc.materials.length;
      doc.materials.push({uuid:id,type:'MeshStandardMaterial',color:source.color?.getHex()??0xffffff,
        roughness:source.roughness??.8,metalness:source.metalness??0,opacity:source.opacity,transparent:source.transparent,
        side:source.side,vertexColors:!!source.vertexColors,...(source.map?{map:texture(source.map)}:{})});
      materials.set(source,id);
    }
    return materials.get(source);
  }
  root.updateMatrixWorld(true);
  root.traverseVisible(n=>{
    if(!n.isMesh)return;
    if(n.isSkinnedMesh||n.isInstancedMesh||n.morphTargetInfluences?.some(Boolean))throw Error('Supply a static, non-instanced product mesh.');
    const g=n.geometry.clone().applyMatrix4(n.matrixWorld);
    if(!g.attributes.normal)g.computeVertexNormals();
    const attributes={};
    for(const [name,width] of [['position',3],['normal',3],['uv',2],['color',3]]){
      const a=g.attributes[name];if(!a)continue;
      const array=[];
      for(let i=0;i<a.count;i++)for(let c=0;c<width;c++)array.push(Math.fround(a.getComponent(i,c)));
      attributes[name]={itemSize:width,type:'Float32Array',array,normalized:false};
    }
    const gid='geometry-'+doc.geometries.length;
    const index=g.index?{type:'Uint32Array',array:Array.from(g.index.array)}:null;
    const mats=[].concat(n.material).map(material);
    doc.geometries.push({uuid:gid,type:'BufferGeometry',data:{attributes,...(index?{index}:{}),groups:Array.isArray(n.material)?g.groups:[]}});
    doc.object.children.push({uuid:'mesh-'+doc.object.children.length,type:'Mesh',geometry:gid,material:mats.length===1?mats[0]:mats});
    g.dispose();
  });
  return doc;
}
export async function prepareReviewImport(draft,file,axis='-Z'){
  const approved=normalizeCatalogDraft(draft);
  let model;
  if(file){
    if(file.size>maxModelBytes)throw Error('Choose an embedded GLB of at most 768 KiB.');
    model=reviewedModel({format:'glb',front:axis,base64:encoded(new Uint8Array(await file.arrayBuffer()))});
    const bytes=Uint8Array.from(atob(model.base64),c=>c.charCodeAt(0));
    const size=new DataView(bytes.buffer).getUint32(12,true);
    const manifest=JSON.parse(new TextDecoder().decode(bytes.subarray(20,20+size)));
    if(manifest.images?.some(i=>!['image/png','image/jpeg'].includes(i.mimeType))||manifest.skins?.length)throw Error('Use a static product model with embedded PNG or JPEG textures.');
  }
  const geometry=await buildCatalogAsset(THREE,{entry:approved.entry,model});
  let doc;
  try {doc=measuredProductDocument(geometry);}
  finally {
    const resources=new Set();
    geometry.traverse(n=>{if(n.geometry)resources.add(n.geometry);for(const m of [].concat(n.material||[])){resources.add(m);for(const v of Object.values(m))if(v?.isTexture)resources.add(v);}});
    resources.forEach(r=>r.dispose());
  }
  const e=approved.entry, fields=reviewAssetFields({name:e.name,widthMm:e.size_x_mm,depthMm:e.size_y_mm,heightMm:e.size_z_mm,
    anchor:approved.anchor,front:approved.front,source:approved.source},await reviewDigest(doc));
  return validateReviewImport({asset:{id:'asset:'+await reviewDigest(fields),...fields},document:doc});
}
export function createReviewImport({onImport}) {
  const form=document.createElement('form');form.className='tk-product-import';
  function field(label,type='text',settings={}) {
    const wrap=document.createElement('label'),input=document.createElement(type==='textarea'?'textarea':'input');
    if(input.tagName==='INPUT')input.type=type;
    Object.assign(input,settings);wrap.append(label,input);form.append(wrap);return input;
  }
  function choice(label,rows,value) {
    const wrap=document.createElement('label'),select=document.createElement('select');
    rows.forEach(([k,v])=>select.append(new Option(v,k)));select.value=value;wrap.append(label,select);form.append(wrap);return select;
  }
  const name=field('Product name','text',{required:true,maxLength:180});
  const url=field('Product URL','url',{maxLength:2048});
  const spec=field('Product specifications','textarea',{maxLength:32000});
  const unit=choice('Measurement unit',units.map(k=>[k,k]),'in');
  const values=Object.fromEntries(dimensions.map(k=>[k,field(k[0].toUpperCase()+k.slice(1),'number',{step:'any',min:'0',required:true})]));
  const anchor=choice('Placement anchor',[['centre','Footprint centre at underside'],['rear-centre','Rear centre at underside']],'centre');
  const front=field('Product front','text',{value:'Faces forward',required:true,maxLength:160});
  const file=field('Optional embedded 3D model','file',{accept:'.glb,model/gltf-binary'});
  const axis=choice('GLB front axis',['-Z','+Z','-X','+X'].map(k=>[k,k]),'-Z');axis.parentElement.hidden=true;
  file.onchange=()=>{axis.parentElement.hidden=!file.files.length;};
  const submit=document.createElement('button'),status=document.createElement('output');
  submit.type='submit';submit.textContent='Add measured product';status.setAttribute('aria-live','polite');form.append(submit,status);
  form.onsubmit=async event=>{
    event.preventDefault();if(submit.disabled)return;submit.disabled=true;status.textContent='Preparing product…';
    const draft={name:name.value,source:{url:url.value,text:spec.value},anchor:anchor.value,front:front.value,
      measurements:Object.fromEntries(dimensions.map(k=>[k,{unit:unit.value,value:values[k].valueAsNumber}]))};
    try{const item=await prepareReviewImport(draft,file.files[0],axis.value);await onImport(item);status.textContent=item.asset.name+' added to the catalog draft.';}
    catch(error){status.textContent=error.message;}
    finally{submit.disabled=false;}
  };
  return form;
}
