import * as THREE from 'three';
import {keyHint,learnShortcut,shortcutHelp,shortcutKeys} from './keyboard-hints.mjs';

// One sphere and one camera for the entire finish comparison.
export function mountReviewPanorama(container, views, fileUrl) {
  const picker=document.createElement('select');
  picker.setAttribute('aria-label','Panorama finish');
  views.forEach((v,i)=>picker.add(new Option(v.title,String(i))));
  const canvas=document.createElement('canvas');
  canvas.tabIndex=0;
  canvas.setAttribute('aria-label','360° finish study. Drag or use the arrow keys to look around.');
  const status=document.createElement('output');
  status.setAttribute('aria-live','polite');
  const view=document.createElement('div');
  view.className='tk-panorama-view';
  view.append(canvas);
  container.append(picker,view,status);
  let renderer;
  try {renderer=new THREE.WebGLRenderer({canvas,antialias:true});}
  catch {status.textContent='360° preview unavailable on this device.';return ()=>{};}
  const scene=new THREE.Scene(),camera=new THREE.PerspectiveCamera(70,1,.1,4);
  camera.rotation.order='YXZ';
  const sphere=new THREE.SphereGeometry(1,96,48);
  sphere.scale(-1,1,1);sphere.rotateY(-Math.PI/2);
  const mesh=new THREE.Mesh(sphere,new THREE.MeshBasicMaterial());
  scene.add(mesh);
  let generation=0,drag;
  const draw=()=>renderer.render(scene,camera);
  function resize() {
    const w=canvas.clientWidth,h=canvas.clientHeight;
    if(!w||!h)return;
    renderer.setSize(w,h,false);camera.aspect=w/h;camera.updateProjectionMatrix();draw();
  }
  const observer=new ResizeObserver(resize);observer.observe(canvas);
  async function select() {
    const request=++generation;
    status.textContent='Loading panorama…';
    try {
      const texture=await new THREE.TextureLoader().loadAsync(fileUrl(views[Number(picker.value)].file));
      if(request!==generation){texture.dispose();return;}
      if(!mesh.material.map) {
        canvas.setAttribute('aria-keyshortcuts',shortcutKeys('panorama.look'));
        canvas.after(keyHint('panorama.look'));
        shortcutHelp(canvas,['panorama.look']);
      }
      texture.colorSpace=THREE.SRGBColorSpace;texture.wrapS=THREE.RepeatWrapping;
      mesh.material.map?.dispose();mesh.material.map=texture;mesh.material.needsUpdate=true;
      status.textContent='';draw();
    } catch {if(request===generation)status.textContent='The panorama image is unavailable.';}
  }
  function turn(dx,dy) {
    const pitch=THREE.MathUtils.clamp(camera.rotation.x+dy,-1.55,1.55);
    if(!dx && pitch===camera.rotation.x)return false;
    camera.rotation.y+=dx;
    camera.rotation.x=pitch;
    draw();
    return true;
  }
  canvas.onpointerdown=e=>{drag=[e.clientX,e.clientY];canvas.setPointerCapture(e.pointerId);};
  canvas.onpointermove=e=>{if(drag){turn((e.clientX-drag[0])*.006,(e.clientY-drag[1])*.006);drag=[e.clientX,e.clientY];}};
  canvas.onpointerup=canvas.onpointercancel=()=>drag=null;
  canvas.onkeydown=e=>{
    const delta={ArrowLeft:[.15,0],ArrowRight:[-.15,0],ArrowUp:[0,.15],ArrowDown:[0,-.15]}[e.key];
    if(!delta || !mesh.material.map || e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey)return;
    e.preventDefault();e.stopPropagation();
    if(turn(...delta))learnShortcut('panorama.look');
  };
  picker.onchange=select;void select();resize();
  return ()=>{generation++;observer.disconnect();mesh.material.map?.dispose();mesh.material.dispose();mesh.geometry.dispose();renderer.dispose();renderer.forceContextLoss();};
}
