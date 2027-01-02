import * as THREE from 'three';
import { addShortcut, keyHint, learnShortcut, matchesPlainKey, shortcutHelp, shortcutKeys } from './keyboard-hints.mjs';
import { depthInView, interiorNear } from './camera-depth.mjs';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { createHouseModelScene, viewAssetRevisions } from '../lib/house-model.mjs';
import { planToScene } from '../lib/frame.mjs';
import { unpackGeometryBuffers } from '../shared/geometry-buffers.mjs';
import { createTextureLoader } from './texture-loader.mjs';
import { prepareRender } from './prepare-render.mjs';
import { createWallTransparency } from './wall-transparency.mjs';
import { modelWallClassifications, isOutdoorRoom } from './wall-classification.mjs';
import { createFloorFocus } from './floor-focus.mjs';
import { enableFloorPicking } from './floor-picking.mjs';
import { createRenderScheduler } from './render-scheduler.mjs';
import { createReviewFixtures } from './review-fixtures.mjs';
import { createWalkView } from './walk-view.mjs';
import { walkLabel, walkShortcuts } from './walk-controls.mjs';
import {
  canTrackWalkthroughLocation, createWalkthroughLinkButton, setWalkthroughPose, trackWalkthroughLocation, writeWalkthroughLink,
} from './walkthrough-link.mjs';
import { createDoorControls } from './door-controls.mjs';
import {lightingBackground, lightingBlur, stillOrigin} from './still-lighting.mjs';
import {applyRoomEnvironments,roomEnvironmentTextures} from './room-environment.mjs';

const orbitArrows = { ArrowLeft: [-5, 0], ArrowRight: [5, 0], ArrowUp: [0, 5], ArrowDown: [0, -5] };
export const projectStageFov = 40;

export function roomViewBounds(root, model, roomId, roomContext = [],viewOptions={}) {
  // Retained meshes can have frozen local transforms. Propagate those through
  // their new scene parents before asking Three for individual subtree bounds.
  root.updateWorldMatrix(true, true, true);
  if(viewOptions.contentOnly) return {bounds:new THREE.Box3().setFromObject(root)};
  const room = model.rooms.find(row => row.id === roomId);
  const footprint = room?.polygonMm;
  // Keep a pitched ceiling or authored fixture in the frame without fitting
  // the neighboring room at the other end of a shared structural wall.
  const roomMeshes = new Set((model.meshes ?? []).filter(mesh => mesh.roomId === roomId).map(mesh => mesh.id));
  for (const projected of roomContext) {
    if (projected.roomId === roomId) roomMeshes.add(projected.meshId);
  }
  const regions = new Set(), surfaces = new Set();
  function belongsToRoom(node) {
    for (let owner = node; owner; owner = owner.parent) {
      if (owner.userData.roomId) return owner.userData.roomId === roomId || (viewOptions.sampleRoomIds??[]).includes(owner.userData.roomId);
      if (owner.userData.kind === 'mesh') return roomMeshes.has(owner.userData.entityId);
    }
    return false;
  }
  const bounds = new THREE.Box3(), floor = new THREE.Box3();
  if (footprint?.length) {
    const elevation = model.levels.find(level => level.id === room.levelId).elevationMm;
    for (const [x, y] of footprint) floor.expandByPoint(new THREE.Vector3(...planToScene(x,y,elevation)));
    bounds.copy(floor);
    for (const wall of model.walls) {
      if (wall.roomIds.includes(roomId)) bounds.max.y = Math.max(bounds.max.y, (elevation + wall.heightMm) / 1000);
    }
  } else bounds.setFromObject(root);
  root.traverse(node => {
    const { kind, entityId } = node.userData;
    if ((node.userData.roomRegion || node.userData.roomSurface) && belongsToRoom(node)) {
      (node.userData.roomRegion ? regions : surfaces).add(node);
    }
    if (node.userData.roomId === roomId || kind === 'furniture' || (kind === 'mesh' && roomMeshes.has(entityId))) {
      bounds.union(new THREE.Box3().setFromObject(node));
    }
  });
  // Keep the author's cutaway even when the measured camera fit includes a
  // tall gable. Traced floors use the classic viewer's lower sightlines.
  if (regions.size || surfaces.size) return {bounds,sampleObjects:viewOptions.mixedSamples ? new Set([...regions,...surfaces]) : regions.size ? regions : surfaces};
  if (floor.isEmpty()) return {bounds};
  floor.max.y = Math.max(floor.min.y, bounds.max.y);
  return { bounds, region: { min: floor.min.toArray(), max: floor.max.toArray(),
    footprint: footprint.map(([x, y]) => [x / 1000, -y / 1000]) } };
}

export function createProjectStage(container, options = {}) {
  // Only the interactive drawing board shows paper behind the model.
  // Saved images and ordinary embedded canvases keep their solid background.
  const paper = container.hasAttribute('data-drawing-board');
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ alpha: paper, antialias: true, preserveDrawingBuffer: true, reversedDepthBuffer: true });
  } catch (cause) {
    // Browsers may deny context creation by returning null or throwing.
    const error = new Error('Unable to initialize WebGL 2.', {cause});
    error.code = 'webgl_unavailable';
    throw error;
  }
  const environment = roomEnvironmentTextures(renderer);
  const {offscreenSize} = options;
  renderer.setPixelRatio(offscreenSize ? 1 : Math.min(devicePixelRatio, 2));
  const background = getComputedStyle(container).getPropertyValue('--parchment').trim() || '#F3EDE1';
  renderer.setClearColor(background, paper ? 0 : 1);
  const prepareLighting = options.still && background.toLowerCase() === lightingBackground &&
    location.origin === stillOrigin;
  let lighting;
  container.append(renderer.domElement);
  const scene = new THREE.Scene();
  const overviewScenery = options.overviewScenery;
  const levelScenery = options.levelScenery;
  if (overviewScenery) scene.add(overviewScenery);
  if (levelScenery?.size) scene.add(...levelScenery.values());
  scene.add(new THREE.HemisphereLight(0xffffff, 0x9b9b90, 1.8));
  const light = new THREE.DirectionalLight(0xfff7e9, 2.2);
  light.position.set(4, 8, 6);
  scene.add(light);
  const camera = new THREE.PerspectiveCamera(projectStageFov, 1, 0.005, 1000);
  const verticalFov = camera.fov;
  const modelBounds = new THREE.Box3(), referenceBounds = new THREE.Box3();
  const direction = new THREE.Vector3(), nearest = new THREE.Vector3();
  function updateDepthRange(bounds) {
    // A fixed walkthrough near plane loses centimetres of depth precision
    // in exterior views. Project the closest corner along the viewing axis,
    // leaving half the free space for moving doors and floor transitions.
    camera.getWorldDirection(direction);
    for (const axis of ['x', 'y', 'z']) {
      nearest[axis] = direction[axis] >= 0 ? bounds.min[axis] : bounds.max[axis];
    }
    const clearance = bounds.isEmpty() ? 0 : nearest.sub(camera.position).dot(direction);
    let near = THREE.MathUtils.clamp(clearance * 0.5, 0.005, 0.5);
    if (!renderer.capabilities.reversedDepthBuffer) near = interiorNear(camera, reviewReference ?? model.root, near);
    if (near !== camera.near) {
      camera.near = near;
      camera.updateProjectionMatrix();
    }
  }
  camera.position.set(5, 5, 5);
  const controls = new OrbitControls(camera, renderer.domElement);
  const canvas = renderer.domElement;
  const cached = new Map();
  const loader = createTextureLoader(THREE, renderer.capabilities.maxTextureSize);
  function assetHash(id) {
    return /^(?:sha256:)?([a-f0-9]{64})$/.exec(id)?.[1];
  }
  let aliases = new Map();
  let presentation = new Map();
  function resolvedHash(id) {
    const original = aliases.get(id) ?? assetHash(id);
    return presentation.get(original) ?? original;
  }
  const misses = new Map(), pending = new Map();
  const neededAsset = hash => hash && !cached.has(hash) && (misses.get(hash) ?? 0) <= Date.now();
  // The plan may start a download just before the user switches to 3D.
  // Both views must wait for that same result before reporting a missing asset.
  function loadAsset(hash) {
    if (!pending.has(hash)) {
      pending.set(hash, fetchGeometry(hash).finally(() => {
        pending.delete(hash);
        if (!cached.has(hash)) misses.set(hash, Date.now() + 30000);
      }));
    }
    return pending.get(hash);
  }
  async function fetchGeometry(hash) {
    try {
      const url = options.assetUrl?.(hash) ?? options.assetBase + hash;
      const response = await (options.fetchAsset ?? fetch)(url, { credentials: 'same-origin' });
      if (!response.ok) return;
      const document = await response.json();
      // Migrated meshes use self-contained Three.js JSON from this revision.
      if (
        !document.object ||
        document.images?.some((image) => typeof image.url === 'string' && !image.url.startsWith('data:'))
      )
        return;
      if (disposed) return;
      const source = await loader.parseAsync(unpackGeometryBuffers(document));
      if (disposed) return;
      if (options.reviewFixtures) source.userData.reviewFixtureAsset = hash;
      if (prepareLighting && !lighting) {
        source.traverse(node => {
          if (node.userData.turnkeyRoomEnvironment?.sigma === lightingBlur) lighting ??= environment.prepare();
        });
      }
      cached.set(hash, source);
      misses.delete(hash);
    } catch {
      /* The scene reports unavailable assets and preserves the record. */
    }
  }
  const model = createHouseModelScene({
    THREE,
    resolveAsset: id => cached.get(resolvedHash(id)) ?? null,
  });
  scene.add(model.root);
  const frames = new Set();
  let displayedState, displayedRoom, displayedDesign, displayedFixtures;
  let wholeModel = false;
  let cutaway, selectedBounds, restoreMaterials, disposeRetiredMaterials;
  let reviewReference, referenceCutaway;
  let createCutaway, floorFocus, floorFrameTime, restoreEntities, endPick;
  let walkFloorId;
  let disposed = false, readyToRender = false, prepareFirstDraw = false;
  function exitWalk({wholeHouse=false,notify=true}={}) {
    if (!walkView?.stage) return;
    walkLocation?.cancel();
    floorFocus?.focus(wholeHouse ? null : walkFloorId,{immediate:true});
    walkFloorId=undefined;
    setWalkFloor();
    controls.enabled = true;
    cutaway?.dispose();
    cutaway = createCutaway?.();
    updateNavigation();
    render();
    if(notify)container.dispatchEvent(new CustomEvent('turnkey:walk-exit',{detail:{wholeHouse}}));
  }
  const animation = createRenderScheduler({ render(time) {
    const walking = walkView?.step(time);
    const doorMoving = doors.step(time);
    render(time);
    const moving = walking || doorMoving || floorFocus?.transitioning;
    if (moving) animation.request();
    options.onMotionFrame?.(time, moving && container.dataset.reviewView === '3d');
  } });
  const fixtures = options.reviewFixtures ? createReviewFixtures({
    canvas, panel: options.reviewTools ?? container, getRoot: () => model.root, getCamera: () => camera,
    enabled: () => !disposed && !endPick && !floorFocus?.transitioning && !reviewReference && !container.hasAttribute('data-review-measuring'),
    isHidden: (node, point) => cutaway?.isCutAway(node, point), invalidate: animation.request,
  }) : null;
  const doors = createDoorControls(canvas, {
    getCamera: () => camera, invalidate: animation.request,
    isCutAway: (node, point) => !walkView?.stage && cutaway?.isCutAway(node, point),
    enabled: () => !disposed && !endPick && !walkView?.moving && !floorFocus?.transitioning &&
      !reviewReference && !fixtures?.claimed && !container.hasAttribute('data-review-measuring') &&
      (!floorFocus || floorFocus.focusedId || walkView?.stage),
  });
  const navigation = options.floorNavigation ? document.createElement('button') : null;
  const walkKeys = navigation && document.createElement('div');
  function walkthroughURL(url, writePose) {
    if (walkView.stage !== 'inside' || walkView.moving || !walkFloorId) return null;
    options.walkthroughAddress(url, walkFloorId);
    return writePose(url, readPose());
  }
  const shareableWalk = navigation && options.walkthroughAddress;
  const trackAddress = shareableWalk && options.trackWalkthroughAddress !== false;
  const walkLocation = trackAddress ? trackWalkthroughLocation(url => walkthroughURL(url, setWalkthroughPose)) : null;
  const shareWalk = shareableWalk ? createWalkthroughLinkButton(() => walkthroughURL(new URL(location.href), writeWalkthroughLink)) : null;
  const orbitHint = navigation && !options.still ? keyHint('dollhouse.orbit') : null;
  const walkView = options.floorNavigation ? createWalkView({
    canvas, scene, camera, controls, escapeTarget: options.escapeTarget,
    isCutAway: (node, point) => cutaway?.isCutAway(node, point),
    canSteer: () => !disposed && !endPick && !fixtures?.claimed && !container.hasAttribute('data-review-measuring'),
    // Replacing the measured shell resets the walkable surfaces and camera.
    canEnter: () => Boolean(displayedState && floorFocus?.focusedId && !floorFocus.transitioning && walkView.available && !endPick && !reviewReference),
    onExit() {
      learnShortcut('walk.exit');
      exitWalk({wholeHouse:true});
    },
    invalidate: animation.request,
    onChange() {
      controls.enabled = !walkView.stage;
      if (walkView.stage==='inside' && floorFocus?.focusedId) {
        walkFloorId=floorFocus.focusedId;
        if (!walkView.moving) {
          floorFocus.focus(null,{immediate:true});
          walkView.setModel(model.root,{preserveWalk:true});
        }
      }
      updateNavigation();
      walkLocation?.update();
      animation.request();
    },
  }) : null;
  const floorPicker = options.floorNavigation ? enableFloorPicking(canvas, {
    getHouse: () => !container.hasAttribute('data-review-measuring') && !fixtures?.claimed && !walkView?.stage && floorFocus && !floorFocus.focusedId && !floorFocus.transitioning && !endPick && !reviewReference ? model.root : null,
    getCamera: () => camera,
    isCutAway: (node, point) => cutaway?.isCutAway(node, point),
    onHover: id => floorFocus?.hover(id),
    onFloor: id => {
      selectFloor(id, { animate: true });
      container.dispatchEvent(new CustomEvent('turnkey:pick-level',{detail:{id}}));
    },
  }) : null;
  if (navigation) {
    navigation.type = 'button';
    navigation.hidden = true;
    navigation.className = 'stage-floor-navigation';
    navigation.addEventListener('click', () => {
      if (walkView.stage) exitWalk();
      else {
        selectFloor(null, { animate: true });
        container.dispatchEvent(new CustomEvent('turnkey:pick-level',{detail:{id:null}}));
      }
    });
    walkKeys.className = 'tk-walk-keys tk-hint-group';
    walkKeys.hidden = true;
    walkKeys.append(...walkShortcuts.map(id => keyHint(id)));
    container.append(navigation, walkKeys);
    if (shareWalk) {
      shareWalk.classList.add('stage-walkthrough-link');
      container.append(shareWalk);
    }
    canvas.tabIndex = 0;
  }
  if (orbitHint) {
    orbitHint.classList.add('tk-orbit-hint');
    canvas.after(orbitHint);
    canvas.addEventListener('keydown', orbitOnArrow);
  }

  function updateNavigation() {
    if (!navigation) return;
    const walking = Boolean(walkView.stage);
    const focused = Boolean(floorFocus?.focusedId);
    navigation.hidden = !focused && !walking;
    if (shareWalk) {
      shareWalk.hidden = walkView.stage !== 'inside' || (trackAddress && canTrackWalkthroughLocation());
      shareWalk.disabled = walkView.moving || !walkFloorId;
    }
    // This also runs on every movement frame. Only rebuild when the action changes.
    if (!navigation.firstChild || walking !== container.hasAttribute('data-review-walking')) {
      container.toggleAttribute('data-review-walking', walking);
      walkKeys.hidden = !walking;
      navigation.textContent = walking ? 'Exit walkthrough' : options.assemblyLabel ?? 'Whole house';
      if (walking) addShortcut(navigation, 'walk.exit');
      else {
        navigation.classList.remove('tk-key-owner');
        navigation.removeAttribute('aria-keyshortcuts');
      }
      const keys = walking ? walkShortcuts : orbitHint ? ['dollhouse.orbit'] : [];
      shortcutHelp(canvas, keys);
      if (keys.length) canvas.setAttribute('aria-keyshortcuts', keys.map(id => shortcutKeys(id)).join(' '));
      else canvas.removeAttribute('aria-keyshortcuts');
    }
    let hint = '3D design. Drag to orbit.';
    if (walking) hint = walkLabel;
    else if (displayedState && focused && walkView.available) hint = 'Click the floor to enter the walkthrough.';
    else if (floorFocus && !focused) hint = 'Click a floor to isolate it. Drag to orbit.';
    if (orbitHint && !walking) hint += ' Use arrow keys to orbit.';
    if (doors.available && (walking || focused || !floorFocus)) hint += ' Click a door or closet panel to open or close it.';
    canvas.setAttribute('aria-label', hint);
  }

  function setWalkFloor() {
    const id = floorFocus?.focusedId;
    walkView.setModel(id ? model.root.children.find(group => group.userData.levelId === id) : null);
  }

  function selectFloor(id, { animate = false } = {}) {
    if (!floorFocus || (id === floorFocus.focusedId && (animate || !floorFocus.transitioning))) return;
    exitWalk();
    const fromHover = floorFocus.hoveredId;
    floorPicker.clear();
    floorFrameTime = undefined;
    floorFocus.focus(id, { immediate: !animate, fromHover });
    setWalkFloor();
    updateNavigation();
    render();
  }

  function arrangeFloors(state) {
    const { rooms, levels, walls, meshes = [] } = state.model;
    const roomLevels = new Map(rooms.map(room => [room.id, room.levelId]));
    const wallLevels = new Map(walls.map(wall => [wall.id, wall.levelId ?? roomLevels.get(wall.roomIds[0])]));
    const meshLevels = new Map(meshes.map(mesh => [mesh.id, mesh.levelId ?? roomLevels.get(mesh.roomId)]));
    const meshById = new Map(meshes.map(mesh => [mesh.id, mesh]));
    const furnitureLevels = new Map(state.design?.instances.map(item => [item.id, roomLevels.get(item.roomId)]));
    const idsByKind = { room: roomLevels, wall: wallLevels, mesh: meshLevels, furniture: furnitureLevels };
    const groups = new Map();
    // Keep the rendered entities in world coordinates. The scene reconciler
    // expects them back under its root before updating or disposing them.
    const entities = [...model.root.children];
    const unplaced = new THREE.Group();
    unplaced.userData.unplaced = true;
    for (const object of entities) {
      const { kind, entityId } = object.userData;
      const id = kind === 'opening' ? wallLevels.get(object.userData.wallId) : idsByKind[kind]?.get(entityId);
      if (!id) { unplaced.add(object); continue; }
      if (!groups.has(id)) {
        const group = new THREE.Group();
        group.userData = { levelId: id, elevationMm: levels.find(level => level.id === id)?.elevationMm };
        groups.set(id, group);
        model.root.add(group);
      }
      const mesh = kind === 'mesh' ? meshById.get(entityId) : undefined;
      if (kind === 'room' || mesh?.replaces?.group === 'rooms') object.userData.walkable = true;
      if (mesh?.levelId && !mesh.roomId && !mesh.replaces) object.userData.walkFloorY = -(mesh.positionMm?.[2] ?? 0) / 1000;
      groups.get(id).add(object);
    }
    if (unplaced.children.length) model.root.add(unplaced);
    restoreEntities = () => {
      model.root.remove(...groups.values(), unplaced);
      // The reconciler can reuse these wrappers after a mesh changes ownership.
      for (const object of entities) {
        delete object.userData.walkFloorY;
        delete object.userData.walkable;
      }
      model.root.add(...entities);
    };
    if (groups.size) floorFocus = createFloorFocus({ THREE, root: model.root, invalidate: animation.request,
      reducedMotion: () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches });
  }

  function clearFloors() {
    floorPicker?.clear();
    floorFocus?.dispose();
    floorFocus = undefined;
    floorFrameTime = undefined;
    restoreEntities?.();
    restoreEntities = undefined;
    walkView?.setModel(null);
    updateNavigation();
  }
  function status() {
    const unavailableAssetIds = [...(model.root.userData.unavailableAssetIds ?? [])];
    const unmeasuredRoomIds = [...(model.root.userData.unmeasuredRoomIds ?? [])];
    return { complete: !unavailableAssetIds.length && !unmeasuredRoomIds.length, unavailableAssetIds, unmeasuredRoomIds };
  }
  let deferDraw = options.still === true;
  const render = time => {
    // A camera or resize event can arrive before the requested floor has
    // geometry. Never expose other floors as a substitute for that view.
    if (!readyToRender && !reviewReference) return;
    updateDepthRange(reviewReference ? referenceBounds : modelBounds);
    if (walkView?.stage === 'inside' && cutaway) {
      const reveal = walkView.wallReveal;
      if (reveal < 1) cutaway.reveal?.(reveal);
      else { cutaway.dispose(); cutaway = undefined; }
    } else if (!floorFocus?.hoveredId) cutaway?.update({ camera, target: controls.target });
    // Composite the current cutaway beneath the floor fade, using authored
    // sightlines even while the other floors are temporarily moving apart.
    if (floorFocus?.transitioning) {
      const delta = time == null || floorFrameTime == null ? 0 : Math.min((time - floorFrameTime) / 1000, 0.08);
      const moving = floorFocus.update(delta);
      if (!moving) {
        floorFrameTime = undefined;
        cutaway?.update({camera, target: controls.target});
      } else if (time != null) floorFrameTime = time;
    }
    referenceCutaway?.update({camera,target:controls.target});
    // Initial update, fit and orbit still apply their normal camera and
    // cutaway changes. A one-shot capture needs only the last GPU submission.
    if (deferDraw) return;
    draw();
  };
  function draw() {
    if (overviewScenery || levelScenery?.size) {
      const showScenery = wholeModel && !walkView?.stage && !reviewReference;
      const level = floorFocus?.focusedId;
      if (overviewScenery) overviewScenery.visible = showScenery && !level;
      for (const [id, object] of levelScenery ?? []) object.visible = showScenery && (!level || level === id);
    }
    if (prepareFirstDraw) {
      prepareFirstDraw = false;
      prepareRender(renderer, scene, camera);
    }
    renderer.render(scene, camera);
    for (const listener of frames) listener();
  }
  let cameraChanges = 0, pendingFit;
  function orbit(degrees, elevation = 0) {
    if (!controls.enabled) return;
    if (degrees) controls.rotateLeft(-THREE.MathUtils.degToRad(degrees));
    if (elevation) controls.rotateUp(THREE.MathUtils.degToRad(elevation));
  }
  function orbitOnArrow(event) {
    if (!controls.enabled || !readyToRender || endPick ||
        (container.dataset.reviewView && container.dataset.reviewView !== '3d') ||
        event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        !Object.hasOwn(orbitArrows, event.key)) return;
    event.preventDefault();
    const previous = cameraChanges;
    orbit(...orbitArrows[event.key]);
    if (previous !== cameraChanges) learnShortcut('dollhouse.orbit');
  }
  function stopSettling() {
    if (pendingFit !== undefined) cancelAnimationFrame(pendingFit);
    pendingFit = undefined;
  }
  // An automatic camera change clears the floor picker's pending tap.
  // Give the gesture priority as soon as it starts, even before a drag.
  canvas.addEventListener('pointerdown', stopSettling, true);
  controls.addEventListener('change', () => {
    stopSettling();
    cameraChanges++;
    floorPicker?.clear();
    render();
  });
  let width, height;
  function resize() {
    const w = offscreenSize?.width ?? container.clientWidth, h = offscreenSize?.height ?? container.clientHeight;
    if (!w || !h || (w === width && h === height)) return;
    width = w;
    height = h;
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    // A comparison can move from a landscape still to a portrait panel.
    // Hold the field of view on the shorter edge without changing the pose.
    if (options.fitShortEdge) camera.fov = camera.aspect >= 1 ? verticalFov :
      2 * THREE.MathUtils.radToDeg(Math.atan(Math.tan(THREE.MathUtils.degToRad(verticalFov) / 2) / camera.aspect));
    camera.updateProjectionMatrix();
    if (model.root.children.length) {
      floorPicker?.clear();
      render();
    }
  }
  resize();
  const observer = offscreenSize ? null : new ResizeObserver(resize);
  observer?.observe(container);
  function fit(roomId, levelId = null) {
    stopSettling();
    exitWalk();
    selectFloor(levelId);
    fitCamera(defaultFrame(roomId, levelId));
  }
  function defaultFrame(roomId, levelId) {
    const level = levelId && model.root.children.find(group => group.userData.levelId === levelId);
    const bounds = roomId && selectedBounds ? selectedBounds : new THREE.Box3().setFromObject(level || model.root);
    if (overviewScenery && !roomId && !levelId) bounds.expandByObject(overviewScenery);
    if (bounds.isEmpty()) return null;
    const sphere = bounds.getBoundingSphere(new THREE.Sphere());
    return {center:sphere.center.toArray(), radius:Math.max(0.3, sphere.radius)};
  }
  function fitCamera(frame, direction = new THREE.Vector3(1, 0.8, 1).normalize()) {
    if (!frame) return render();
    controls.target.fromArray(frame.center);
    const vertical = THREE.MathUtils.degToRad(camera.fov) / 2;
    const horizontal = Math.atan(Math.tan(vertical) * camera.aspect);
    const distance = 1.1 * frame.radius / Math.sin(Math.min(vertical, horizontal));
    camera.zoom = 1;
    camera.position
      .copy(controls.target)
      .addScaledVector(direction, distance);
    camera.far = Math.max(1000, distance * 20);
    camera.updateProjectionMatrix();
    if (!controls.update()) render();
  }
  // The first visit can reveal geometry past the measured walls. Show all
  // detail immediately at the current pose, then ease to the true extent.
  // Any navigation or camera input takes priority over the automatic fit.
  function settleFrame(from, to, isCurrent, onFinish) {
    render();
    // The first animation timestamp can predate a long shader compile.
    // Start the clock after drawing, and limit the jump on a slow frame.
    let last = performance.now(), elapsed = 0;
    function step() {
      pendingFit = undefined;
      if (disposed || walkView?.stage || reviewReference || endPick || (isCurrent && !isCurrent())) return;
      const now = performance.now();
      elapsed += Math.min(50, now - last);
      last = now;
      const u = THREE.MathUtils.smoothstep(elapsed, 0, 200);
      if (u === 1) {
        fitCamera(to);
        onFinish();
        return;
      }
      if (u > 0) {
        fitCamera({
          center:from.center.map((x,i)=>THREE.MathUtils.lerp(x, to.center[i], u)),
          radius:THREE.MathUtils.lerp(from.radius, to.radius, u),
        });
      }
      pendingFit = requestAnimationFrame(step);
    }
    pendingFit = requestAnimationFrame(step);
  }
  function pickSurface() {
    endPick?.();
    exitWalk();
    floorPicker?.clear();
    walkView?.clearMarker();
    return new Promise((resolve,reject)=>{
      let start;
      const previous=canvas.style.cursor;
      canvas.style.cursor='crosshair';
      container.setAttribute('data-review-picking','');
      const clean=()=>{
        container.removeAttribute('data-review-picking');
        canvas.style.cursor=previous;endPick=undefined;
        canvas.removeEventListener('pointerdown',down,true);canvas.removeEventListener('pointerup',up,true);
        window.removeEventListener('keydown',escape);
      };
      const cancel=()=>{clean();reject(Error('Placement cancelled.'));};
      const escape=e=>{
        if(!matchesPlainKey(e,shortcutKeys('furniture.cancel'))||document.fullscreenElement||
           e.target.closest?.('dialog[open], details[open], input, textarea, select, [contenteditable]'))return;
        e.preventDefault();
        learnShortcut('furniture.cancel');
        cancel();
      };
      const down=e=>{if(e.button===0)start=[e.clientX,e.clientY];};
      const up=e=>{
        if(e.button!==0 || !start||Math.hypot(e.clientX-start[0],e.clientY-start[1])>6)return;
        const rect=canvas.getBoundingClientRect(),ray=new THREE.Raycaster();
        ray.setFromCamera({x:2*(e.clientX-rect.left)/rect.width-1,y:1-2*(e.clientY-rect.top)/rect.height},camera);
        for(const hit of ray.intersectObject(model.root,true)) {
          let owner,visible=true;
          for(let n=hit.object;n;n=n.parent) {if(!n.visible) visible=false;if(n.userData.entityId) owner=n;}
          if(!visible || !owner || cutaway?.isCutAway(hit.object, hit.point))continue;
          clean();resolve({point:hit.point.toArray(),id:owner.userData.entityId,kind:owner.userData.kind});return;
        }
        clean();reject(Error('Pick a visible floor or wall.'));
      };
      endPick=cancel;
      canvas.addEventListener('pointerdown',down,true);canvas.addEventListener('pointerup',up,true);
      window.addEventListener('keydown',escape);
    });
  }
  function visibleReviewHit(clientX,clientY) {
      const rect = renderer.domElement.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;
      const ray = new THREE.Raycaster();
      ray.setFromCamera(
        { x: ((clientX - rect.left) / rect.width) * 2 - 1, y: 1 - ((clientY - rect.top) / rect.height) * 2 },
        camera,
      );
      const hit = ray.intersectObject(model.root, true).find(entry => {
        for (let node = entry.object; node; node = node.parent) if (!node.visible) return false;
        return !cutaway?.isCutAway(entry.object, entry.point);
      });
      return hit;
  }

  function setReviewReference(object) {
    referenceCutaway?.dispose();
    referenceCutaway = undefined;
    if (reviewReference) scene.remove(reviewReference);
    reviewReference = object;
    model.root.visible = !object;
    if (object) {
      exitWalk();
      floorPicker?.clear();
      scene.add(object);
      referenceBounds.setFromObject(object);
      referenceCutaway = createWallTransparency(object);
    }
    if (!disposed) render();
  }

  function readPose() {
    return { position: camera.position.toArray(), target: controls.target.toArray(), zoom: camera.zoom };
  }

  return {
    setReviewReference,
    async loadPlanAsset(hash) {
      if (disposed || !hash || assetHash(hash) !== hash) return;
      if (neededAsset(hash)) await loadAsset(hash);
      const root = cached.get(hash);
      if (!disposed && root) return {root};
    },
    setReviewLevel: selectFloor,
    frameReviewLevel(id) {
      const orbit = camera.position.clone().sub(controls.target).normalize();
      fitCamera(options.reviewLevelFrame?.(id) ?? defaultFrame(null, id), orbit);
    },
    endReviewWalk: () => exitWalk({notify:false}),
    startReviewWalk(levelId, point) {
      if (!walkView || !floorFocus || !displayedState) return false;
      selectFloor(levelId);
      const level=displayedState.model.levels.find(row=>row.id===levelId);
      if (!level || !walkView.enterFromPlan(planToScene(point[0],point[1],level.elevationMm))) return false;
      updateNavigation();
      animation.request();
      return true;
    },
    restoreWalkthrough(levelId, pose) {
      if (!walkView || !floorFocus || disposed || endPick || reviewReference ||
          !displayedState?.model.levels.some(level => level.id === levelId)) return false;
      stopSettling();
      selectFloor(levelId);
      if (!walkView.available) return false;
      walkView.restorePose(pose);
      return true;
    },
    get isWalking() { return Boolean(walkView?.stage); },
    get walkingLevelId() { return walkFloorId; },
    updateWalkthroughLocation() { walkLocation?.update(); },
    pickSurface,
    cancelPick:()=>endPick?.(),
    // A plan can replace the browser draft without rebuilding a hidden 3D scene.
    isDisplaying: (state, roomId) => state === displayedState && roomId === displayedRoom && state?.design === displayedDesign,
    canCapture(state, roomId) {
      return this.isDisplaying(state, roomId) && !(model.root.userData.unavailableAssetIds ?? []).some(id => {
        const hash = resolvedHash(id);
        return hash && (misses.get(hash) ?? 0) <= Date.now();
      });
    },
    status,
    readPose,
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
      // A moved camera already renders through the change listener.
      if (!controls.update()) render();
    },
    raycast(clientX,clientY) {
      return visibleReviewHit(clientX,clientY)?.point.toArray()??null;
    },
    reviewWallAt(clientX,clientY) {
      if (endPick || reviewReference || fixtures?.claimed || disposed) return null;
      const hit=visibleReviewHit(clientX,clientY);
      for(let node=hit?.object;node;node=node.parent) {
        const {kind,entityId,wallId}=node.userData;
        if (kind==='furniture' || node.userData.inlineSlidingDoor || node.userData.hingedDoor) return null;
        if (kind==='wall') return entityId;
        if (wallId && (displayedState?.model.walls.some(w=>w.id===wallId) ||
            displayedState?.review?.wallRooms?.[displayedRoom]?.walls.some(f=>f.id===wallId))) return wallId;
        if (kind==='mesh') {
          const replacement=displayedState?.model.meshes?.find(m=>m.id===entityId)?.replaces;
          if(replacement?.group==='walls') return replacement.id;
        }
      }
      return null;
    },
    project(world) {
      if (!Array.isArray(world) || world.length !== 3 || !world.every(Number.isFinite)) return null;
      const point = new THREE.Vector3(...world).project(camera);
      if (!depthInView(camera, point.z) || Math.abs(point.x) > 1 || Math.abs(point.y) > 1) return null;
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
    refreshReviewFixtures() {
      if (disposed || !fixtures || !displayedState || displayedFixtures === displayedState.reviewFixtures) return;
      fixtures.detach();
      displayedFixtures = displayedState.reviewFixtures;
      fixtures.attach(model.root, displayedFixtures);
      render();
    },
    async update(state, roomId, { fitView = false, levelId, onShell, isCurrent, showShell = true } = {}) {
      stopSettling();
      const ids = viewAssetRevisions(state.model, state.design, roomId, state.roomContext);
      const entries = state.catalog?.assets ?? [];
      aliases = new Map(
        (Array.isArray(entries) ? entries : Object.entries(entries).map(([id, e]) => ({ ...e, id }))).map(
          (item) => [item.id, assetHash(item.sha256)],
        ),
      );
      // Some migrated captures recorded a faded wall. The verified build may
      // supply an exact copy with the original authored material settings.
      presentation = new Map(Object.entries(state.presentationAssets ?? {})
        .filter(([original, replacement]) => assetHash(original) && assetHash(replacement))
        .map(([original, replacement]) => [assetHash(original), assetHash(replacement)]));
      const hashes = [...new Set([...ids].map(resolvedHash))];
      const needed = hashes.filter(neededAsset);
      const modelOptions = { draftDiagnostics: options.draftPreview ? [] : undefined, design: state.design, records: state.records, roomContext: state.roomContext, roomId: roomId || null, validatedState: state };
      function updateScene(shell = false) {
        wholeModel = !roomId;
        const selectedFloor = !roomId && (fitView ? levelId : walkFloorId ?? floorFocus?.focusedId);
        exitWalk();
        clearFloors();
        cutaway?.dispose();
        cutaway = createCutaway = undefined;
        fixtures?.detach();
        disposeRetiredMaterials?.();
        disposeRetiredMaterials = restoreMaterials?.();
        restoreMaterials = undefined;
        selectedBounds = undefined;
        model.update(state.model, modelOptions);
        doors.setModel(model.root);
        restoreMaterials = applyRoomEnvironments(model.root, environment.get);
        environment.finishUpdate();
        displayedFixtures = state.reviewFixtures;
        fixtures?.attach(model.root, displayedFixtures);
        modelBounds.setFromObject(model.root);
        if (floorPicker && !roomId) {
          arrangeFloors(state);
          if (selectedFloor) floorFocus?.focus(selectedFloor, { immediate: true });
          setWalkFloor();
        }
        if (!roomId && !options.authored && !options.floorNavigation && !state.source && !state.roomContext?.length) return;
        const { bounds, region, sampleObjects } = roomId
          ? roomViewBounds(model.root, state.model, roomId, state.roomContext,state.roomViewOptions?.[roomId]) : {};
        selectedBounds = bounds;
        const classifications = modelWallClassifications(state.model);
        renderer.localClippingEnabled = [...classifications.values()].some(wall => wall.spans.length > 1);
        const outdoor = new Set(state.model.rooms.filter(isOutdoorRoom).map(room => room.id));
        const openers = new Map(state.model.openings.map(opening => [opening.id, opening]));
        const meshes = state.model.meshes ?? [];
        const meshRooms = new Map(), wallMeshes = new Map(), mountedOpenings = new Map();
        for (const mesh of meshes) {
          const baseline = mesh.replaces;
          meshRooms.set(mesh.id, mesh.roomId ?? (baseline?.group === 'rooms' ? baseline.id : undefined));
          if (baseline?.group === 'walls') wallMeshes.set(mesh.id, baseline.id);
          if (baseline?.group === 'openings') {
            const opening = openers.get(baseline.id);
            if (opening?.kind === 'window') wallMeshes.set(mesh.id, opening.wallId);
            if (opening?.kind === 'door') mountedOpenings.set(mesh.id, opening.wallId);
          }
        }
        const representedWalls = new Map();
        for (const { roomId: scope, meshId, representedBy } of state.roomContext ?? []) {
          if (scope !== roomId || !representedBy || !wallMeshes.has(meshId)) continue;
          const wallId = wallMeshes.get(meshId);
          const previous = representedWalls.get(representedBy);
          representedWalls.set(representedBy, previous === undefined || previous === wallId ? wallId : null);
        }
        // A captured room can represent several walls, each with its own
        // authored wallId. Bind the wrapper only for a single represented wall.
        for (const [meshId, wallId] of representedWalls) if (wallId) wallMeshes.set(meshId, wallId);
        createCutaway = initial => createWallTransparency(model.root, {
          // A furniture-only load won't bring new floor sightlines.
          shell: initial && (roomId || meshes.length)
            ? {wallIds:classifications, fadedWallIds:opening?.fadedWalls} : undefined,
          roomRegion: region, sampleObjects, measuredFloorSamples: options.measuredFloorSamples ?? true,
          willShow: floorFocus?.willShow, editMaterial: floorFocus?.editMaterial,
          wallClassificationFor: id => classifications.get(id),
          sampleSpace(node) {
            for (let parent = node; parent; parent = parent.parent) {
              const { roomId: id, kind, entityId } = parent.userData;
              if (outdoor.has(id) || kind === 'room' && outdoor.has(entityId) ||
                  kind === 'mesh' && outdoor.has(meshRooms.get(entityId))) return false;
            }
            return !outdoor.has(roomId);
          },
          wallFor(node) {
            const { kind, entityId } = node.userData;
            if (kind === 'wall') return entityId;
            if (kind === 'mesh') return wallMeshes.get(entityId);
          },
          attachmentWallFor(node) {
            if (node.userData.kind === 'mesh') return mountedOpenings.get(node.userData.entityId);
          },
        });
        cutaway = createCutaway(shell);
      }
      // Start the requests before submitting the first frame so transfer can
      // overlap scene construction and shader compilation.
      const assets = Promise.all(needed.map(loadAsset));
      const initialLoad = showShell && !displayedState && needed.length > 0 && fitView;
      const framing = initialLoad ? options.framingCache : undefined;
      const opening = framing?.get(roomId, levelId, camera.aspect);
      let shellCamera, shellFrame;
      if (initialLoad) {
        // Measured walls and floors are already in the snapshot. Show them
        // while retained meshes load, but only acknowledge the final frame.
        updateScene(true);
        readyToRender = model.root.children.length > 0 && (!levelId || floorFocus?.focusedId === levelId);
        if (readyToRender) {
          updateNavigation();
          // Use the final bounds from this exact view at the current aspect.
          shellFrame = opening ?? defaultFrame(roomId);
          fitCamera(shellFrame);
          shellCamera = cameraChanges;
          onShell?.();
        }
      }
      await assets;
      if (lighting) await lighting;
      if (disposed || (isCurrent && !isCurrent())) return model.root.userData;
      updateScene();
      // The shell and subsequent camera changes should never pay for a
      // second compilation pass. Prepare once with the final cutaway applied.
      prepareFirstDraw = !displayedState && cached.size > 0;
      readyToRender = true;
      // Respect navigation during loading. An untouched camera still fits the
      // exact retained geometry, which may extend past the measured shell.
      const frame = fitView && defaultFrame(roomId);
      const learn = framing && frame && status().complete;
      const moved = shellCamera !== undefined && cameraChanges !== shellCamera;
      const refit = framing && shellFrame && frame && !opening && !moved &&
        !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches &&
        (Math.abs(frame.radius - shellFrame.radius) > .005 * frame.radius ||
          frame.center.some((x,i)=>Math.abs(x - shellFrame.center[i]) > .005 * frame.radius));
      // The default sphere is independent of user input. Only learn wall
      // visibility after an uninterrupted draw at the default pose.
      if (learn && !opening && (moved || refit)) framing.set(roomId, levelId, camera.aspect, frame);
      const remember = () => {
        if (learn) framing.set(roomId, levelId, camera.aspect, {...frame, fadedWalls:cutaway?.fadedWallIds()});
      };
      if (!frame || moved) render();
      else if (refit) settleFrame(shellFrame, frame, isCurrent, remember);
      else {
        fitCamera(frame);
        remember();
      }
      displayedState = state;
      displayedDesign = modelOptions.design;
      displayedRoom = roomId;
      updateNavigation();
      return model.root.userData;
    },
    fit,
    finishStill() {
      if (!deferDraw) return;
      deferDraw = false;
      draw();
    },
    orbit,
    pan(x, y) {
      if (controls.enabled && controls.enablePan) controls.pan(x, y);
    },
    zoom(factor) {
      if (controls.enabled && controls.enableZoom && Number.isFinite(factor) && factor > 0) controls.dollyIn(1 / factor);
    },
    capture() {
      // The stage preserves its drawing buffer. Read the last displayed pixels,
      // including intervening camera changes, without submitting another frame.
      const output = document.createElement('canvas');
      output.width = 640;
      output.height = 480;
      const ctx = output.getContext('2d'),
        source = renderer.domElement;
      const scale = Math.min(640 / source.width, 480 / source.height);
      ctx.fillStyle = background;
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
      stopSettling();
      canvas.removeEventListener('pointerdown', stopSettling, true);
      canvas.removeEventListener('keydown', orbitOnArrow);
      orbitHint?.remove();
      setReviewReference(null);
      endPick?.();
      observer?.disconnect();
      frames.clear();
      fixtures?.dispose();
      floorPicker?.dispose();
      doors.dispose();
      clearFloors();
      walkView?.dispose();
      animation.cancel();
      navigation?.remove();
      walkKeys?.remove();
      walkLocation?.cancel();
      shareWalk?.remove();
      container.removeAttribute('data-review-walking');
      controls.dispose();
      cutaway?.dispose();
      disposeRetiredMaterials?.();
      restoreMaterials?.()();
      environment.dispose();
      model.dispose();
      loader.dispose();
      renderer.dispose();
      // Browsers cap live WebGL contexts and drop the oldest, which is usually
      // the main view. Release this one now unless its canvas is still on screen.
      if (!canvas.isConnected) renderer.forceContextLoss();
    },
  };
}
