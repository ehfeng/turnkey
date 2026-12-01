import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { createHouseModelScene, viewAssetRevisions } from '../lib/house-model.mjs';

export function createProjectStage(container, options = {}) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setClearColor(0xe8ede7);
  container.append(renderer.domElement);
  const scene = new THREE.Scene();
  scene.add(new THREE.HemisphereLight(0xffffff, 0xd1dcd5, 2.4));
  const light = new THREE.DirectionalLight(0xffffff, 2);
  light.position.set(6, 12, 8);
  scene.add(light);
  const camera = new THREE.PerspectiveCamera(40, 1, 0.01, 1000);
  camera.position.set(5, 5, 5);
  const controls = new OrbitControls(camera, renderer.domElement);
  const cached = new Map();
  const loader = new THREE.ObjectLoader();
  function assetHash(id) {
    return /^(?:sha256:)?([a-f0-9]{64})$/.exec(id)?.[1];
  }
  let aliases = new Map();
  const misses = new Map();
  async function loadAsset(hash) {
    misses.set(hash, Date.now() + 30000);
    try {
      const response = await fetch(options.assetBase + hash, { credentials: 'same-origin' });
      if (!response.ok) return;
      const document = await response.json();
      // Migrated meshes use self-contained Three.js JSON from this revision.
      if (
        !document.object ||
        document.images?.some((image) => typeof image.url === 'string' && !image.url.startsWith('data:'))
      )
        return;
      cached.set(hash, await loader.parseAsync(document));
      misses.delete(hash);
    } catch {
      /* The scene reports unavailable assets and preserves the record. */
    }
  }
  const model = createHouseModelScene({
    THREE,
    resolveAsset: (id) => cached.get(aliases.get(id) ?? assetHash(id)) ?? null,
  });
  scene.add(model.root);
  const frames = new Set();
  let displayedState, displayedRoom;
  let disposed = false;
  function status() {
    const unavailableAssetIds = [...(model.root.userData.unavailableAssetIds ?? [])];
    const unmeasuredRoomIds = [...(model.root.userData.unmeasuredRoomIds ?? [])];
    return { complete: !unavailableAssetIds.length && !unmeasuredRoomIds.length, unavailableAssetIds, unmeasuredRoomIds };
  }
  const render = () => {
    renderer.render(scene, camera);
    for (const listener of frames) listener();
  };
  let cameraChanges = 0;
  controls.addEventListener('change', () => {
    cameraChanges++;
    render();
  });
  let width, height;
  function resize() {
    const w = container.clientWidth, h = container.clientHeight;
    if (!w || !h || (w === width && h === height)) return;
    width = w;
    height = h;
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    if (model.root.children.length) render();
  }
  resize();
  const observer = new ResizeObserver(resize);
  observer.observe(container);
  function fit(roomId) {
    let room;
    if (roomId) model.root.traverse((node) => {
      if (!room && node.userData.roomId === roomId) room = node;
    });
    const bounds = new THREE.Box3().setFromObject(room ?? model.root);
    if (bounds.isEmpty()) return render();
    const sphere = bounds.getBoundingSphere(new THREE.Sphere());
    const radius = Math.max(0.3, sphere.radius);
    controls.target.copy(sphere.center);
    const distance = (radius / Math.sin(THREE.MathUtils.degToRad(20))) * Math.max(1, 1 / camera.aspect);
    camera.position
      .copy(sphere.center)
      .addScaledVector(new THREE.Vector3(1, 0.9, 1).normalize(), distance * 1.12);
    camera.near = Math.max(0.005, distance / 10000);
    camera.far = Math.max(1000, distance * 20);
    camera.updateProjectionMatrix();
    if (!controls.update()) render();
  }
  let endPick;
  function pickSurface() {
    endPick?.();
    const canvas=renderer.domElement;
    return new Promise((resolve,reject)=>{
      let start;
      const previous=canvas.style.cursor;
      canvas.style.cursor='crosshair';
      const clean=()=>{
        canvas.style.cursor=previous;endPick=undefined;
        canvas.removeEventListener('pointerdown',down,true);canvas.removeEventListener('pointerup',up,true);
        window.removeEventListener('keydown',escape);
      };
      const cancel=()=>{clean();reject(Error('Placement cancelled.'));};
      const escape=e=>{if(e.key==='Escape')cancel();};
      const down=e=>{if(e.button===0)start=[e.clientX,e.clientY];};
      const up=e=>{
        if(e.button!==0 || !start||Math.hypot(e.clientX-start[0],e.clientY-start[1])>6)return;
        const rect=canvas.getBoundingClientRect(),ray=new THREE.Raycaster();
        ray.setFromCamera({x:2*(e.clientX-rect.left)/rect.width-1,y:1-2*(e.clientY-rect.top)/rect.height},camera);
        for(const hit of ray.intersectObject(model.root,true)) {
          let owner,visible=true;
          for(let n=hit.object;n;n=n.parent) {if(!n.visible) visible=false;if(n.userData.entityId) owner=n;}
          if(!visible || !owner)continue;
          clean();resolve({point:hit.point.toArray(),id:owner.userData.entityId,kind:owner.userData.kind});return;
        }
        clean();reject(Error('Pick a visible floor or wall.'));
      };
      endPick=cancel;
      canvas.addEventListener('pointerdown',down,true);canvas.addEventListener('pointerup',up,true);
      window.addEventListener('keydown',escape);
    });
  }
  return {
    pickSurface,
    cancelPick:()=>endPick?.(),
    isDisplaying: (state, roomId) => state === displayedState && roomId === displayedRoom,
    canCapture(state, roomId) {
      return this.isDisplaying(state, roomId) && !(model.root.userData.unavailableAssetIds ?? []).some(id => {
        const hash = aliases.get(id) ?? assetHash(id);
        return hash && (misses.get(hash) ?? 0) <= Date.now();
      });
    },
    status,
    readPose() {
      return { position: camera.position.toArray(), target: controls.target.toArray(), zoom: camera.zoom };
    },
    applyPose(pose) {
      if (
        ![pose?.position, pose?.target].every(
          (v) => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite),
        )
      )
        return;
      camera.position.fromArray(pose.position);
      controls.target.fromArray(pose.target);
      if (Number.isFinite(pose.zoom) && pose.zoom > 0 && pose.zoom <= 1000) camera.zoom = pose.zoom;
      camera.updateProjectionMatrix();
      controls.update();
      render();
    },
    raycast(clientX, clientY) {
      const rect = renderer.domElement.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;
      const ray = new THREE.Raycaster();
      ray.setFromCamera(
        { x: ((clientX - rect.left) / rect.width) * 2 - 1, y: 1 - ((clientY - rect.top) / rect.height) * 2 },
        camera,
      );
      const hit = ray.intersectObject(model.root, true).find((entry) => entry.object.visible);
      return hit?.point.toArray() ?? null;
    },
    project(world) {
      if (!Array.isArray(world) || world.length !== 3 || !world.every(Number.isFinite)) return null;
      const point = new THREE.Vector3(...world).project(camera);
      if (Math.abs(point.z) > 1 || Math.abs(point.x) > 1 || Math.abs(point.y) > 1) return null;
      const rect = renderer.domElement.getBoundingClientRect();
      return {
        x: rect.left + ((point.x + 1) * rect.width) / 2,
        y: rect.top + ((1 - point.y) * rect.height) / 2,
      };
    },
    onFrame(listener) {
      frames.add(listener);
      return () => frames.delete(listener);
    },
    async update(state, roomId, { fitView = false, onShell } = {}) {
      const ids = viewAssetRevisions(state.model, state.design, roomId);
      const entries = state.catalog?.assets ?? [];
      aliases = new Map(
        (Array.isArray(entries) ? entries : Object.entries(entries).map(([id, e]) => ({ ...e, id }))).map(
          (item) => [item.id, assetHash(item.sha256)],
        ),
      );
      const hashes = [...new Set([...ids].map(id => aliases.get(id) ?? assetHash(id)))];
      const needed = hashes.filter(hash => hash && !cached.has(hash) && (misses.get(hash) ?? 0) <= Date.now());
      const modelOptions = { design: state.design, records: state.records, roomId: roomId || null, validatedState: state };
      let shellCamera;
      if (!displayedState && needed.length && fitView) {
        // Measured walls and floors are already in the snapshot. Show them
        // while retained meshes load, but only acknowledge the final frame.
        model.update(state.model, modelOptions);
        fit(roomId);
        shellCamera = cameraChanges;
        onShell?.();
      }
      await Promise.all(needed.map(loadAsset));
      if (disposed) return model.root.userData;
      model.update(state.model, modelOptions);
      // Respect navigation during loading. An untouched camera still fits the
      // exact retained geometry, which may extend past the measured shell.
      if (fitView && (shellCamera === undefined || cameraChanges === shellCamera)) fit(roomId);
      else render();
      displayedState = state;
      displayedRoom = roomId;
      return model.root.userData;
    },
    fit,
    capture() {
      // The stage preserves its drawing buffer. Read the last displayed pixels,
      // including intervening camera changes, without submitting another frame.
      const output = document.createElement('canvas');
      output.width = 640;
      output.height = 480;
      const ctx = output.getContext('2d'),
        source = renderer.domElement;
      const scale = Math.min(640 / source.width, 480 / source.height);
      ctx.fillStyle = '#e8ede7';
      ctx.fillRect(0, 0, 640, 480);
      ctx.drawImage(
        source,
        (640 - source.width * scale) / 2,
        (480 - source.height * scale) / 2,
        source.width * scale,
        source.height * scale,
      );
      return { width: 640, height: 480, mimeType: 'image/png', dataUrl: output.toDataURL('image/png') };
    },
    dispose() {
      disposed = true;
      endPick?.();
      observer.disconnect();
      frames.clear();
      controls.dispose();
      model.dispose();
      renderer.dispose();
    },
  };
}
