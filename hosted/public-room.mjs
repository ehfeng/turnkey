import * as T from 'three';
import {roomDimensions} from './public-dimensions.mjs';
import {buildRoom} from './public-model.mjs';

const initial={yaw:.646,pitch:.522};
const planView={yaw:0,pitch:Math.PI/2};

// Fit the cutaway's actual silhouette with the same margins at any screen ratio.
function frame(camera,{yaw,pitch},width,height) {
  const aspect=width/height;
  camera.position.setFromSphericalCoords(12,Math.PI/2-pitch,yaw);
  camera.rotation.set(-pitch,yaw,0,'YXZ');
  camera.updateMatrixWorld();
  const bounds=new T.Box3();
  for(const x of [-2.85,2.7])for(const z of [-2.25,2.1]) {
    const top=x>0&&z>0?0:2.76;
    for(const y of [-.21,top])bounds.expandByPoint(camera.worldToLocal(new T.Vector3(x,y,z)));
  }
  const center=bounds.getCenter(new T.Vector3());
  const size=bounds.getSize(new T.Vector3());
  // Reserve a paper margin for the projected dimensions in CSS pixels.
  const margin=Math.min(49,Math.max(31,width*.08));
  const scale=Math.max(1,Math.min((width-2*margin)/size.x,(height-1.65*margin)/size.y));
  const halfHeight=height/(2*scale);
  center.y-=margin*.18/scale;
  camera.left=center.x-halfHeight*aspect;
  camera.right=center.x+halfHeight*aspect;
  camera.top=center.y+halfHeight;
  camera.bottom=center.y-halfHeight;
  camera.updateProjectionMatrix();
}

export function mountRoom(canvas) {
  const context=canvas.getContext('webgl2',{antialias:true,alpha:true});
  if(!context)throw Error('The interactive room needs WebGL 2.');
  const renderer=new T.WebGLRenderer({canvas,context,alpha:true});
  renderer.setClearColor(0,0);
  const dimensions=roomDimensions(canvas.parentElement.querySelector('.dimensions'));
  renderer.shadowMap.enabled=true;
  renderer.shadowMap.autoUpdate=false;
  const scene=new T.Scene();
  const camera=new T.OrthographicCamera(-1,1,1,-1,.1,32);
  const daylight=new T.DirectionalLight(0xffedd2,1.9);
  daylight.position.set(-6,5.15,2.4);
  daylight.castShadow=true;
  const shadow=daylight.shadow;
  Object.assign(shadow.camera,{left:-4,right:4,top:4,bottom:-4,near:.1,far:18});
  shadow.mapSize.set(1536,1536);
  shadow.normalBias=.011;
  shadow.radius=4.2;
  const fill=new T.DirectionalLight(0xf3f6ff,1.48);
  fill.position.set(1.8,6,4.4);
  scene.add(daylight,fill,new T.HemisphereLight(0xfffaff,0xffdec0,1.42));
  const arrange=buildRoom(scene);
  const motion=matchMedia('(prefers-reduced-motion: reduce)');
  let view={...initial},orbit={...initial},plan=false,drag,animation;
  let layout=0;
  function draw() {
    const w=canvas.clientWidth,h=canvas.clientHeight;
    if(!w||!h)return;
    frame(camera,view,w,h);
    dimensions(camera,w,h,plan && view.pitch === planView.pitch,layout);
    renderer.render(scene,camera);
  }
  function resize(force=false) {
    const ratio=Math.min(window.devicePixelRatio,2);
    const parent=canvas.parentElement;
    const w=Math.max(1,Math.round(parent.clientWidth*ratio));
    const h=Math.max(1,Math.round(parent.clientHeight*ratio));
    if(!force&&w===canvas.width&&h===canvas.height)return;
    renderer.setSize(w,h,false);
    draw();
  }
  function setLayout(index) {
    layout=index;
    arrange(index);
    renderer.shadowMap.needsUpdate=true;
    draw();
  }
  function rotate(yaw,pitch) {
    cancelAnimationFrame(animation);
    orbit={yaw:T.MathUtils.clamp(yaw,.025,1.54),pitch:T.MathUtils.clamp(pitch,.227,1.295)};
    view=orbit;
    animation=requestAnimationFrame(draw);
  }
  function setPlan(active) {
    plan=active;
    drag=null;
    cancelAnimationFrame(animation);
    const from=view,target=plan?planView:orbit;
    const start=performance.now();
    function step(time) {
      const t=motion.matches?1:T.MathUtils.smoothstep(time-start,0,390);
      view={yaw:T.MathUtils.lerp(from.yaw,target.yaw,t),pitch:T.MathUtils.lerp(from.pitch,target.pitch,t)};
      draw();
      if(t<1)animation=requestAnimationFrame(step);
    }
    step(start);
  }
  function reset() {
    orbit={...initial};
    setPlan(false);
  }

  canvas.addEventListener('pointerdown',event=>{
    if(plan||event.button!==0||!event.isPrimary)return;
    canvas.setPointerCapture(event.pointerId);
    drag={id:event.pointerId,x:event.clientX,y:event.clientY,...view};
  });
  canvas.addEventListener('lostpointercapture',()=>{drag=null});
  canvas.addEventListener('pointermove',event=>{
    if(!drag||event.pointerId!==drag.id)return;
    const scale=2/canvas.clientWidth;
    rotate(drag.yaw+(drag.x-event.clientX)*scale,drag.pitch+(event.clientY-drag.y)*scale);
  });
  canvas.addEventListener('keydown',event=>{
    if(plan||event.altKey||event.ctrlKey||event.metaKey)return;
    const move={ArrowLeft:[-.09,0],ArrowRight:[.09,0],ArrowUp:[0,.09],ArrowDown:[0,-.09]}[event.key];
    if(!move)return;
    event.preventDefault();
    rotate(view.yaw+move[0],view.pitch+move[1]);
  });
  canvas.addEventListener('webglcontextrestored',()=>{renderer.shadowMap.needsUpdate=true;resize(true)});
  arrange(0);
  renderer.shadowMap.needsUpdate=true;
  resize(true);
  new ResizeObserver(()=>resize()).observe(canvas.parentElement);
  return {setLayout,setPlan,reset};
}
