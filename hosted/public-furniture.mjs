import * as T from 'three';

// Metres, Y up, front at +Z. Every anchor is at the footprint centre on the floor.
export function sampleFurniture() {
  const assets={}, materials=new Map();
  const cube=new T.BoxGeometry(), drum=new T.CylinderGeometry(.5,.5,1,32);
  const walnut='#78543d', oak='#ba9168', espresso='#49382c', stone='#ded8cb';
  const ivory='#f5f1e7', linen='#d3c6af', moss='#75806a', clay='#b67350';
  const white='#fafafa', steel='#969d9c', glass='#2c353b', chrome='#545e60';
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

  legs('console',.69,.132,.11,.042);
  part('console',espresso,0,.292,-.01,1.65,.364,.37);
  for(const x of [-.548,0,.548])part('console',walnut,x,.293,.184,.539,.329,.022);
  part('console',walnut,0,.49,0,1.65,.033,.39);
  part('console',glass,0,.518,-.034,.46,.024,.225);
  part('console',glass,0,.589,-.066,.095,.129,.057);
  part('console','#181b1e',0,1.013,-.07,1.29,.73,.053);
  part('console',glass,0,1.013,-.042,1.247,.687,.006);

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

  // Kitchen run, with an integrated fridge on the left and oven on the right.
  part('kitchen',chrome,-1.36,1.01,-.02,.68,2.02,.6);
  part('kitchen','#c2c6c4',-1.36,.351,.3,.669,.579,.04);
  part('kitchen','#c2c6c4',-1.36,1.338,.3,.669,1.335,.04);
  part('kitchen',espresso,.34,.428,-.024,2.72,.856,.557);
  for(const x of [-.68,0,.68,1.36])part('kitchen',x===1.36?glass:oak,x,.472,.268,.67,.756,.035);
  part('kitchen',stone,.34,.877,0,2.72,.046,.64);
  part('kitchen',glass,1.36,.907,.015,.591,.014,.483);
  for(const x of [1.22,1.5])for(const z of [-.098,.128])part('kitchen',chrome,x,.916,z,.178,.005,.178,drum);
  part('kitchen',linen,.34,1.829,-.182,2.72,.611,.275);
  for(const x of [-.68,0,.68,1.36])part('kitchen',ivory,x,1.829,-.037,.669,.606,.025);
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
  for(const asset of Object.values(assets))asset.updateMatrixWorld(true);
  return assets;
}
