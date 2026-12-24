import * as THREE from 'three';

// A sectioned timber column through the model. The profile flares into
// buttresses at the foot, with a flat end-grain cut above the roofline.
const profile = [
  [-4.58,3.25],[-4.26,2.91],[-3.7,2.53],[-2.9,2.19],[-2,2],[-1,1.91],
  [0,1.88],[.79,1.86],[1.68,1.83],[2.47,1.79],
  [3.3,1.77],[4.3,1.7],[5.28,1.67],
  [6.6,1.65],[7.44,1.62],[8.8,1.61],
  [9.56,1.58],[10.6,1.57],[11.6,1.55],[12.6,1.54],[13.08,1.54],
];
const sides = 76;
const heart = new THREE.Color('#c4b8a9'), sap = new THREE.Color('#e6ded1');
const dark = new THREE.Color('#837869'), light = new THREE.Color('#ded6c9');

function barkPoint(i, j) {
  const [y,radius] = profile[i];
  const a = j * 2 * Math.PI / sides;
  const angle = a + .05 * Math.sin(i * .55) + .049 * i;
  const fold = .5 + .5 * Math.cos(13 * a + 1.4 * Math.sin(i * .55 + a * 4));
  const foot = Math.max(0, 1 - i / 4) ** 2;
  const r = radius * (1 + .10 * (fold - .5) + .066 * Math.sin(5 * a - .13 * i)
    + foot * .41 * Math.max(0, Math.cos(7 * a)) ** 2);
  // The wood darkens where it meets the plinth and under the decks.
  const shade = dark.clone().lerp(light, .27 + .46 * fold);
  const distance = Math.min(...[-4.53,0,3.3,6.6,9.8].map(height=>Math.abs(y-height)));
  shade.multiplyScalar(1 - .4 * Math.exp(-1.7 * distance));
  return {x:r*Math.cos(angle) + .17*Math.sin(i*.38), y, z:r*Math.sin(angle) - .13*Math.cos(i*.31), shade};
}

function section(name, from, to, material) {
  const positions=[], colors=[], indices=[];
  function ring(i,scale,tint,connect) {
    const start=positions.length/3;
    for(let j=0;j<sides;j++) {
      const {x,y,z,shade}=barkPoint(i,j);
      positions.push(Math.round(x*scale*1000),Math.round(y*1000),Math.round(z*scale*1000));
      colors.push(...(tint??shade).toArray().map(c=>Math.round(c*255)));
      if(connect) {
        const a=start+j,b=start+(j+1)%sides;
        indices.push(a-sides,a,b-sides,b-sides,a,b);
      }
    }
  }
  for(let i=from;i<=to;i++)ring(i,1,null,i>from);
  // Duplicate the lip to keep the cut face flat and the bark normals smooth.
  ring(to,1,dark,false);
  ring(to,.925,heart,true);
  const growthRings=name==='crown'?7:4;
  for(let i=growthRings;i>0;i--) {
    const size=.84*i/growthRings;
    ring(to,size,sap,true);
    ring(to,size-.026,heart,true);
  }
  // A centre fan follows the bark's concave outline, even at the roots.
  function cap(start,i,top) {
    const center=positions.length/3;
    positions.push(0,Math.round(profile[i][0]*1000),0);
    colors.push(...heart.toArray().map(c=>Math.round(c*255)));
    for(let j=0;j<sides;j++) {
      const a=start+j,b=start+(j+1)%sides;
      if(top)indices.push(center,b,a);
      else indices.push(center,a,b);
    }
  }
  cap(positions.length/3-sides,to,true);
  if(from>0) {
    const base=positions.length/3;
    ring(from,1,heart,false);
    cap(base,from,false);
  }
  const geometry=new THREE.BufferGeometry();
  geometry.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));
  geometry.setAttribute('color',new THREE.Uint8BufferAttribute(colors,3,true));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  geometry.setAttribute('normal',new THREE.Int8BufferAttribute(
    Array.from(geometry.attributes.normal.array,n=>Math.round(n*127)),3,true));
  const mesh=new THREE.Mesh(geometry,material);
  mesh.name='trunk-'+name;
  mesh.scale.setScalar(.001);
  return mesh;
}

export function sampleTree() {
  const tree=new THREE.Group();
  const wood=new THREE.MeshStandardMaterial({vertexColors:true,roughness:1});
  const segments=[['base',0,6],['main',6,10],['upper',10,13],['roof',13,15],['crown',15,profile.length-1]];
  for(const [name,from,to] of segments)tree.add(section(name,from,to,wood));

  // The entrance stair lands on a thin, circular scale-model plinth.
  const plinth=new THREE.Mesh(new THREE.CylinderGeometry(6.55,6.5,.13,80,1,true),
    new THREE.MeshStandardMaterial({color:'#c2b8a8'}));
  plinth.position.y=-4.595;
  const bottom=new THREE.Mesh(new THREE.CircleGeometry(6.5,80),plinth.material);
  bottom.rotation.x=Math.PI/2;
  bottom.position.y=-.065;
  plinth.add(bottom);
  // Bake the soft shadow of the flared foot into the plinth. Serialize
  // the buffers directly so ObjectLoader retains the custom vertex colors.
  const ring=new THREE.RingGeometry(1.5,6.55,80,6);
  const top=new THREE.BufferGeometry();
  top.setIndex(ring.index);
  top.setAttribute('position',ring.attributes.position);
  const tints=[];
  const shadow = new THREE.Color('#91877a'), paper = new THREE.Color('#f0eee7');
  for(let i=0;i<top.attributes.position.count;i++) {
    const {x,y}=new THREE.Vector3().fromBufferAttribute(top.attributes.position,i);
    const r = Math.hypot(x,y) - .9 * Math.max(0,Math.cos(7*Math.atan2(y,x))) ** 2;
    const t = THREE.MathUtils.smoothstep(r, 2.12, 5.42);
    tints.push(...shadow.clone().lerp(paper,t).toArray().map(c=>Math.round(c*255)));
  }
  top.setAttribute('color',new THREE.Uint8BufferAttribute(tints,3,true));
  const surface=new THREE.Mesh(top,new THREE.MeshBasicMaterial({vertexColors:true}));
  surface.rotation.x=-Math.PI/2;
  surface.position.y=.065;
  plinth.add(surface);
  tree.add(plinth);
  tree.updateMatrixWorld(true);
  return tree;
}
