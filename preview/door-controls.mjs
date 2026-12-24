import { Raycaster } from 'three';
import { inlineSlidingDoorHit, setInlineSlidingDoorPosition, hingedDoorHit, setHingedDoorPosition, validHingedDoor } from '../lib/doors.mjs';

const TRAVEL_MS = 900;

// A signed position keeps both leaves on a single track. Changing sides always
// seats the moving leaf before the opposite one can come forward.
export function createDoorControls(canvas, { getCamera, enabled, invalidate, isCutAway }) {
  const view = canvas.ownerDocument.defaultView;
  const ray = new Raycaster();
  const moving = new Map();
  let model, doors = [], tap, hoverFrame, hoverEvent;

  function pick(event) {
    const rect = canvas.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width, y = (event.clientY - rect.top) / rect.height;
    if (!rect.width || !rect.height || x < 0 || x > 1 || y < 0 || y > 1) return;
    ray.setFromCamera({ x: 2 * x - 1, y: 1 - 2 * y }, getCamera());
    // Most hover rays miss every panel. Only check the rest of the scene
    // for obstructions when there is a possible hit.
    if (!ray.intersectObjects(doors).length) return;
    for (const { object, face, point } of ray.intersectObject(model)) {
      if (!object.isMesh || isCutAway?.(object, point)) continue;
      const material = Array.isArray(object.material) ? object.material[face.materialIndex] : object.material;
      if (!material?.visible || !material.colorWrite || (material.transparent && material.opacity <= 0.03)) continue;
      let node = object;
      while (node && node.visible) node = node.parent;
      if (!node) return hingedDoorHit(object) ?? inlineSlidingDoorHit(object);
    }
  }

  function clearHover() {
    if (hoverFrame !== undefined) view.cancelAnimationFrame(hoverFrame);
    hoverFrame = hoverEvent = undefined;
    if (canvas.dataset.doorTarget !== undefined) {
      delete canvas.dataset.doorTarget;
      if (canvas.style.cursor === 'pointer') canvas.style.cursor = '';
    }
  }
  function hover() {
    hoverFrame = undefined;
    if (!enabled() || !pick(hoverEvent)) return clearHover();
    canvas.dataset.doorTarget = '';
    canvas.style.cursor = 'pointer';
  }
  const modified = e => e.ctrlKey || e.altKey || e.shiftKey || e.metaKey;
  const dragged = e => Math.hypot(e.clientX - tap.x, e.clientY - tap.y) > 5;
  function down(event) {
    clearHover();
    tap = doors.length && event.isPrimary && event.button === 0 && !modified(event) && enabled()
      ? { id: event.pointerId, x: event.clientX, y: event.clientY } : null;
  }
  function move(event) {
    if (tap && (tap.id !== event.pointerId || dragged(event) || modified(event))) tap = null;
    if (!doors.length || event.buttons || event.pointerType === 'touch' || !enabled()) return clearHover();
    hoverEvent = event;
    hoverFrame ??= view.requestAnimationFrame(hover);
  }
  function up(event) {
    const click = tap && tap.id === event.pointerId && !dragged(event) && !modified(event) && event.button === 0;
    tap = null;
    if (!click || !enabled()) return;
    const hit = pick(event);
    if (!hit) return;
    event.preventDefault(); // Don't mark a fixture point on the wall behind this panel.
    const { group, side, hinged } = hit;
    const current = hinged ? group.userData.hingedDoor.position : group.userData.inlineSlidingDoor.position;
    const target = hinged ? ((moving.get(group)?.target ?? (current >= .5 ? 1 : 0)) === 1 ? 0 : 1)
      : (moving.get(group)?.target ?? Math.sign(current)) === side ? 0 : side;
    const setPosition = hinged ? setHingedDoorPosition : setInlineSlidingDoorPosition;
    if (view.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      moving.delete(group);
      setPosition(group, target);
    } else moving.set(group, { target, hinged });
    invalidate();
  }
  function cancel() { tap = null; clearHover(); }
  const listeners = { pointerdown: down, pointermove: move, pointerup: up, pointercancel: cancel, pointerleave: cancel };
  for (const [type, listener] of Object.entries(listeners)) canvas.addEventListener(type, listener);

  function setModel(root) {
    cancel();
    model = root;
    doors = [];
    root?.traverse(node => { if (node.userData.inlineSlidingDoor || validHingedDoor(node.userData.hingedDoor)) doors.push(node); });
    for (const group of moving.keys()) if (!doors.includes(group)) moving.delete(group);
  }
  return {
    setModel,
    get available() { return doors.length > 0; },
    step(time) {
      for (const [group, motion] of moving) {
        const current = motion.hinged ? group.userData.hingedDoor.position : group.userData.inlineSlidingDoor.position;
        const setPosition = motion.hinged ? setHingedDoorPosition : setInlineSlidingDoorPosition;
        const remaining = motion.target - current;
        const distance = Math.min(time - (motion.last ?? time), 80) / TRAVEL_MS;
        motion.last = time;
        if (Math.abs(remaining) <= distance) {
          setPosition(group, motion.target);
          moving.delete(group);
        } else setPosition(group, current + Math.sign(remaining) * distance);
      }
      return moving.size > 0;
    },
    dispose() {
      setModel(null);
      for (const [type, listener] of Object.entries(listeners)) canvas.removeEventListener(type, listener);
    },
  };
}
