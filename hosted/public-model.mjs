// Synthetic 5.4 × 4.2 m living room. All surfaces are generated locally.
import * as T from 'three';
import {RoundedBoxGeometry} from 'three/addons/geometries/RoundedBoxGeometry.js';

function texture(w,h,paint) {
  const canvas=document.createElement('canvas');
  canvas.width=w;
  canvas.height=h;
  paint(canvas.getContext('2d'),w,h);
  const map=new T.CanvasTexture(canvas);
  map.colorSpace=T.SRGBColorSpace;
  map.anisotropy=4;
  return map;
}

function floorboards(ctx,w,h) {
  ctx.fillStyle='#a5805c';
  ctx.fillRect(0,0,w,h);
  const colors=['#d6ae84','#d9b68e','#e3be95','#e0ba92','#d6b28c'];
  for(let j=0;j<21;j++) {
    for(let i=-1;i<4;i++) {
      const x=i*450+j*185%450;
      const y=60*j;
      ctx.fillStyle=colors[(i+2+j*3)%5];
      ctx.fillRect(x,y,449,59);
      for(let l=0;l<80;l++) {
        const p=x+l*37%210, q=y+(l*71%57);
        ctx.fillStyle=l%2?'#ffffff17':'#87574113';
        ctx.fillRect(p,q,40+l*13%200,1);
      }
    }
  }
}

function woven(ctx,w,h) {
  ctx.fillStyle='#f1e1c5';
  ctx.fillRect(0,0,w,h);
  ctx.strokeStyle='#846347';
  ctx.lineWidth=3;
  for(let y=0;y<h;y+=135) {
    ctx.beginPath();
    for(let i=0;i<=16;i++)ctx.lineTo(30+i*60,y+(i%2?8:75));
    ctx.stroke();
    ctx.beginPath();
    for(let i=0;i<=16;i++)ctx.lineTo(30+i*60,y+(i%2?140:75));
    ctx.stroke();
  }
  for(const x of [15,24,w-24,w-15]){
    ctx.fillStyle='#866449'; ctx.fillRect(x,0,3,h);
  }
  for(let y=0;y<h;y+=4) {
    ctx.fillStyle='#876f552a'; ctx.fillRect(0,y,w,1);
    ctx.fillStyle='#ffffff60'; ctx.fillRect(0,y+1,w,1);
  }
}

function landscape(ctx,w,h) {
  ctx.fillStyle='#f5ebd6';ctx.fillRect(0,0,w,h);
  ctx.fillStyle='#d36535';ctx.beginPath();ctx.arc(325,166,80,0,Math.PI*2);ctx.fill();
  for(const [color,edge] of [
    ['#d89d5f','M0 260 Q92 42 232 230 T600 200'],
    ['#657e6c','M0 268 Q180 366 352 218 T600 147'],
    ['#224644','M0 275 Q130 195 320 300 T600 240'],
    ['#d8754e','M0 281 Q110 336 260 347 T600 307']
  ]) {
    ctx.fillStyle=color; ctx.fill(new Path2D(edge+' V400 H0 Z'));
  }
}

export function buildRoom(scene) {
  const halfTurn=Math.PI;
  const wood='#955c35', dark='#4e3022', trim='#fff8e8', wall='#efe7d5';
  const palette=new Map();
  function material(color) {
    if(color.isMaterial)return color;
    if(!palette.has(color))palette.set(color,new T.MeshLambertMaterial({color}));
    return palette.get(color);
  }
  function add(parent,object,x,y,z) {
    parent.add(object);
    object.position.set(x,y,z);
    return object;
  }
  const group=(x=0,y=0,z=0,parent=scene)=>add(parent,new T.Group(),x,y,z);
  function item(parent,geometry,color,...position) {
    const mesh=new T.Mesh(geometry,material(color));
    mesh.castShadow=!mesh.material.isMeshBasicMaterial;
    mesh.receiveShadow=true;
    return add(parent,mesh,...position);
  }
  function box(parent,color,x,y,z,w,h,d,r=0) {
    const geometry=r?new RoundedBoxGeometry(w,h,d,3,r):new T.BoxGeometry(w,h,d);
    return item(parent,geometry,color,x,y,z);
  }
  function cylinder(parent,color,x,y,z,r,h,bottom=r) {
    return item(parent,new T.CylinderGeometry(r,bottom,h,36),color,x,y,z);
  }
  function oval(parent,color,x,y,z,w,h,d) {
    const obj=item(parent,new T.SphereGeometry(1,18,12),color,x,y,z);
    obj.scale.set(w,h,d);
    return obj;
  }
  function surface(parent,mat,x,y,z,w,d) {
    const plane=item(parent,new T.PlaneGeometry(w,d),mat,x,y,z);
    plane.rotation.x=-halfTurn/2;
    plane.castShadow=false;
    return plane;
  }

  // Feathered ambient occlusion on the floor beneath each independent piece.
  const shade=texture(256,256,ctx=>{
    const radial=ctx.createRadialGradient(128,128,0,128,128,128);
    radial.addColorStop(0,'#462006');
    radial.addColorStop(.58,'#46200699');
    radial.addColorStop(1,'#46200600');
    ctx.fillStyle=radial;
    ctx.fillRect(0,0,256,256);
  });
  function shadow(parent,w,d,y=.025,a=.46,x=0,z=0) {
    const mat=new T.MeshBasicMaterial({map:shade,transparent:true,depthWrite:false,opacity:a});
    return surface(parent,mat,x,y,z,w,d);
  }
  const occlusion=texture(8,256,ctx=>{
    const falloff=ctx.createLinearGradient(0,0,0,256);
    falloff.addColorStop(0,'#49241180');
    falloff.addColorStop(.25,'#4924114f');
    falloff.addColorStop(1,'#49241100');
    ctx.fillStyle=falloff;
    ctx.fillRect(0,0,8,256);
  });
  const ambientShade=new T.MeshBasicMaterial({map:occlusion,transparent:true,depthWrite:false,opacity:.59});
  const plinth=texture(640,520,ctx=>{
    ctx.filter='blur(16px)';
    ctx.fillStyle='#44250b70';
    ctx.fillRect(44,44,552,433);
  });
  surface(scene,new T.MeshBasicMaterial({map:plinth,transparent:true,depthWrite:false}),0,-.225,.04,6.46,5.27);
  box(scene,'#cfa87f',-.075,-.108,-.075,5.55,.21,4.35,.008);
  box(scene,'#73543a',-.075,-.036,-.075,5.55,.011,4.35);
  surface(scene,new T.MeshLambertMaterial({map:texture(1620,1260,floorboards)}),0,0,0,5.4,4.2);

  // Back wall and window opening with inset light, muntins, reveals and sill.
  box(scene,wall,.0,1.38,-2.175,5.4,2.76,.15);
  const windowWall=group(-2.7,0,0);
  windowWall.rotation.y=halfTurn/2;
  box(windowWall,wall,.075,.395,-.075,4.35,.79,.15);
  box(windowWall,wall,.075,2.59,-.075,4.35,.34,.15);
  box(windowWall,wall,-1.735,1.605,-.075,.73,1.63,.15);
  box(windowWall,wall,1.81,1.605,-.075,.88,1.63,.15);
  const glass=texture(640,384,(ctx,w,h)=>{
    const g=ctx.createLinearGradient(0,0,0,h);
    g.addColorStop(0,'#d4e5e7'); g.addColorStop(.6,'#fffcec');g.addColorStop(1,'#f2edce');
    ctx.fillStyle=g;ctx.fillRect(0,0,w,h);
  });
  box(windowWall,new T.MeshBasicMaterial({map:glass}),0,1.605,-.146,2.74,1.63,.008);
  for(const x of [-1.37,1.37])box(windowWall,trim,x,1.605,.022,.105,1.74,.077);
  for(const x of [-1.33,-.45,.45,1.33])box(windowWall,trim,x,1.605,-.063,.068,1.63,.1);
  for(const y of [.823,1.77,2.385])box(windowWall,trim,0,y,-.063,2.74,.069,.1);
  box(windowWall,trim,0,2.429,.026,2.85,.098,.085);
  box(windowWall,trim,0,.795,.053,2.93,.07,.25,.009);
  box(windowWall,trim,0,.735,.026,2.78,.09,.07);
  for(const [parent,x,z,len] of [[scene,0,-2.08,5.4],[windowWall,0,.02,4.2]]) {
    surface(parent,ambientShade,x,.003,z+.172,len,.36);
    const lower=item(parent,new T.PlaneGeometry(len,.49),ambientShade,x,.246,z-.019);
    lower.rotation.z=halfTurn;
    lower.castShadow=false;
    box(parent,trim,x,.077,z,len,.154,.042);
    box(parent,trim,x,.156,z,len,.018,.052,.006);
  }
  for (const [parent,x,rotation] of [[scene,-2.405,1],[windowWall,1.805,-1]]) {
    const corner=item(parent,new T.PlaneGeometry(2.76,.57),ambientShade,x,1.38,parent===scene?-2.098:.002);
    corner.rotation.z=rotation*halfTurn/2;
    corner.castShadow=false;
  }
  box(scene,wood,-.39,1.68,-2.054,1.69,1.18,.071,.009);
  box(scene,trim,-.39,1.68,-2.016,1.643,1.135,.01);
  item(scene,new T.PlaneGeometry(1.448,.965),new T.MeshLambertMaterial({map:texture(600,400,landscape)}),-.39,1.68,-2.008);
  const rug=group();
  box(rug,'#ad8e70',0,.011,0,3.32,.02,2.36,.01);
  surface(rug,new T.MeshLambertMaterial({map:texture(1020,690,woven)}),0,.022,0,3.31,2.35);

  const sofa=group();
  const rust='#cb603d',lightRust='#db6f48';
  shadow(sofa,3.88,1.7,.026,.62);
  for(const x of [-1.14,1.14])for(const z of [-.32,.32]) {
    cylinder(sofa,dark,x,.095,z,.049,.19,.034);
    shadow(sofa,.43,.29,.027,.51,x,z);
  }
  box(sofa,dark,0,.17,0,2.54,.064,.87,.023);
  box(sofa,rust,0,.285,0,2.7,.23,.982,.068);
  box(sofa,rust,0,.573,-.37,2.69,.69,.25,.085);
  for(const x of [-1.216,1.216])box(sofa,rust,x,.476,.005,.274,.46,.98,.085);
  for(const x of [-.54,.54]) {
    box(sofa,lightRust,x,.439,.095,1.072,.204,.796,.081);
    box(sofa,'#d86842',x,.745,-.207,1.07,.536,.263,.095).rotation.x=-.178;
  }
  const striped=new T.MeshLambertMaterial({map:texture(128,128,(ctx,w,h)=>{
    ctx.fillStyle='#ffe7bb';ctx.fillRect(0,0,w,h);
    ctx.fillStyle='#3a4937';
    for(let x=8;x<w;x+=20)ctx.fillRect(x,0,7,h);
  })});
  for(const [x,z,color,angle] of [[-.825,.04,'#f7dab1',-.29],[-.586,.163,'#c8892d',.12],[.815,.045,striped,.32]]) {
    const pillow=box(sofa,color,x,.725,z,.434,.433,.213,.09);
    pillow.rotation.set(-.26,-angle,angle);
  }
  const chair=group();
  shadow(chair,1.68,1.49);
  for(const x of [-.425,.425]) {
    for(const z of [-.347,.364])shadow(chair,.225,.238,.028,.58,x,z);
    box(chair,wood,x,.28,.293,.061,.557,.067,.009).rotation.x=-.25;
    box(chair,wood,x,.28,-.289,.061,.557,.067,.009).rotation.x=.18;
    box(chair,wood,x,.575,0,.086,.055,.86,.022).rotation.x=.063;
    box(chair,wood,x,.285,-.03,.064,.068,.775,.012);
  }
  box(chair,wood,0,.27,0,.89,.066,.741,.029);
  box(chair,'#69744f',0,.399,.03,.781,.24,.766,.106);
  box(chair,'#758258',0,.688,-.322,.83,.66,.23,.105).rotation.x=-.279;
  box(chair,'#efc38a',0,.596,-.07,.565,.256,.192,.079).rotation.x=-.325;

  const table=group();
  shadow(table,1.974,1.23,.027,.43);
  for(const x of [-.365,.365]) {
    cylinder(table,wood,x,.23,0,.152,.4,.192);
    shadow(table,.68,.68,.029,.725,x);
  }
  cylinder(table,'#b2784b',0,.456,0,.702,.065).scale.z=.621;
  function books(parent,x,y,z) {
    for(const [i,color] of ['#b55129','#ede4c9','#3a5648'].entries()) {
      const stack=group(x,y+i*.043,z,parent);
      stack.rotation.y=i*.12;
      box(stack,color,0,.021,0,.326,.042,.24);
      box(stack,'#efe6d4',0,.021,.008,.317,.027,.23);
    }
  }
  books(table,-.24,.489,.007);
  shadow(table,.59,.443,.492,.52,-.22,.017);
  shadow(table,.25,.25,.492,.54,.249,.092);
  cylinder(table,'#f4e3c5',.249,.531,.092,.115,.083,.064);
  cylinder(table,'#d68f61',.249,.573,.092,.097,.003);

  function plant(parent,x,y,z,s,pot) {
    const tree=group(x,y,z,parent);
    tree.scale.setScalar(s);
    cylinder(tree,pot,0,.214,0,.242,.425,.169);
    cylinder(tree,pot,0,.403,0,.254,.067);
    cylinder(tree,dark,0,.438,0,.22,.006);
    for(let j=0;j<3;j++) {
      const stem=group(0,.42,0,tree);
      stem.rotation.set(.107*j,j*2.7,.14,'YXZ');
      const h=1.39-j*.28;
      cylinder(stem,'#6b5632',0,h/2,0,.009,h,.022);
      for(let i=0;i<10;i++){
        const twig=group(0,h-.093*i,0,stem);
        twig.rotation.y=i*2.37+j;
        const leaf=oval(twig,['#4c6932','#759345','#3d602c','#889c43'][i%4],.169,.072,0,.213,.021,.105);
        leaf.rotation.set(i*.61,.13*i,.48);
      }
    }
  }
  plant(scene,-2.151,0,-1.566,.986,'#d9bc96');
  shadow(scene,1.11,1.14,.004,.44,-2.151,-1.566);

  // Bookcase with assorted pottery and cloth-bound books.
  const shelf=group(1.924,0,-1.842);
  shadow(shelf,1.75,.88,.004,.43);
  box(shelf,'#69412a',0,.851,-.168,1.185,1.457,.033);
  for(const x of [-.593,.593])box(shelf,wood,x,.806,0,.046,1.612,.402);
  for(let i=0;i<5;i++)box(shelf,wood,0,.129+i*.366,0,1.219,.044,.409);
  for(let i=0;i<2;i++)box(shelf,'#ad754f',i*.57-.285,.311,.172,.563,.316,.047);
  const colors=['#e5cda1','#354635','#cf6a41','#eee5cc','#917e59','#466262','#5c3323'];
  for(let row=1;row<=3;row++) {
    for(let i=0;i<8;i++){
      const h=.197+((i+row)*37%106)*.001;
      const x=(row===2?1:-1)*(.498-i*.073);
      const y=.151+row*.366+h/2;
      box(shelf,colors[(row+i)%7],x,y,.059,.068,h,.236);
      box(shelf,'#cda476',x,y+.048,.179,.05,.016,.005);
    }
  }
  books(shelf,.325,.517,.04);
  books(shelf,.297,1.249,.03);
  oval(shelf,'#d6b798',-.295,1.001,.037,.108,.12,.108);
  cylinder(shelf,'#d6b798',-.295,1.118,.037,.055,.063);
  plant(shelf,.235,1.616,.026,.351,'#e8c599');
  books(shelf,-.256,1.616,0);

  // A tall brass floor lamp and a low circular ottoman.
  const lamp=group(1.206,0,-1.285);
  shadow(lamp,.82,.82,.005,.35);
  cylinder(lamp,'#5e452a',0,.031,0,.2,.062,.215);
  cylinder(lamp,'#76572c',0,.734,0,.019,1.423);
  cylinder(lamp,new T.MeshLambertMaterial({color:'#fff4d7',emissive:'#936631'}),0,1.536,0,.221,.371,.341);
  cylinder(lamp,'#b98652',0,1.724,0,.225,.01);
  cylinder(lamp,'#fff4de',0,1.731,0,.213,.008);
  cylinder(lamp,'#946c37',0,1.753,0,.018,.07);
  const stool=group();
  shadow(stool,1.31,1.19);
  shadow(stool,.94,.94,.026,.67);
  cylinder(stool,wood,0,.101,0,.317,.186);
  cylinder(stool,'#bb7a34',0,.236,0,.399,.296);
  oval(stool,'#d79a4a',0,.375,0,.401,.08,.401);

  return index=>{
    const place=(part,x,z,yaw=0)=>{
      part.position.x=x;part.position.z=z;part.rotation.y=yaw;
    };
    if(index===1) {
      place(sofa,-2.018,.307,halfTurn/2);
      place(rug,-.44,.025,halfTurn/2);
      place(table,-.702,.296,halfTurn/2);
      place(chair,.227,-1.298,-.481);
      place(stool,.956,.729);
    } else {
      place(sofa,-.459,-1.429);
      place(rug,-.07,.105);
      place(table,-.196,-.022);
      place(chair,-1.863,.725,2.084);
      place(stool,1.345,.633);
    }
  };
}
