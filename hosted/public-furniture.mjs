import * as T from 'three';
import {canopyFurniture} from './public-canopy.mjs';
import {canopyLevels,model,placeAngles,rugCenter} from './public-layouts.mjs';

// Fine seams trace the edges of the deck panels. Batch these with the
// living room's unpatterned linen rug in one mesh per floor.
function inlay({inner,outer,id}) {
  const vertices=[],colors=[],faces=[];
  const seam=new T.Color('#a89e8c'), hem=new T.Color('#c4bcac'), linen=new T.Color('#e4dfd3');
  function polygon(color,layer,points) {
    const start=vertices.length/3;
    for(const [x,y] of points) {
      vertices.push(Math.round(x),layer*1.5,-Math.round(y));
      colors.push(...color.toArray().map(channel=>Math.round(channel*255)));
    }
    for(let i=2;i<points.length;i++)faces.push(start,start+i-1,start+i);
  }
  for(let i=0;i<outer.length;i++) {
    const next=(i+1)%outer.length;
    const at=(u,v)=>inner[i].map((x,j)=>T.MathUtils.lerp(
      T.MathUtils.lerp(x,inner[next][j],u),T.MathUtils.lerp(outer[i][j],outer[next][j],u),v));
    for(const v of [.055,.934]) {
      polygon(seam,1,[at(0,v),at(1,v),at(1,v+.012),at(0,v+.012)]);
    }
    polygon(hem,1,[at(0,.067),at(.013,.067),at(.013,.934),at(0,.934)]);
  }
  if(id==='main') {
    const circle=r=>Array.from({length:64},(_,i)=>[rugCenter[0]+Math.cos(Math.PI*i/32)*r,rugCenter[1]+Math.sin(Math.PI*i/32)*r]);
    polygon(hem,3,circle(1710));
    polygon(linen,4,circle(1660));
  }
  const geometry=new T.BufferGeometry();
  geometry.setAttribute('position',new T.Float32BufferAttribute(vertices,3));
  geometry.setAttribute('color',new T.Uint8BufferAttribute(colors,3,true));
  geometry.setIndex(faces);
  const mesh=new T.Mesh(geometry,new T.MeshStandardMaterial({vertexColors:true,side:T.DoubleSide,flatShading:true}));
  mesh.scale.setScalar(.001);
  return mesh;
}

// Metres, Y up, front at +Z. Furniture anchors are at the footprint centre on the floor.
export function sampleFurniture() {
  const assets={}, materials=new Map();
  const cube=new T.BoxGeometry(), drum=new T.CylinderGeometry(.5,.5,1,32);
  const walnut='#84786b', oak='#b5a591', graphite='#504d49', stone='#ddd8cc';
  const ivory='#f1eee7', linen='#d1ccc1', white='#f8f7f3';
  const steel='#999b99', chrome='#666965', pewter='#6e716e', ash='#a29686', brass='#c2b398';
  const slate='#526771', mist='#86969a', light='#fbf5e6';
  const jewel=new T.OctahedronGeometry(.5), cushion=new T.SphereGeometry(.5,16,10);
  materials.set(light,new T.MeshStandardMaterial({color:light,emissive:'#fff1ce',emissiveIntensity:.24}));
  const upright=new T.Vector3(0,1,0);
  function part(id,color,x,y,z,w,h,d,geometry=cube) {
    const root=assets[id]??=new T.Group();
    if(!materials.has(color))materials.set(color,new T.MeshStandardMaterial({color,roughness:.72}));
    const mesh=new T.Mesh(geometry,materials.get(color));
    mesh.position.set(x,y,z);
    mesh.scale.set(w,h,d);
    root.add(mesh);
    return mesh;
  }
  function legs(id,x,z,height,size) {
    for(const i of [-1,1])for(const j of [-1,1])part(id,walnut,x*i,height/2,z*j,size,height,size);
  }
  function beam(id,color,from,to,width,depth=width) {
    const a=new T.Vector3(...from), b=new T.Vector3(...to);
    const [x,y,z]=a.clone().lerp(b,.5);
    const span=b.sub(a);
    const mesh=part(id,color,x,y,z,width,span.length(),depth);
    mesh.quaternion.setFromUnitVectors(upright,span.normalize());
    return mesh;
  }

  legs('sofa',1.08,.35,.135,.06);
  part('sofa',slate,0,.212,0,2.4,.154,.92);
  part('sofa',brass,0,.261,0,2.4,.035,.94);
  part('sofa',slate,0,.538,-.381,2.4,.526,.178);
  for(const side of [-1,1]) {
    part('sofa',slate,side*1.105,.46,0,.19,.364,.94);
    part('sofa',brass,side*1.105,.637,0,.19,.035,.94);
    part('sofa',mist,side*1.105,.68,0,.188,.114,.94,cushion);
    part('sofa',slate,side*.505,.37,.082,1,.162,.774);
    part('sofa',slate,side*.505,.658,-.224,1,.428,.178).rotation.x=-.13;
    const pillow=part('sofa',side<0?linen:mist,side*.783,.637,-.02,.35,.35,.142);
    pillow.rotation.set(-.28,-side*.16,side*.6);
  }
  legs('chair',.374,.29,.57,.044);
  for(const x of [-.374,.374])part('chair',brass,x,.58,0,.072,.046,.75);
  part('chair',walnut,0,.262,0,.784,.061,.78);
  part('chair',mist,0,.37,.045,.69,.158,.69);
  part('chair',mist,0,.615,-.257,.69,.51,.166).rotation.x=-.2;
  part('coffee-table',walnut,0,.169,0,.55,.338,.34,drum);
  part('coffee-table',walnut,0,.346,0,1.2,.048,.62,drum);
  part('coffee-table',stone,0,.373,0,1.12,.035,.55,drum);

  part('hearth',walnut,0,.06,0,1.65,.12,.45);
  part('hearth',graphite,0,.412,-.11,1.36,.65,.19);
  for(const side of [-1,1]) {
    part('hearth',pewter,.59*side,.397,.062,.105,.55,.18);
    beam('hearth',pewter,[side*.59,.667,.062],[0,1.125,.062],.112);
    part('hearth',light,side*.157,.321,.079,.26,.372,.076,drum).rotation.z=side*.18;
  }
  part('hearth',brass,0,.259,.111,.52,.226,.089,drum);
  part('hearth',walnut,0,.148,.167,.95,.075,.14);

  part('bed',walnut,0,.13,0,1.67,.26,2.07);
  part('bed',ash,0,.51,-1.005,1.7,1.02,.09);
  part('bed',stone,0,.377,.045,1.64,.234,1.997);
  part('bed',ivory,0,.513,.269,1.695,.115,1.562);
  part('bed',linen,0,.582,-.392,1.692,.041,.229);
  part('bed',mist,0,.587,.702,1.699,.057,.439);
  for(const x of [-.389,.389])part('bed',white,x,.563,-.73,.73,.149,.422).rotation.x=.1;
  part('nightstand',walnut,0,.23,0,.44,.46,.4);
  part('nightstand',oak,0,.472,0,.46,.028,.42);
  part('nightstand',oak,0,.34,.204,.411,.166,.012);

  part('nightstand',brass,0,.525,0,.22,.088,.22,drum);
  part('nightstand',light,0,.723,0,.225,.4,.225,jewel);
  part('nightstand',brass,0,.915,0,.105,.173,.105,jewel);

  legs('table',.644,.337,.706,.057);
  part('table',oak,0,.728,0,1.48,.044,.84);
  legs('dining-chair',.187,.191,.412,.038);
  part('dining-chair',linen,0,.442,0,.45,.06,.46);
  for(const x of [-.187,.187])part('dining-chair',walnut,x,.621,-.192,.038,.413,.038);
  part('dining-chair',oak,0,.784,-.192,.45,.151,.061);

  // A flared pedestal leaves the full perimeter free for the chairs.
  const feast='feast-table';
  part(feast,walnut,0,.03,0,.83,.06,.83,drum);
  part(feast,ash,0,.22,0,1,.32,1,new T.CylinderGeometry(.12,.36,1,24));
  part(feast,ash,0,.535,0,1,.31,1,new T.CylinderGeometry(.49,.12,1,24));
  part(feast,brass,0,.715,0,1.86,.05,1.86,drum);
  part(feast,slate,0,.745,0,1.8,.01,1.8,drum);
  part(feast,brass,0,.775,0,.32,.05,.32,drum);
  part(feast,light,0,.936,0,.19,.31,.19,jewel);
  for(const degrees of placeAngles) {
    const angle=T.MathUtils.degToRad(degrees), x=Math.cos(angle), z=-Math.sin(angle);
    part(feast,ivory,.71*x,.76,.71*z,.267,.02,.267,drum);
    part(feast,brass,.57*x-.15*z,.795,.57*z+.15*x,.078,.09,.078,drum);
  }

  // The open, pointed backs echo the arches of the surrounding gallery.
  const seat='feast-chair';
  legs(seat,.19,.19,.407,.036);
  part(seat,slate,0,.44,0,.46,.066,.46);
  for(const x of [-.19,.19]) {
    part(seat,walnut,x,.687,-.198,.036,.492,.036);
    beam(seat,brass,[x,.93,-.198],[0,1.11,-.198],.036);
  }
  part(seat,slate,0,.775,-.198,.39,.635,.06,jewel);

  // A larder, hob and earthenware make up the cooking nook.
  part('kitchen',walnut,-1.36,1.01,-.02,.68,2.02,.6);
  part('kitchen',ash,-1.36,.351,.3,.669,.579,.04);
  part('kitchen',ash,-1.36,1.338,.3,.669,1.335,.04);
  for(const y of [.45,1.27])part('kitchen',brass,-1.15,y,.328,.033,.13,.024);
  part('kitchen',graphite,.34,.428,-.024,2.72,.856,.557);
  for(const x of [-.68,0,.68,1.36])part('kitchen',x===1.36?graphite:ash,x,.472,.268,.67,.756,.035);
  part('kitchen',stone,.34,.877,0,2.72,.046,.64);
  part('kitchen',pewter,1.36,.907,.015,.591,.014,.483);
  for(const x of [1.22,1.5])for(const z of [-.098,.128])part('kitchen',chrome,x,.916,z,.178,.005,.178,drum);
  part('kitchen',walnut,.34,1.54,-.182,2.72,.066,.275);
  for(const [x,color] of [[-.73,ivory],[-.33,linen],[.49,ivory],[1.29,pewter]]) {
    part('kitchen',color,x,1.694,-.17,.19,.245,.19,drum);
    part('kitchen',color,x,1.835,-.17,.13,.071,.13,drum);
  }
  function sink(id,x,y,z,w,d) {
    part(id,steel,x,y+.005,z,w,.01,d);
    part(id,linen,x,y+.011,z,w-.051,.005,d-.051);
    part(id,chrome,x,y+.108,z-d/2-.038,.032,.216,.032,drum);
    part(id,chrome,x,y+.204,z-d/2+.044,.032,.031,.178);
  }
  sink('kitchen',-.68,.9,.046,.576,.411);

  legs('bench',.724,.191,.412,.05);
  for(const z of [-.179,-.059,.061,.181])part('bench',oak,0,.437,z,1.6,.05,.099);
  for(const x of [-.724,.724])part('bench',walnut,x,.647,-.213,.045,.466,.045);
  for(const y of [.702,.824])part('bench',oak,0,y,-.209,1.6,.096,.039);

  part('beacon',ash,0,.28,0,.42,.56,.42,drum);
  for(const y of [.07,.56,1.33])part('beacon',brass,0,y,0,.51,.065,.51,drum);
  part('beacon',light,0,.95,0,.53,.98,.53,jewel);
  for(const x of [-.2,.2])beam('beacon',pewter,[x,.57,0],[x,1.33,0],.035);
  part('beacon',ash,0,1.38,0,.47,.52,.47,jewel);

  Object.assign(assets,canopyFurniture());
  for(const level of canopyLevels) {
    const deck=model.meshes.find(mesh=>mesh.levelId===level.id);
    assets[deck.assetRevision].add(inlay(level));
  }
  for(const asset of Object.values(assets))asset.updateMatrixWorld(true);
  return assets;
}
