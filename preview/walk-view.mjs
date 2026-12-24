import { MathUtils, Mesh, MeshBasicMaterial, Raycaster, RingGeometry, Vector2 } from 'three';
import { createWalkControls } from './walk-controls.mjs';
import { createFloorPicker, WALK_EYE_HEIGHT } from './walk-floor.mjs';

// Both modes use the perspective camera. Keeping the wider interior lens in zoom
// lets existing review clients reproduce the same pose and field of view.
const INTERIOR_FOV = 68;

export function createWalkView({ canvas, scene, camera, controls, canSteer, canEnter = () => false,
  runAction, onChange, onExit, escapeTarget, isCutAway, invalidate }) {
  const view = canvas.ownerDocument.defaultView;
  const interiorZoom = Math.tan(MathUtils.degToRad(camera.fov / 2)) / Math.tan(MathUtils.degToRad(INTERIOR_FOV / 2));
  const ray = new Raycaster();
  const pointer = new Vector2();
  const marker = new Mesh(new RingGeometry(0.76, 1, 40), new MeshBasicMaterial({ color: 0xf3ede1, depthWrite: false }));
  const outline = new Mesh(new RingGeometry(0.68, 1.08, 40), new MeshBasicMaterial({ color: 0x231f1b, depthWrite: false }));
  marker.name = 'walk-destination';
  marker.visible = false;
  marker.rotation.x = -Math.PI / 2;
  outline.renderOrder = 1;
  marker.renderOrder = 2;
  marker.add(outline);
  scene.add(marker);
  let picker, overview, hoverFrame, lastPointer;
  let labels = [], hiddenLabels;

  function showInterior(inside) {
    if (inside && !hiddenLabels) {
      hiddenLabels = labels.filter(label => label.visible);
      for (const label of hiddenLabels) label.visible = false;
    } else if (!inside && hiddenLabels) {
      for (const label of hiddenLabels) label.visible = true;
      hiddenLabels = undefined;
    }
  }

  function clearMarker() {
    if (hoverFrame !== undefined) view.cancelAnimationFrame(hoverFrame);
    hoverFrame = lastPointer = undefined;
    delete canvas.dataset.walkTarget;
    if (marker.visible) {
      marker.visible = false;
      invalidate();
    }
  }

  function pickDestination(event) {
    const rect = canvas.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width, y = (event.clientY - rect.top) / rect.height;
    if (!rect.width || !rect.height || x < 0 || x > 1 || y < 0 || y > 1) return null;
    pointer.set(2 * x - 1, 1 - 2 * y);
    camera.updateWorldMatrix(true, false);
    ray.setFromCamera(pointer, camera);
    return picker?.pickDestination(ray, { allowSeats: gestures.entered, isCutAway: gestures.entered ? undefined : isCutAway }) ?? null;
  }

  function updateMarker() {
    hoverFrame = undefined;
    const destination = pickDestination(lastPointer);
    if (!destination) return clearMarker();
    const { point } = destination;
    marker.position.copy(point);
    marker.position.y += 0.008;
    // Keep the ring legible in the overview and modest at arm's length.
    const radius = MathUtils.clamp(camera.position.distanceTo(point) * 0.012, 0.12, 0.5);
    marker.scale.setScalar(radius);
    marker.visible = true;
    canvas.dataset.walkTarget = '';
    invalidate();
  }

  function saveOverview() {
    overview ??= { position: camera.position.clone(), target: controls.target.clone(), zoom: camera.zoom };
  }

  const gestures = createWalkControls(canvas, {
    getCamera: () => camera, target: controls.target, pickDestination, canSteer, canEnter, runAction, onExit, escapeTarget,
    onEnter: saveOverview,
    destinationZoom: () => interiorZoom,
    walkPosition: (from, proposed) => picker?.walkPosition(from, proposed),
    prepareWalk: (...args) => picker?.prepareWalk(...args),
    invalidate,
    onChange(fromKeyboard) {
      clearMarker();
      showInterior(true);
      onChange(fromKeyboard);
    },
  });
  function hover(event) {
    if ((!gestures.active && !canEnter()) || gestures.moving || !picker?.hasFloors ||
        !canSteer() || event.buttons || !event.isPrimary || event.pointerType === 'touch') return clearMarker();
    lastPointer = event;
    if (hoverFrame === undefined) hoverFrame = view.requestAnimationFrame(updateMarker);
  }
  const clearsMarker = ['pointerleave', 'pointerdown', 'pointercancel'];
  canvas.addEventListener('pointermove', hover);
  for (const type of clearsMarker) canvas.addEventListener(type, clearMarker);

  function setStage(stage) {
    clearMarker();
    if (stage) {
      saveOverview();
      gestures.start({ entered: stage === 'inside' });
      showInterior(gestures.entered);
    } else {
      gestures.stop();
      showInterior(false);
      if (overview) {
        camera.position.copy(overview.position);
        controls.target.copy(overview.target);
        camera.zoom = overview.zoom;
        camera.updateProjectionMatrix();
        overview = undefined;
        controls.update();
      }
    }
  }

  return {
    enterFromPlan(levelPoint) {
      if (!picker || !canSteer()) return false;
      ray.ray.origin.set(levelPoint[0], levelPoint[1] + 0.03, levelPoint[2]);
      ray.ray.direction.set(0, -1, 0);
      const target = picker.pick(ray);
      if (!target || Math.abs(target.y-levelPoint[1])>0.25) return false;
      saveOverview();
      gestures.start({entered:true});
      camera.position.copy(target);
      camera.position.y += WALK_EYE_HEIGHT;
      controls.target.copy(camera.position);
      controls.target.z -= 1;
      camera.lookAt(controls.target);
      camera.zoom = interiorZoom;
      camera.updateProjectionMatrix();
      showInterior(true);
      onChange();
      return true;
    },
    restorePose({ position, target, zoom }) {
      setStage('inside');
      camera.position.fromArray(position);
      controls.target.fromArray(target);
      camera.lookAt(controls.target);
      camera.zoom = zoom;
      camera.updateProjectionMatrix();
      onChange();
    },
    setModel(model, {preserveWalk=false}={}) {
      if (preserveWalk) { clearMarker();showInterior(false); }
      else setStage(null);
      picker = model ? createFloorPicker(model) : null;
      labels = [];
      model?.traverse(object => { if (object.userData.reviewLabel) labels.push(object); });
      if (preserveWalk) showInterior(gestures.entered);
    },
    step: gestures.step,
    cancelMotion: gestures.cancelMotion,
    get moving() { return gestures.moving; },
    get wallReveal() {
      // The lens follows the same curve as travel, including on a remote viewer.
      // Keep the clicked floor visible until the eye is nearly inside the shell.
      const zoomRange = interiorZoom - overview.zoom;
      if (Math.abs(zoomRange) < 1e-6) return 1;
      return MathUtils.smoothstep((camera.zoom - overview.zoom) / zoomRange, 0.97, 0.999);
    },
    get available() { return Boolean(picker?.hasFloors); },
    get stage() { return gestures.active ? (gestures.entered ? 'inside' : 'choose') : null; },
    clearMarker,
    setStage,
    dispose() {
      setStage(null);
      gestures.dispose();
      canvas.removeEventListener('pointermove', hover);
      for (const type of clearsMarker) canvas.removeEventListener(type, clearMarker);
      marker.removeFromParent();
      for (const mesh of [marker, outline]) { mesh.geometry.dispose(); mesh.material.dispose(); }
    },
  };
}
