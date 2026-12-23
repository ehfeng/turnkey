import { Euler, MathUtils, Quaternion, Vector3 } from 'three';
import { learnShortcut, matchesPlainKey, shortcutKeys } from './keyboard-hints.mjs';

const ENTRY_PITCH = MathUtils.degToRad(-15);
const PITCH_LIMIT = MathUtils.degToRad(85);
const DRAG_THRESHOLD = 6; // CSS pixels
const LOOK_SPEED = 0.005; // radians per CSS pixel
const TRAVEL_MS = 1000;
const WALK_SPEED = 2.4; // metres per second
const MAX_WALK_STEP = 0.06; // metres between collision checks
const MAX_KEY_FRAME_SECONDS = 0.05;
const TURN_SPEED = Math.PI / 2; // radians per second
const EXIT_KEY = shortcutKeys('walk.exit');
export const walkShortcuts = ['walk.move', 'walk.strafe', 'walk.turn', 'walk.tilt'];
export const walkLabel = 'Walkthrough. Use W and S to walk, A and D to strafe, Left and Right to turn, and Up and Down to tilt the view. Click the floor to move or a bed or couch to sit. Drag to look around. Press Escape to exit.';
const WALK_KEYS = new Set(walkShortcuts
  .flatMap(id => shortcutKeys(id).split(' '))
  .map(key => key.length === 1 ? 'Key'+key : key));

function walkKey({ key, code }) {
  if (key.startsWith('Arrow')) return key;
  // Use the conventional key positions across keyboard layouts.
  if (code && code !== 'Unidentified') return code;
  return key.length === 1 ? 'Key' + key.toUpperCase() : key;
}

// A critically damped spring accelerates from rest and settles without overshoot.
// Taper its clock at the end so velocity reaches zero at the exact arrival time.
function travelProgress(t) {
  const phase = 4 * (t + t * t * (1 - t));
  return (1 - (1 + phase) * Math.exp(-phase)) / (1 - 5 * Math.exp(-4));
}

/** The viewer owns the orbit pose and restores it on exit. Both controllers share the focus target. */
export function createWalkControls(canvas, {
  getCamera, target, pickDestination, canSteer, onChange, onExit, runAction = action => action(),
  canEnter = () => false, onEnter, reducedMotion, destinationZoom = camera => camera.zoom,
  walkPosition, prepareWalk, invalidate = () => {}, escapeTarget = canvas.ownerDocument,
}) {
  const doc = canvas.ownerDocument;
  const win = doc.defaultView;
  const motionPreference = win.matchMedia?.('(prefers-reduced-motion: reduce)');
  const prefersReducedMotion = reducedMotion ?? (() => motionPreference?.matches);
  const rotation = new Euler(0, 0, 0, 'YXZ');
  const direction = new Vector3();
  const proposed = new Vector3();
  let active = false, entered = false, generation = 0;
  let gesture, motion, keyboard;

  function updatePose(camera, focusDistance, fromKeyboard = false) {
    camera.getWorldDirection(direction);
    target.copy(camera.position).addScaledVector(direction, focusDistance);
    onChange(fromKeyboard);
  }

  function stopKeyboard() {
    keyboard?.resolve?.();
    keyboard = undefined;
  }

  function cancelMotion() {
    motion?.resolve();
    motion = undefined;
    stopKeyboard();
  }

  function step(time) {
    if (!motion && !keyboard?.resolve) return false;
    if (!canSteer()) { cancelMotion(); return false; }
    if (keyboard?.resolve) {
      const seconds = MathUtils.clamp((time - keyboard.time) / 1000, 0, MAX_KEY_FRAME_SECONDS);
      keyboard.time = time;
      moveWithKeys(keyboard.keys, seconds);
      return Boolean(keyboard);
    }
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

  function moveTo(point, eyeHeight) {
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
    point.y += eyeHeight;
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

  function rotate(camera, yaw, pitch = 0) {
    rotation.setFromQuaternion(camera.quaternion, 'YXZ');
    const nextPitch = MathUtils.clamp(rotation.x + pitch, -PITCH_LIMIT, PITCH_LIMIT);
    const tilted = Math.abs(nextPitch - rotation.x) > 1e-10;
    if (yaw || tilted) {
      rotation.y += yaw;
      rotation.x = nextPitch;
      camera.quaternion.setFromEuler(rotation);
    }
    return tilted;
  }

  function turn(dx, dy) {
    const camera = getCamera();
    // A look gesture takes over the entry rotation. Travel can finish under the new heading.
    if (motion) motion.endLook = undefined;
    rotate(camera, dx * LOOK_SPEED, dy * LOOK_SPEED);
    updatePose(camera, camera.position.distanceTo(target));
  }

  function moveWithKeys(keys, seconds) {
    const yaw = Number(keys.has('ArrowLeft')) - Number(keys.has('ArrowRight'));
    const pitch = Number(keys.has('ArrowUp')) - Number(keys.has('ArrowDown'));
    const forward = Number(keys.has('KeyW')) - Number(keys.has('KeyS'));
    const strafe = Number(keys.has('KeyD')) - Number(keys.has('KeyA'));
    if (!seconds || (!yaw && !pitch && !forward && !strafe)) return;
    const camera = getCamera();
    const focusDistance = camera.position.distanceTo(target);
    const angle = TURN_SPEED * seconds;
    const tilted = (yaw || pitch) && rotate(camera, yaw * angle, pitch * angle);
    if (yaw) learnShortcut('walk.turn');
    if (pitch && tilted) learnShortcut('walk.tilt');
    let moved = false;
    if (forward || strafe) {
      const { x, z } = camera.getWorldDirection(direction);
      direction.set(x * forward - z * strafe, 0, z * forward + x * strafe).normalize();
      const distance = WALK_SPEED * seconds;
      const steps = Math.ceil(distance / MAX_WALK_STEP);
      const stride = distance / steps;
      const advance = steps > 1 && prepareWalk ? prepareWalk(camera.position, direction, stride, steps) : walkPosition;
      for (let i = 0; i < steps; i++) {
        proposed.copy(camera.position).addScaledVector(direction, stride);
        const position = advance?.(camera.position, proposed);
        if (!position || camera.position.equals(position)) break;
        camera.position.copy(position);
        moved = true;
      }
      if (moved && forward) learnShortcut('walk.move');
      if (moved && strafe) learnShortcut('walk.strafe');
    }
    if (yaw || tilted || moved) updatePose(camera, focusDistance, true);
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
    const pick = pickDestination(event);
    if (!pick) return;
    // A view change can invalidate a queued pick while the steering lease is pending.
    const selection = generation;
    const destination = pick.point.clone();
    runAction(() => {
      if (selection !== generation || !canSteer()) return;
      if (!active) {
        if (!canEnter()) return;
        onEnter?.();
        active = true;
        canvas.focus({ preventScroll: true });
      }
      return moveTo(destination, pick.eyeHeight);
    });
  }

  function cancel(event) {
    if (gesture?.id === event.pointerId) clearGesture();
  }
  function keydown(event) {
    if (!active || doc.fullscreenElement || !matchesPlainKey(event, EXIT_KEY) ||
        event.target?.closest?.('dialog[open], details[open], input, textarea, select, [contenteditable]') || !canSteer()) return;
    event.preventDefault();
    onExit();
  }
  async function onWalkKeyDown(event) {
    if (!entered || event.target !== canvas || event.defaultPrevented || event.isComposing) return;
    const key = walkKey(event);
    if (!WALK_KEYS.has(key)) return;
    // Bypass orbit and its per-key collaboration handler while in the walkthrough.
    event.stopPropagation();
    if (modified(event)) return;
    event.preventDefault();
    if (!canSteer() || motion || event.repeat) return;
    if (keyboard) { keyboard.keys.add(key); return; }
    const press = keyboard = { keys: new Set([key]) };
    try {
      await runAction(() => {
        if (keyboard !== press || !canSteer()) return;
        // A quick tap still takes a step if its keyup arrived before the lease.
        if (!press.keys.size) return moveWithKeys(new Set([key]), 1 / 30);
        press.time = win.performance.now();
        const complete = new Promise(resolve => { press.resolve = resolve; });
        moveWithKeys(press.keys, 1 / 30);
        invalidate();
        return complete;
      });
    } finally {
      if (keyboard === press) stopKeyboard();
    }
  }
  function onWalkKeyUp(event) {
    if (keyboard?.keys.delete(walkKey(event)) && !keyboard.keys.size && keyboard.resolve) stopKeyboard();
  }
  function visibilityChanged() {
    if (doc.hidden) {
      stopKeyboard();
      step(Infinity);
    }
  }
  function blur(event) {
    if (event.target === win) {
      clearGesture();
      stopKeyboard();
    }
  }

  const listeners = [
    [doc, 'pointerdown', down, true], [canvas, 'pointerdown', capture],
    [doc, 'pointermove', move, true], [doc, 'pointerup', up, true], [doc, 'pointercancel', cancel, true],
    [canvas, 'lostpointercapture', cancel], [win, 'blur', blur], [escapeTarget, 'keydown', keydown],
    [doc, 'keydown', onWalkKeyDown, true], [doc, 'keyup', onWalkKeyUp, true], [canvas, 'blur', stopKeyboard],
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
