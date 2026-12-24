import * as T from 'three';
import {livingPerimeter,loftPerimeter,lookoutRails} from './public-layouts.mjs';

// Metres, Y up, front at +Z. Furniture anchors are at the footprint centre on the floor.
export function sampleFurniture() {
  const assets={}, materials=new Map();
  const cube=new T.BoxGeometry(), drum=new T.CylinderGeometry(.5,.5,1,32);
  const walnut='#78543d', oak='#ba9168', espresso='#49382c', stone='#ded8cb';
  const ivory='#f5f1e7', linen='#d3c6af', moss='#75806a', clay='#b67350';
  const white='#fafafa', steel='#969d9c', glass='#2c353b', chrome='#545e60';
  const copper='#bc8051', forest='#325a4b', paleGold='#dbb977';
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
  part('sofa','#975e40',0,.212,0,2.4,.154,.92);
  part('sofa',clay,0,.538,-.381,2.4,.526,.178);
  for(const side of [-1,1]) {
    part('sofa',clay,side*1.105,.46,0,.19,.364,.94);
    part('sofa','#c5855d',side*.505,.37,.082,1,.162,.774);
    part('sofa','#bd7952',side*.505,.658,-.224,1,.428,.178).rotation.x=-.13;
    const pillow=part('sofa',side<0?linen:moss,side*.796,.605,-.022,.349,.335,.135);
    pillow.rotation.set(-.28,-side*.16,side*.09);
  }
  legs('chair',.374,.29,.57,.044);
  for(const x of [-.374,.374])part('chair',walnut,x,.58,0,.072,.046,.75);
  part('chair',walnut,0,.262,0,.784,.061,.78);
  part('chair',moss,0,.37,.045,.69,.158,.69);
  part('chair','#687660',0,.615,-.257,.69,.51,.166).rotation.x=-.2;
  for(const x of [-.388,.388])part('coffee-table',walnut,x,.169,0,.064,.338,.5);
  part('coffee-table',oak,0,.36,0,1.2,.044,.62);
  part('coffee-table',moss,-.317,.401,.02,.295,.038,.21);
  part('coffee-table',ivory,-.312,.45,.025,.26,.06,.21).rotation.y=.085;

  part('hearth',walnut,0,.06,0,1.65,.12,.45);
  part('hearth',espresso,0,.412,-.11,1.36,.65,.19);
  for(const side of [-1,1]) {
    part('hearth',copper,.59*side,.397,.062,.105,.55,.18);
    beam('hearth',copper,[side*.59,.667,.062],[0,1.125,.062],.112);
    part('hearth','#ffe2a0',side*.157,.321,.079,.26,.372,.076,drum).rotation.z=side*.18;
  }
  part('hearth','#d36c34',0,.259,.111,.52,.226,.089,drum);
  part('hearth',walnut,0,.148,.167,.95,.075,.14);
  part('hearth',forest,0,1.19,-.075,.36,.155,.17);

  part('bed',walnut,0,.13,0,1.67,.26,2.07);
  part('bed',oak,0,.51,-1.005,1.7,1.02,.09);
  part('bed',stone,0,.377,.045,1.64,.234,1.997);
  part('bed',ivory,0,.513,.269,1.695,.115,1.562);
  part('bed',linen,0,.582,-.392,1.692,.041,.229);
  part('bed','#728689',0,.587,.702,1.699,.057,.439);
  part('bed','#91a5a5',0,.622,.515,1.696,.02,.077);
  for(const x of [-.389,.389])part('bed',white,x,.563,-.73,.73,.149,.422).rotation.x=.1;
  part('nightstand',walnut,0,.23,0,.44,.46,.4);
  part('nightstand',oak,0,.472,0,.46,.028,.42);
  part('nightstand',oak,0,.34,.204,.411,.166,.012);
  part('wardrobe',walnut,0,1.125,-.014,1.8,2.25,.572);
  for(const x of [-.675,-.225,.225,.675]) {
    part('wardrobe',stone,x,1.154,.28,.443,2.177,.022);
    part('wardrobe',espresso,Math.sign(x)*(Math.abs(x)>.45?.49:.41),1.061,.295,.014,.485,.01);
  }

  legs('table',.644,.337,.706,.057);
  part('table',oak,0,.728,0,1.48,.044,.84);
  legs('dining-chair',.187,.191,.412,.038);
  part('dining-chair',moss,0,.442,0,.45,.06,.46);
  for(const x of [-.187,.187])part('dining-chair',walnut,x,.621,-.192,.038,.413,.038);
  part('dining-chair',oak,0,.784,-.192,.45,.151,.061);

  // A larder, copper hob and earthenware make up the cooking nook.
  part('kitchen',walnut,-1.36,1.01,-.02,.68,2.02,.6);
  part('kitchen',forest,-1.36,.351,.3,.669,.579,.04);
  part('kitchen',forest,-1.36,1.338,.3,.669,1.335,.04);
  for(const y of [.45,1.27])part('kitchen',paleGold,-1.15,y,.328,.033,.13,.024);
  part('kitchen',espresso,.34,.428,-.024,2.72,.856,.557);
  for(const x of [-.68,0,.68,1.36])part('kitchen',x===1.36?espresso:forest,x,.472,.268,.67,.756,.035);
  part('kitchen',stone,.34,.877,0,2.72,.046,.64);
  part('kitchen',copper,1.36,.907,.015,.591,.014,.483);
  for(const x of [1.22,1.5])for(const z of [-.098,.128])part('kitchen',chrome,x,.916,z,.178,.005,.178,drum);
  part('kitchen',walnut,.34,1.54,-.182,2.72,.066,.275);
  for(const [x,color] of [[-.73,ivory],[-.33,clay],[.22,moss],[.49,ivory],[1.29,copper]]) {
    part('kitchen',color,x,1.694,-.17,.19,.245,.19,drum);
    part('kitchen',color,x,1.835,-.17,.13,.071,.13,drum);
  }
  function sink(id,x,y,z,w,d) {
    part(id,steel,x,y+.005,z,w,.01,d);
    part(id,'#bec9c8',x,y+.011,z,w-.051,.005,d-.051);
    part(id,chrome,x,y+.108,z-d/2-.038,.032,.216,.032,drum);
    part(id,chrome,x,y+.204,z-d/2+.044,.032,.031,.178);
  }
  sink('kitchen',-.68,.9,.046,.576,.411);
  part('basin',walnut,0,.41,0,.758,.82,.472);
  for(const y of [.299,.649])part('basin',oak,0,y,.241,.744,.342,.017);
  part('basin',white,0,.843,0,.8,.046,.5);
  sink('basin',0,.866,.032,.539,.301);
  part('bath',white,0,.233,0,1.65,.466,.78);
  for(const z of [-.35,.35])part('bath',white,0,.504,z,1.65,.076,.08);
  for(const x of [-.775,.775])part('bath',white,x,.504,0,.1,.076,.62);
  part('bath',chrome,.611,.468,0,.054,.005,.054,drum);
  part('toilet',ivory,0,.373,-.252,.407,.746,.196);
  part('toilet',white,0,.757,-.252,.44,.022,.196);
  part('toilet',ivory,0,.176,.016,.286,.352,.38,drum);
  part('toilet',white,0,.371,.092,.416,.125,.516,drum);
  part('toilet',stone,0,.445,.092,.39,.029,.485,drum);

  legs('bench',.724,.191,.412,.05);
  for(const z of [-.179,-.059,.061,.181])part('bench',oak,0,.437,z,1.6,.05,.099);
  for(const x of [-.724,.724])part('bench',walnut,x,.647,-.213,.045,.466,.045);
  for(const y of [.702,.824])part('bench',oak,0,y,-.209,1.6,.096,.039);

  part('planter',forest,0,.197,0,.52,.394,.52,drum);
  part('planter',copper,0,.34,0,.528,.038,.528,drum);
  part('planter',espresso,0,.394,0,.46,.015,.46,drum);
  const leaf=new T.IcosahedronGeometry(.5,1);
  part('planter',walnut,0,.576,0,.043,.36,.043,drum);
  part('planter',moss,-.113,.76,.048,.4,.372,.319,leaf);
  part('planter','#657952',.12,.867,.026,.352,.485,.365,leaf);
  part('planter','#889476',-.046,1.002,-.093,.36,.407,.357,leaf);

  // Each flight rises 1.4 m. The return landing connects them at the back
  // of the stairwell, leaving both approaches on the south side.
  function flight(x,startZ,direction) {
    const firstHeight=direction<0?.175:1.575;
    for(let step=0;step<8;step++) {
      const y=firstHeight+step*.175;
      const z=startZ+direction*step*.27;
      part('stairs',oak,x,y-.03,z,.79,.06,.278);
    }
    const endZ=startZ+direction*1.89, rise=1.225;
    for(const offset of [-.29,.29]) {
      part('stairs',walnut,x+offset,firstHeight+rise/2-.11,(startZ+endZ)/2,
        .066,.13,Math.hypot(rise,1.89)).rotation.x=direction*-Math.atan2(rise,1.89);
    }
    const handrailX=1.08+direction*.021, railHeight=.76;
    for(const [y,z] of [[firstHeight,startZ],[firstHeight+rise,endZ]])
      part('stairs',forest,handrailX,y+railHeight/2,z,.036,railHeight,.036);
    part('stairs',forest,handrailX,firstHeight+rise/2+railHeight,(startZ+endZ)/2,
      .043,.043,Math.hypot(rise,1.89)).rotation.x=direction*-Math.atan2(rise,1.89);
  }
  flight(.65,-1.04,-1);
  flight(1.51,-2.93,1);
  part('stairs',oak,1.08,1.35,-3.306,1.65,.1,.486);

  function edgePoints([x,y],[u,v]) {
    return (t,height)=>[(x+(u-x)*t)/1000,height,-(y+(v-y)*t)/1000];
  }
  // The projecting timber rims tie the angular levels together visually.
  for(const [id,perimeter] of [['living-platform',livingPerimeter],['loft-platform',loftPerimeter]]) {
    for(const [i,start] of perimeter.entries()) {
      const edge=edgePoints(start,perimeter[(i+1)%perimeter.length]);
      beam(id,walnut,edge(0,-.127),edge(1,-.127),.23,.24);
      beam(id,copper,edge(0,-.048),edge(1,-.048),.265,.05);
    }
  }
  // Each open rail panel has a lance-shaped copper leaf between timber posts.
  for(const [start,end] of lookoutRails) {
    const id='lookout-rail', edge=edgePoints(start,end);
    const spans=Math.ceil(Math.hypot(end[0]-start[0],end[1]-start[1])/850);
    beam(id,forest,edge(0,.91),edge(1,.91),.082,.09);
    beam(id,forest,edge(0,.26),edge(1,.26),.058,.06);
    for(let i=0;i<=spans;i++) {
      const t=i/spans;
      beam(id,walnut,edge(t,.14),edge(t,.99),.075);
      const [x,y,z]=edge(t,1.017);
      part(id,paleGold,x,y,z,.083,.048,.083,drum);
    }
    for(let i=0;i<spans;i++) {
      const p=(i+.5)/spans, width=.3/spans;
      const leaf=[edge(p,.32),edge(p-width,.55),edge(p,.86),edge(p+width,.62)];
      for(const [j,tip] of leaf.entries())beam(id,copper,tip,leaf[(j+1)%leaf.length],.035);
      beam(id,forest,edge(p,.26),edge(p,.47),.028);
    }
  }
  // Pointed tracery fits the standard measured opening. Its wall ID lets
  // the ornament follow that facade when the viewer cuts it away.
  for(const [id,wallId] of [['kitchen-window','kitchen-north'],['loft-window','bedroom-north']]) {
    const z=.053;
    for(const side of [-1,1]) {
      const x=side*.68;
      beam(id,forest,[x,.018,z],[x,.76,z],.065);
      beam(id,copper,[x,.756,z],[side*.48,1.05,z],.049);
      beam(id,copper,[side*.48,1.05,z],[0,1.374,z],.049);
      beam(id,copper,[side*.38,.018,z],[side*.38,.78,z],.034);
      beam(id,copper,[side*.38,.78,z],[0,1.055,z],.034);
    }
    beam(id,forest,[-.738,.022,z],[.738,.022,z],.082);
    beam(id,copper,[0,.027,z],[0,1.374,z],.041);
    assets[id].userData.wallId=wallId;
  }

  for(const asset of Object.values(assets))asset.updateMatrixWorld(true);
  return assets;
}
