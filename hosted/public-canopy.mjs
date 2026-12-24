import * as THREE from 'three';
import {canopyLevels,model} from './public-layouts.mjs';

const radians=degrees=>degrees*Math.PI/180;
const polar=(radius,angle,height)=>new THREE.Vector3(radius*Math.cos(angle),height,-radius*Math.sin(angle));
const up=new THREE.Vector3(0,1,0);

// Batch the trim by finish. Rounded millimetres and flat shading keep the
// self-contained Three.js documents compact without external textures.
function builder() {
  const batches=new Map();
  function shape(finish,points,faces,walkable=false,colors=[]) {
    const key=finish+(walkable?':tread':'');
    if(!batches.has(key))batches.set(key,{finish,walkable,vertices:[],indices:[],tints:[]});
    const {vertices,indices,tints}=batches.get(key), offset=vertices.length/3;
    for(const point of points)vertices.push(Math.round(point.x*1000),Math.round(point.y*1000),Math.round(point.z*1000));
    tints.push(...colors);
    for(const index of faces)indices.push(offset+index);
  }
  function tube(finish,points,width,sides=finish==='fret'?4:5) {
    const vertices=[], indices=[];
    let side;
    for(const [i,point] of points.entries()) {
      const tangent=points[Math.min(i+1,points.length-1)].clone().sub(points[Math.max(0,i-1)]).normalize();
      // Carry the cross-section around bends without a flip on vertical stems.
      if(!side)side=Math.abs(tangent.y)>.95?new THREE.Vector3(1,0,0):up.clone().cross(tangent);
      side.projectOnPlane(tangent).normalize();
      const normal=tangent.clone().cross(side);
      const radius=typeof width==='number'?width:width(i/(points.length-1));
      for(let j=0;j<sides;j++) {
        const angle=j/sides*Math.PI*2;
        vertices.push(point.clone().addScaledVector(side,radius*Math.cos(angle)).addScaledVector(normal,radius*Math.sin(angle)));
        if(i) {
          const a=(i-1)*sides+j,b=(i-1)*sides+(j+1)%sides;
          indices.push(a,b,a+sides,b,b+sides,a+sides);
        }
      }
    }
    shape(finish,vertices,indices);
  }
  function curve(finish,points,width,samples=9) {
    tube(finish,new THREE.CatmullRomCurve3(points).getPoints(samples),width);
  }
  function tread(points) {
    const normal=points[1].clone().sub(points[0]).cross(points[2].clone().sub(points[0]));
    if(normal.y<0)points.reverse();
    shape('step', [...points,...points.map(p=>p.clone().addScaledVector(up,-.08))], [
      0,1,2,0,2,3, 4,6,5,4,7,6, 0,4,1,4,5,1, 1,5,2,5,6,2, 2,6,3,6,7,3, 3,7,0,7,4,0,
    ],true);
  }
  function group(materials) {
    const root=new THREE.Group();
    for(const {finish,walkable,vertices,indices,tints} of batches.values()) {
      const geometry=new THREE.BufferGeometry();
      geometry.setAttribute('position',new THREE.Float32BufferAttribute(vertices,3));
      if(tints.length)geometry.setAttribute('color',new THREE.Uint8BufferAttribute(tints,3,true));
      geometry.setIndex(indices);
      const mesh=new THREE.Mesh(geometry,materials[finish]);
      mesh.scale.setScalar(.001);
      if(walkable)mesh.userData.walkable=true;
      root.add(mesh);
    }
    return root;
  }
  return {shape,tube,curve,tread,group};
}

const point=([x,y],height)=>new THREE.Vector3(x/1000,height,-y/1000);
const facets=points=>points.map((start,i)=>[start,points[(i+1)%points.length]]);
const matchingPoint=(a,b)=>a[0]===b[0]&&a[1]===b[1];
const matchingEdge=(a,b,wall)=>matchingPoint(a,wall.startMm)&&matchingPoint(b,wall.endMm)||
  matchingPoint(a,wall.endMm)&&matchingPoint(b,wall.startMm);

function archRail(build,edge,inner=false,openings=[]) {
  const [a,b]=edge.map(p=>point(p,0)), span=a.distanceTo(b);
  const panels=Math.max(1,Math.round(span/1.18));
  const top=inner?.89:1.04;
  const at=(t,h)=>a.clone().lerp(b,t).addScaledVector(up,h);
  for(let i=0;i<panels;i++) {
    const from=i/panels,to=(i+1)/panels;
    const center=at((from+to)/2,0);
    const angle=Math.atan2(-center.z,center.x);
    if(openings.some(degrees=>Math.abs(Math.atan2(Math.sin(angle-radians(degrees)),Math.cos(angle-radians(degrees))))<.16))continue;
    const on=(t,h)=>at(THREE.MathUtils.lerp(from,to,t),h);
    build.tube('bronze',[on(0,top),on(1,top)],.03,6);
    build.tube('fret',[on(0,.14),on(1,.14)],.019);
    for(const end of [0,1])build.tube('ivory',[on(end,.02),on(end,top)],.028);
    // A single fine arch in each outer bay keeps the gallery open.
    if(!inner)for(const end of [0,1]) {
      build.curve('fret',[on(end,.15),on(THREE.MathUtils.lerp(end,.5,.32),.65),on(.5,top)],.022,6);
    }
  }
}

function ringDeck(build,level,railOpenings) {
  const band=(outline,inside)=>{
    for(const [a,b] of facets(outline)) {
      const at=(p,height,offset)=>{
        const v=point(p,0);
        return v.multiplyScalar(1+offset/Math.hypot(v.x,v.z)).addScaledVector(up,height);
      };
      const sign=inside?-1:1;
      const profile=[[-.32,-.16],[-.25,.02],[-.08,.095],[.019,.035]].map(([height,offset])=>[height,offset*sign]);
      for(let i=0;i<profile.length-1;i++) {
        const [low,hi]=[profile[i],profile[i+1]];
        build.shape(i===1?'timber':'edge',[at(a,...low),at(b,...low),at(b,...hi),at(a,...hi)],[0,1,2,0,2,3]);
      }
      build.tube('bronze',[at(a,-.078,.095*sign),at(b,-.078,.095*sign)],.022);
    }
  };
  band(level.outer,false);
  band(level.inner,true);
  const roomIds=new Set(model.rooms.filter(room=>room.levelId===level.id).map(room=>room.id));
  const walls=model.walls.filter(wall=>wall.roomIds.some(id=>roomIds.has(id))&&wall.heightMm>900);
  for(const edge of facets(level.outer)) {
    if(!walls.some(wall=>matchingEdge(...edge,wall)))archRail(build,edge,false,railOpenings);
  }
  for(const edge of facets(level.inner))archRail(build,edge,true);

  // Splayed supports grow from the trunk below the rim, like branching ribs.
  for(const [i,vertex] of level.outer.entries()) {
    const angle=Math.atan2(vertex[1],vertex[0]), radius=Math.hypot(...vertex)/1000;
    for(const side of [-1,1]) {
      build.curve('edge',[
        polar(2.05,angle-side*.09,-1.7),polar(2.6,angle-side*.13,-1.41),
        polar(radius*.66,angle+side*.03,-.77),polar(radius-.11,angle+side*.09,-.29),
      ],t=>.13*(1-t)+.045,7);
    }
    if(i%2===0) {
      build.curve('ivory',[
        polar(2.42,angle-.04,-1.5),polar(radius*.66,angle-.04,-.92),polar(radius-.39,angle-.02,-.38),
      ],t=>.062-.029*t,6);
    }
  }
}

// Each outline has the same evenly spaced bearings, with individually
// profiled radii. Intersect the bearing with the actual chord for landings.
function edgeRadius(level,degrees) {
  const angle=radians((degrees%360+360)%360), sides=level.outer.length;
  const index=Math.floor(angle*sides/(2*Math.PI));
  const [x,y]=level.outer[index], [u,v]=level.outer[(index+1)%sides];
  return (x*v-y*u)/(Math.cos(angle)*(v-y)-Math.sin(angle)*(u-x))/1000;
}

function windingStair(build,{start,end,lower,upper,from,to,count}) {
  const startRadius=lower?edgeRadius(lower,start)-.08:5.67;
  const endRadius=edgeRadius(upper,end)-.08;
  const on=(t,offset,height)=>{
    const angle=THREE.MathUtils.lerp(start,end,t);
    const outside=Math.max(edgeRadius(upper,angle),lower?edgeRadius(lower,angle):0)+.56;
    const enter=THREE.MathUtils.smoothstep(t,0,.24), depart=THREE.MathUtils.smoothstep(t,.78,1);
    const radius=THREE.MathUtils.lerp(THREE.MathUtils.lerp(startRadius,outside,enter),endRadius,depart);
    return polar(radius+offset,radians(angle),THREE.MathUtils.lerp(from,to,t)+height);
  };
  const halfWidth=.52;
  for(let i=0;i<count;i++) {
    const a=i/count,b=(i+1)/count,h=on(b,0,0).y;
    const corners=[on(a,-halfWidth,0),on(a,halfWidth,0),on(b,halfWidth,0),on(b,-halfWidth,0)];
    corners.forEach(p=>{p.y=h;});
    build.tread(corners);
  }
  for(const side of [-1,1]) {
    const sidePoint=(t,h)=>on(t,side*halfWidth,h);
    const samples=h=>Array.from({length:33},(_,i)=>sidePoint(i/32,h));
    build.tube('edge',samples(-.12),.082,6);
    build.tube('bronze',samples(.98),.032,6);
    build.tube('fret',samples(.21),.019);
    const panels=Math.ceil(count/3);
    for(let i=0;i<panels;i++) {
      const a=i/panels,b=(i+1)/panels,mid=(a+b)/2;
      build.tube('ivory',[sidePoint(a,.01),sidePoint(a,1)],.028);
      for(const t of [a,b])build.curve('fret',[sidePoint(t,.22),sidePoint(mid,.46),sidePoint(a+b-t,.91)],.018,4);
    }
    build.tube('ivory',[sidePoint(1,.02),sidePoint(1,1)],.028);
  }
}

// Each bay grows from two stems at the balcony edge. The arch bows outward
// to a raised point, then sweeps back over the room into a folded leaf roof.
function pavilion(build,level,angle,halfWidth,height,glazed=true) {
  const center=radians(angle), half=radians(halfWidth);
  const radius=edgeRadius(level,angle);
  const crown=level.id==='roof';
  const eave=crown?2.32:1.97;
  const lean=crown?1.23:.75;
  const at=(x,h,offset=0)=>polar(edgeRadius(level,angle+halfWidth*x)+offset,center+x*half,h);
  const point=(x,depth)=>{
    const ridge=(1-Math.abs(x)**.68)**1.45;
    const tip=lean*ridge;
    const lip=at(x,eave+(height-eave)*ridge,.23+tip);
    const back=polar(1.395,center+half*x,crown?3.2:2.87);
    const p=lip.lerp(back,depth);
    p.y+=Math.sin(Math.PI*depth)*(.38-.93*ridge);
    return p;
  };
  const steps=12;
  const row=(fn,n=steps)=>Array.from({length:n+1},(_,i)=>fn(i/n));
  function patch(material,fn,width,depth) {
    const vertices=[],indices=[],colors=[];
    const glass=material==='glass';
    const border=new THREE.Color(glass?'#aaafaa':'#8f9d9e'), glow=new THREE.Color(glass?'#fffdf6':'#fafbf9');
    for(let i=0;i<=depth;i++)for(let j=0;j<=width;j++) {
      vertices.push(fn(j/width,i/depth));
      const brightness=glass ? Math.sin(Math.PI*i/depth)**.8*(1-(1-j/width)**3)
        : (1-(i/depth)**2)*(.74+.26*Math.sin(Math.PI*j/width));
      colors.push(...border.clone().lerp(glow,brightness).toArray().map(c=>Math.round(c*255)));
      if(i&&j) {
        const v=vertices.length-1,b=v-width-1;
        indices.push(b-1,v-1,b,b,v-1,v);
      }
    }
    build.shape(material,vertices,indices,false,colors);
  }
  for(const side of [-1,1]) {
    // Mirror the two halves at a sharp central ridge.
    const edge=t=>point(side*(1-t)**2,0);
    patch('vellum',(t,d)=>point(side*(1-t)**2,d),steps,7);
    build.tube('ivory',row(edge),t=>.098-.055*t,7);
    build.tube('bronze',row(t=>edge(t).addScaledVector(up,.086)),.028);
    for(const rib of side<0?[0,.53]:[.53]) {
      build.tube('bronze',row(d=>point(side*rib,d)),rib?.019:.034);
    }
    const stem=t=>at(side*(1+.047*Math.sin(t*Math.PI)),eave*t,.23-.42*(1-t)**2);
    build.tube('ivory',row(stem,7),t=>.145-.069*t,7);
    const tracery=t=>edge(1-Math.sqrt(1-t*t)).addScaledVector(up,-.53*(1-t));
    build.tube('bronze',row(tracery),t=>.05-.034*t);
    if(glazed) {
      const pane=(t,v)=>{
        const p=edge(t);
        const sill=at(side*(1-t)**2,.39,-.02);
        return sill.lerp(p,v).multiply(new THREE.Vector3(.982,1,.982));
      };
      patch('glass',pane,steps,8);
      const vein=(x,h)=>pane(1-Math.sqrt(x),h).multiply(new THREE.Vector3(1.005,1,1.005));
      build.tube('bronze',row(t=>vein(.42*Math.sin(Math.PI*t)**1.45,.12+.68*t)),.029);
      // The fine veins split away from the centre mullion.
      for(const h of [.25,.49]) {
        build.tube('bronze',row(t=>vein(t*(1-h),h+(1-h)*t),8),.018);
      }
    }
    build.curve('ivory',[at(side*.26,-1.36,-2.4),at(side*.63,-.58,-.6),stem(.12),stem(.63)],t=>.16-.08*t);
  }
  if(glazed)build.curve('ivory',[at(0,.08),at(0,1.3,.15),point(0,0)],.053);
  const tip=point(0,0);
  build.curve('bronze',[point(0,.27),tip,polar(radius+lean+.41,center,height+.61)],t=>.082*(1-t)+.01);
  if(!glazed) {
    const drop=tip.clone().addScaledVector(up,-.5);
    build.tube('bronze',[tip,drop],.014);
    build.tube('light',[drop,drop.clone().addScaledVector(up,-.18),drop.clone().addScaledVector(up,-.46)],
      t=>.01+.091*Math.sin(Math.PI*t),8);
  }
}

// Paired climbing strands carry the weight of the outside galleries. Leave
// the front open to keep both furniture layouts visible.
function climbingArch(build,start,end,from,to) {
  const at=(t,side)=>{
    const angle=THREE.MathUtils.lerp(start,end,t)+side*6*Math.sin(t*2*Math.PI);
    const r=THREE.MathUtils.lerp(from,to,t)+.84*Math.sin(t*Math.PI);
    return polar(r,radians(angle),3.3*t);
  };
  for(const side of [-1,1]) {
    const strand=Array.from({length:24},(_,i)=>at(i/23,side));
    build.tube('ivory',strand,t=>.115-.065*t,7);
    build.tube('bronze',strand.map(p=>p.clone().addScaledVector(up,.095)),.021);
  }
}

// Keep neighboring landings apart so an overhead flight clears the steps below.
const [main,loft,lookout]=canopyLevels;
const entranceStair={start:-60,end:-162,upper:main,from:-4.53,to:0,count:30};
const loftStair={start:-212,end:-121,lower:main,upper:loft,from:0,to:3.3,count:18};
const lookoutStair={start:-166,end:-225,lower:loft,upper:lookout,from:0,to:3.3,count:18};

export function canopyFurniture() {
  const material=(color,extra={})=>new THREE.MeshStandardMaterial({color,roughness:.76,flatShading:true,side:THREE.DoubleSide,...extra});
  const materials={
    timber:material('#897e6e'),edge:material('#c9c1b4'),step:material('#e3ded4'),
    ivory:material('#f6f3ea'),fret:material('#a7a8a1'),bronze:material('#766d5f'),
    vellum:material('#eef4f4',{vertexColors:true,transparent:true,opacity:.88,depthWrite:false,emissive:'#282f32'}),
    glass:new THREE.MeshBasicMaterial({vertexColors:true,side:THREE.DoubleSide,transparent:true,opacity:.69,depthWrite:false}),
    light:material('#fffbed',{emissive:'#fff6dd',emissiveIntensity:.88}),
  };
  const assets={};
  for(const level of canopyLevels) {
    const build=builder(),roof=builder();
    if(level.id==='main') {
      ringDeck(build,level,[entranceStair.end,loftStair.start]);
      windingStair(build,entranceStair);
      windingStair(build,loftStair);
      pavilion(roof,level,-113,15,3.59,false);
      pavilion(roof,level,-24,16,3.87,false);
      pavilion(roof,level,8,16,3.48);
      pavilion(roof,level,40,16,3.91);
      climbingArch(roof,-35,5,6.53,5.7);
    } else if(level.id==='upper') {
      ringDeck(build,level,[loftStair.end,lookoutStair.start]);
      windingStair(build,lookoutStair);
      pavilion(roof,level,-87,20,3.68);
      pavilion(roof,level,-47,20,4.16,false);
      pavilion(roof,level,-7,20,3.66);
      pavilion(roof,level,33,20,3.94);
      climbingArch(roof,-107,-66,5,4.96);
      climbingArch(roof,-16,21,5.6,5.35);
    } else {
      ringDeck(build,level,[lookoutStair.end]);
      for(const [angle,height,glazed] of [
        [-146,4.32,true],[-106,5.33,true],[-66,4.08,false],[-26,5.58,true],
        [14,4.31,true],[54,4.81,false],[94,4.29,true],
      ])pavilion(roof,level,angle,20,height,glazed);
    }
    const name={main:'canopy-main',upper:'canopy-loft',roof:'canopy-lookout'}[level.id];
    const group=build.group(materials);
    const cover=roof.group(materials);
    cover.userData.roof=true;
    group.add(cover);
    group.updateMatrixWorld(true);
    assets[name]=group;
  }
  return assets;
}
