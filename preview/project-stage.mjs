import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { createHouseModelScene } from '../lib/house-model.mjs';

export function createProjectStage(container, options = {}) {
  const renderer = new THREE.WebGLRenderer({antialias:true,preserveDrawingBuffer:true});
  renderer.setPixelRatio(Math.min(devicePixelRatio,2));
  renderer.setClearColor(0xe8ede7);
  container.append(renderer.domElement);
  const scene = new THREE.Scene();
  scene.add(new THREE.HemisphereLight(0xffffff,0xd1dcd5,2.4));
  const light = new THREE.DirectionalLight(0xffffff,2);
  light.position.set(6,12,8);
  scene.add(light);
  const camera = new THREE.PerspectiveCamera(40,1,.01,1000);
  camera.position.set(5,5,5);
  const controls = new OrbitControls(camera,renderer.domElement);
  const cached = new Map();
  const loader = new THREE.ObjectLoader();
  function assetHash(id) { return /^(?:sha256:)?([a-f0-9]{64})$/.exec(id)?.[1]; }
  let aliases = new Map();
  const misses = new Map();
  async function loadAsset(hash) {
    if (!hash || cached.has(hash) || (misses.get(hash) ?? 0) > Date.now()) return;
    misses.set(hash,Date.now()+30000);
    try {
      const response = await fetch(options.assetBase + hash,{credentials:'same-origin'});
      if (!response.ok) return;
      const document = await response.json();
      // Migrated meshes use self-contained Three.js JSON from this revision.
      if (!document.object || document.images?.some(image=>typeof image.url==='string' && !image.url.startsWith('data:'))) return;
      cached.set(hash,await loader.parseAsync(document));
      misses.delete(hash);
    } catch { /* The scene reports unavailable assets and preserves the record. */ }
  }
  const model = createHouseModelScene({THREE,resolveAsset:id=>cached.get(aliases.get(id) ?? assetHash(id)) ?? null});
  scene.add(model.root);
  const render = () => renderer.render(scene,camera);
  controls.addEventListener('change',render);
  const observer = new ResizeObserver(() => {
    if (!container.clientWidth || !container.clientHeight) return;
    renderer.setSize(container.clientWidth,container.clientHeight,false);
    camera.aspect = container.clientWidth/container.clientHeight;
    camera.updateProjectionMatrix();
    render();
  });
  observer.observe(container);
  function fit(object = model.root) {
    const bounds = new THREE.Box3().setFromObject(object);
    if (bounds.isEmpty()) return;
    const sphere = bounds.getBoundingSphere(new THREE.Sphere());
    const radius = Math.max(.3,sphere.radius);
    controls.target.copy(sphere.center);
    const distance = radius/Math.sin(THREE.MathUtils.degToRad(20))*Math.max(1,1/camera.aspect);
    camera.position.copy(sphere.center).addScaledVector(new THREE.Vector3(1,.9,1).normalize(),distance*1.12);
    camera.near = Math.max(.005,distance/10000);
    camera.far = Math.max(1000,distance*20);
    camera.updateProjectionMatrix();
    controls.update();
    render();
  }
  return {
    async update(state,roomId) {
      const ids = new Set([...(state.model?.meshes ?? []),...(state.design?.instances ?? [])].map(m=>m.assetRevision).filter(Boolean));
      const entries = state.catalog?.assets ?? [];
      aliases = new Map((Array.isArray(entries)?entries:Object.entries(entries).map(([id,e])=>({...e,id}))).map(item=>[item.id,assetHash(item.sha256)]));
      await Promise.all([...new Set([...ids].map(id=>aliases.get(id) ?? assetHash(id)))].map(loadAsset));
      if (state.model) model.update(state.model,{design:state.design,records:state.records,roomId:roomId || null});
      render();
      return model.root.userData;
    },
    fit(roomId) {
      let room;
      if (roomId) model.root.traverse(node => { if (!room && node.userData.roomId === roomId) room = node; });
      fit(room ?? model.root);
    },
    capture() {
      render();
      const output = document.createElement('canvas');
      output.width=640;output.height=480;
      const ctx = output.getContext('2d'), source = renderer.domElement;
      const scale=Math.min(640/source.width,480/source.height);
      ctx.fillStyle='#e8ede7';ctx.fillRect(0,0,640,480);
      ctx.drawImage(source,(640-source.width*scale)/2,(480-source.height*scale)/2,source.width*scale,source.height*scale);
      return {width:640,height:480,mimeType:'image/png',dataUrl:output.toDataURL('image/png')};
    },
    dispose() { observer.disconnect(); controls.dispose();model.dispose();renderer.dispose(); },
  };
}
