import { Euler, MathUtils, Quaternion, Vector3 } from 'three';
import { WALK_EYE_HEIGHT } from './walk-floor.mjs';

const ENTRY_PITCH = MathUtils.degToRad(-15);
const PITCH_LIMIT = MathUtils.degToRad(85);
const DRAG_THRESHOLD = 6; // CSS pixels
const LOOK_SPEED = 0.005; // radians per CSS pixel
const TRAVEL_MS = 1000;

// A critically damped spring accelerates from rest and settles without overshoot.
// Taper its clock at the end so velocity reaches zero at the exact arrival time.
function travelProgress(t) {
  const phase = 4 * (t + t * t * (1 - t));
  return (1 - (1 + phase) * Math.exp(-phase)) / (1 - 5 * Math.exp(-4));
}

/** The viewer owns the orbit pose and restores it on exit. Both controllers share the focus target. */
export function createWalkControls(canvas, {
  getCamera, target, pickFloor, canSteer, onChange, onExit, runAction = action => action(),
  canEnter = () => false, onEnter, reducedMotion, destinationZoom = camera => camera.zoom,
}) {
  const doc = canvas.ownerDocument;
  const win = doc.defaultView;
  const motionPreference = win.matchMedia?.('(prefers-reduced-motion: reduce)');
  const prefersReducedMotion = reducedMotion ?? (() => motionPreference?.matches);
  const rotation = new Euler(0, 0, 0, 'YXZ');
  const direction = new Vector3();
  let active = false, entered = false, generation = 0;
  let gesture, motion;

  function updatePose(camera, focusDistance) {
    camera.getWorldDirection(direction);
    target.copy(camera.position).addScaledVector(direction, focusDistance);
    onChange();
  }

  function cancelMotion() {
    motion?.resolve();
    motion = undefined;
  }

  function step(time) {
    if (!motion) return false;
    if (!canSteer()) { cancelMotion(); return false; }
    const { camera, from, to, startLook, endLook, fromZoom, toZoom, focusDistance, started } = motion;
    const t = MathUtils.clamp((time - started) / TRAVEL_MS, 0, 1);
    const arrived = t === 1 || doc.hidden || prefersReducedMotion();
    const mix = arrived ? 1 : travelProgress(t);
    if (arrived) camera.position.copy(to);
    else camera.position.lerpVectors(from, to, mix);
    if (endLook) camera.quaternion.slerpQuaternions(startLook, endLook, mix);
    const zoom = arrived ? toZoom : MathUtils.lerp(fromZoom, toZoom, mix);
    if (camera.zoom !== zoom) { camera.zoom = zoom; camera.updateProjectionMatrix(); }
    if (arrived) cancelMotion();
    updatePose(camera, MathUtils.lerp(focusDistance, 1, mix));
    return Boolean(motion);
  }

  function moveTo(point) {
    const camera = getCamera();
    cancelMotion();
    let endLook;
    if (!entered) {
      // Keep the bearing from which the spot was approached in the overview.
      direction.subVectors(point, camera.position);
      if (Math.hypot(direction.x, direction.z) < 1e-6) camera.getWorldDirection(direction);
      rotation.set(ENTRY_PITCH, Math.atan2(-direction.x, -direction.z), 0);
      endLook = new Quaternion().setFromEuler(rotation);
    }
    point.y += WALK_EYE_HEIGHT;
    entered = true;
    const started = win.performance.now();
    // The shared steering action holds its lease through arrival or cancellation.
    const complete = new Promise(resolve => {
      motion = { camera, started, from: camera.position.clone(), to: point, startLook: camera.quaternion.clone(), endLook,
        fromZoom: camera.zoom, toZoom: destinationZoom(camera), focusDistance: camera.position.distanceTo(target), resolve };
    });
    step(started);
    return complete;
  }

  function turn(dx, dy) {
    const camera = getCamera();
    // A look gesture takes over the entry rotation. Travel can finish under the new heading.
    if (motion) motion.endLook = undefined;
    rotation.setFromQuaternion(camera.quaternion, 'YXZ');
    rotation.y += dx * LOOK_SPEED;
    rotation.x = MathUtils.clamp(rotation.x + dy * LOOK_SPEED, -PITCH_LIMIT, PITCH_LIMIT);
    camera.quaternion.setFromEuler(rotation);
    updatePose(camera, camera.position.distanceTo(target));
  }

  function clearGesture() {
    if (!gesture) return;
    const { id, captured } = gesture;
    gesture = undefined;
    if (captured && canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
  }

  function stop() {
    generation++;
    active = entered = false;
    cancelMotion();
    clearGesture();
  }

  const modified = event => event.ctrlKey || event.altKey || event.metaKey || event.shiftKey;
  const dragged = event => Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY) > DRAG_THRESHOLD;

  // Observe the physical tap before collaboration holds pointerdown for a lease.
  // A quick release can then queue the move even if the grant is still in flight.
  function down(event) {
    if (!event.isTrusted) return;
    clearGesture();
    if ((!active && !canEnter()) || !canSteer() || event.target !== canvas ||
        !event.isPrimary || event.button !== 0 || modified(event)) return;
    gesture = { id: event.pointerId, startX: event.clientX, startY: event.clientY,
      x: event.clientX, y: event.clientY, dragging: false, captured: false };
  }

  // Only an admitted pointerdown (including a replay) reaches the canvas.
  function capture(event) {
    if (!active || !gesture || event.pointerId !== gesture.id || !canSteer()) return;
    canvas.setPointerCapture(event.pointerId);
    gesture.x = event.clientX;
    gesture.y = event.clientY;
    gesture.captured = true;
    canvas.focus({ preventScroll: true });
  }

  function move(event) {
    if (!gesture || event.pointerId !== gesture.id) return;
    if (!canSteer() || modified(event) || event.buttons !== 1) return clearGesture();
    if (!gesture.dragging && !dragged(event)) return;
    gesture.dragging = true;
    if (entered && gesture.captured) turn(event.clientX - gesture.x, event.clientY - gesture.y);
    gesture.x = event.clientX;
    gesture.y = event.clientY;
  }

  function up(event) {
    if (!gesture || event.pointerId !== gesture.id) return;
    const tap = (active || canEnter()) && event.target === canvas && canSteer() &&
      !gesture.dragging && !dragged(event) && event.button === 0 && !modified(event);
    clearGesture();
    if (!tap) return;
    const point = pickFloor(event);
    if (!point) return;
    // A view change can invalidate a queued pick while the steering lease is pending.
    const selection = generation;
    const destination = point.clone();
    runAction(() => {
      if (selection !== generation || !canSteer()) return;
      if (!active) {
        if (!canEnter()) return;
        onEnter?.();
        active = true;
      }
      return moveTo(destination);
    });
  }

  function cancel(event) {
    if (gesture?.id === event.pointerId) clearGesture();
  }
  function keydown(event) {
    if (active && event.key === 'Escape' && canSteer() && !event.defaultPrevented) onExit();
  }
  function visibilityChanged() {
    if (doc.hidden) step(Infinity);
  }
  function blur(event) {
    if (event.target === win) clearGesture();
  }

  const listeners = [
    [doc, 'pointerdown', down, true], [canvas, 'pointerdown', capture],
    [doc, 'pointermove', move, true], [doc, 'pointerup', up, true], [doc, 'pointercancel', cancel, true],
    [canvas, 'lostpointercapture', cancel], [win, 'blur', blur], [doc, 'keydown', keydown],
    [doc, 'visibilitychange', visibilityChanged],
  ];
  for (const [node, name, handler, capture] of listeners) node.addEventListener(name, handler, capture);
  return {
    get active() { return active; },
    get entered() { return entered; },
    get moving() { return Boolean(motion); },
    step, cancelMotion,
    start({ entered: atEyeHeight = false } = {}) {
      if (active && entered === atEyeHeight) return;
      generation++;
      cancelMotion();
      clearGesture();
      active = true;
      entered = atEyeHeight;
      canvas.focus({ preventScroll: true });
    },
    stop,
    dispose() {
      stop();
      for (const [node, name, handler, capture] of listeners) node.removeEventListener(name, handler, capture);
    },
  };
}
