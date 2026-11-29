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
  async function loadAsset(id) {
    const hash = assetHash(id);
    if (!hash || cached.has(id)) return;
    try {
      const response = await fetch(options.assetBase + hash,{credentials:'same-origin'});
      if (!response.ok) return;
      const document = await response.json();
      // Migrated meshes use self-contained Three.js JSON from this revision.
      if (!document.object || document.images?.some(image=>typeof image.url==='string' && !image.url.startsWith('data:'))) return;
      cached.set(id,await loader.parseAsync(document));
    } catch { /* The scene reports unavailable assets and preserves the record. */ }
  }
  const model = createHouseModelScene({THREE,resolveAsset:id=>cached.get(id) ?? null});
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
      await Promise.all([...ids].map(loadAsset));
      if (state.model) model.update(state.model,{design:state.design,roomId:roomId || null});
      render();
      return model.root.userData;
    },
    fit(roomId) {
      let room;
      if (roomId) model.root.traverse(node => { if (!room && node.userData.roomId === roomId) room = node; });
      fit(room ?? model.root);
    },
    capture() { render(); return {mimeType:'image/png',dataUrl:renderer.domElement.toDataURL('image/png')}; },
    dispose() { observer.disconnect(); controls.dispose();model.dispose();renderer.dispose(); },
  };
}
