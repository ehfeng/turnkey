import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PerspectiveCamera, Vector3 } from 'three';
import { createWalkControls } from '../preview/walk-controls.mjs';

function eventTarget() {
  const handlers = new Map();
  return {
    addEventListener(type, fn) {
      if (!handlers.has(type)) handlers.set(type, new Set());
      handlers.get(type).add(fn);
    },
    removeEventListener(type, fn) { handlers.get(type)?.delete(fn); },
    fire(type, args) { for (const fn of handlers.get(type) ?? []) fn(args); },
  };
}

function fixture({ runAction, reduced = true, destinationZoom, canEnter, prepareWalk, walkPosition = (_from, proposed) => proposed } = {}) {
  const win = eventTarget();
  const doc = Object.assign(eventTarget(), { defaultView: win });
  const captures = new Set();
  const canvas = Object.assign(eventTarget(), {
    ownerDocument: doc, focus() {},
    setPointerCapture: id => captures.add(id), hasPointerCapture: id => captures.has(id),
    releasePointerCapture: id => captures.delete(id),
  });
  const target = new Vector3(), camera = new PerspectiveCamera();
  camera.position.set(0, 5, 10);
  camera.lookAt(target);
  const state = { floor: new Vector3(1, -3, 2), steer: true, now: 100, reduced };
  win.performance = { now: () => state.now };
  const controls = createWalkControls(canvas, { getCamera: () => camera, target,
    canSteer: () => state.steer, canEnter,
    pickDestination: () => state.floor && { point: state.floor, eyeHeight: state.eyeHeight ?? 1.6 },
    walkPosition, prepareWalk,
    onChange() {}, runAction,
    reducedMotion: () => state.reduced, destinationZoom,
    onExit: () => controls.stop(),
  });
  const fire = (name, fields = {}, admit = true) => {
    const event = { target: canvas, pointerId: 1, isPrimary: true, button: 0, isTrusted: true,
      buttons: name === 'pointerup' ? 0 : 1, clientX: 35, clientY: 60, ...fields };
    doc.fire(name, event);
    if (name === 'pointerdown' && admit) canvas.fire(name, event);
  };
  const click = () => { fire('pointerdown'); fire('pointerup'); };
  const drag = (x, y) => {
    fire('pointerdown'); fire('pointermove', { clientX: x, clientY: y }); fire('pointerup', { clientX: x, clientY: y });
  };
  const advance = ms => controls.step(state.now += ms);
  const key = (type, key, fields) => {
    const event = { key, target: canvas, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...fields };
    doc.fire(type, event);
    return event;
  };
  return { camera, canvas, doc, win, target, state, controls, fire, click, drag, captures, advance, key };
}

const closeTo = (a, b) => assert.ok(a.distanceTo(b) < 1e-8, `Expected ${a.toArray()} to be near ${b.toArray()}`);

test('enter at eye height on the selected level and keep gaze when moving to another floor', () => {
  const { camera, controls, state, click, target } = fixture();
  const original = camera.position.clone();
  click();
  closeTo(camera.position, original);
  controls.start();
  click();
  assert.equal(controls.entered, true);
  closeTo(camera.position, new Vector3(1, -1.4, 2));
  const direction = camera.getWorldDirection(new Vector3());
  assert.ok(direction.y > -0.5 && direction.y < 0);
  closeTo(new Vector3(direction.x, 0, direction.z).normalize(), new Vector3(1, 0, -8).normalize());
  state.floor = new Vector3(-1, 3, 3);
  click();
  closeTo(camera.position, new Vector3(-1, 4.6, 3));
  closeTo(camera.getWorldDirection(new Vector3()), direction);
  closeTo(target, camera.position.clone().add(direction));
});

test('panning the panorama turns in place, clamps pitch, and never interprets a returning drag as a tap', () => {
  const { camera, controls, state, click, target, drag, fire } = fixture();
  controls.start();
  drag(12, 50);
  assert.equal(controls.entered, false);
  click();
  const start = camera.position.clone(), before = camera.getWorldDirection(new Vector3());
  state.floor = new Vector3(75, 0, 63);
  drag(70, 2000);
  const after = camera.getWorldDirection(new Vector3());
  assert.ok(after.angleTo(before) > 1);
  assert.ok(after.y < 1 && after.y > 0.98);
  closeTo(target, start.clone().add(after));
  fire('pointerdown'); fire('pointermove', { clientX: 85 }); fire('pointermove'); fire('pointerup');
  closeTo(camera.position, start);
  drag(25, -2000);
  assert.ok(camera.getWorldDirection(new Vector3()).y < -0.98);
});

test('an isolated floor accepts a tap without arming walkthrough and leaves orbit drags alone', () => {
  let isolated = false;
  const { controls, click, drag, camera, state, captures } = fixture({ canEnter: () => isolated });
  const overview = camera.position.clone();
  click();
  assert.equal(controls.active, false);
  isolated = true;
  drag(50, 65);
  closeTo(camera.position, overview);
  assert.equal(controls.active, false);
  assert.equal(captures.size, 0);
  click();
  assert.equal(controls.entered, true);
  closeTo(camera.position, state.floor.clone().add(new Vector3(0, 1.6, 0)));
});

test('touch, cancelled and modified gestures, misses and lost steering', () => {
  const { controls, fire, canvas, win, captures, state } = fixture();
  controls.start();
  const primary = { pointerType: 'touch' };
  function press() { fire('pointerdown', primary); assert.ok(captures.has(1)); }
  function release() { fire('pointerup', primary); assert.ok(!controls.entered); assert.equal(captures.size, 0); }
  press(); fire('pointercancel'); release();
  press(); canvas.fire('lostpointercapture', { pointerId: 1 }); release();
  press(); win.fire('blur', { target: win }); release();
  press(); fire('pointerdown', { ...primary, isPrimary: false, pointerId: 2 }); release();
  fire('pointerdown', { shiftKey: true }); release();
  fire('pointerdown', { button: 2 }); release();
  press(); state.steer = false; release(); state.steer = true;
  const floor = state.floor; state.floor = null;
  press(); release(); state.floor = floor;
  press(); win.fire('blur', { target: canvas }); fire('pointermove', { ...primary, clientX: 37 }); fire('pointerup', primary);
  assert.equal(controls.entered, true);
});

test('only an unclaimed Escape exits a walkthrough', () => {
  const { controls, doc, key, state } = fixture();
  controls.start({ entered: true });
  for (const fields of [{ defaultPrevented: true }, { repeat: true }, { isComposing: true },
    { shiftKey: true }, { target: { closest: () => true } }]) {
    key('keydown', 'Escape', fields);
    assert.ok(controls.active);
  }
  doc.fullscreenElement = {};
  assert.equal(key('keydown', 'Escape').defaultPrevented, undefined);
  doc.fullscreenElement = null;
  state.steer = false;
  assert.equal(key('keydown', 'Escape').defaultPrevented, undefined);
  state.steer = true;
  assert.equal(key('keydown', 'Escape').defaultPrevented, true);
  assert.equal(controls.active, false);
});

test('steering admits look gestures and quick taps, and exiting drops an outstanding destination', () => {
  const pending = [];
  const { controls, fire, camera, key, click } = fixture({ runAction: fn => pending.push(fn) });
  controls.start();
  fire('pointerdown', {}, false); fire('pointerup');
  assert.equal(controls.entered, false);
  pending.shift()();
  assert.equal(controls.entered, true);
  const start = camera.quaternion.clone();
  fire('pointerdown', {}, false); fire('pointermove', { clientX: 65 });
  assert.ok(camera.quaternion.equals(start));
  fire('pointerdown', { clientX: 65, isTrusted: false }); fire('pointermove', { clientX: 85 }); fire('pointerup');
  assert.ok(camera.quaternion.angleTo(start) > 0.05);
  click(); key('keydown', 'Escape');
  assert.equal(controls.active, false);
  controls.start(); pending.shift()();
  assert.equal(controls.entered, false);
  controls.dispose(); click();
  assert.equal(pending.length, 0);
});

test('taking over a shared walk keeps the live camera orientation and skips initial placement', () => {
  const { controls, camera, state, drag, click } = fixture();
  controls.start();
  camera.lookAt(new Vector3(6, 8, 4));
  const orientation = camera.quaternion.clone();
  controls.start({ entered: true });
  assert.equal(controls.entered, true);
  click();
  assert.ok(camera.quaternion.equals(orientation));
  closeTo(camera.position, state.floor.clone().add(new Vector3(0, 1.6, 0)));
  drag(37, 67);
  assert.ok(camera.quaternion.angleTo(orientation) < 0.05);
});

test('the entry glides from the displayed pose, turns and widens its lens over one second', async () => {
  let action;
  const { camera, controls, click, state, advance, target } = fixture({ reduced: false,
    destinationZoom: () => 0.54, runAction: fn => { action = fn(); },
  });
  controls.start();
  const from = camera.position.clone(), orientation = camera.quaternion.clone(), focus = target.clone();
  const to = state.floor.clone().add(new Vector3(0, 1.6, 0));
  click();
  assert.ok(controls.entered && controls.moving);
  closeTo(camera.position, from);
  closeTo(target, focus);
  assert.ok(camera.quaternion.equals(orientation));
  assert.equal(camera.zoom, 1);
  let previous = 0;
  for (const delta of [50, 200, 250, 250, 200, 49]) {
    assert.ok(advance(delta));
    const progress = camera.position.distanceTo(from) / to.distanceTo(from);
    assert.ok(progress > previous && progress < 1, 'motion stays between the start and finish');
    closeTo(camera.position, from.clone().lerp(to, progress));
    assert.ok(Math.abs(camera.zoom - (1 - 0.46 * progress)) < 1e-7);
    if (delta === 50) assert.ok(progress < 0.04, 'ease away from rest');
    if (state.now === 850) assert.ok(progress > 0.75, 'ease into the destination');
    previous = progress;
  }
  assert.equal(advance(1), false);
  await action;
  assert.equal(controls.moving, false);
  closeTo(camera.position, to);
  assert.equal(camera.zoom, 0.54);
  assert.ok(camera.quaternion.angleTo(orientation) > 0.05);
  closeTo(target, to.clone().add(camera.getWorldDirection(new Vector3())));
});

test('a drag takes over entry rotation; retargeting starts at the displayed pose and lens', async () => {
  const actions = [];
  const { camera, controls, click, advance, drag, state } = fixture({ reduced: false,
    runAction: fn => actions.push(fn()), destinationZoom: () => 0.55,
  });
  controls.start(); click(); advance(200);
  drag(90, 70);
  const turned = camera.quaternion.clone();
  advance(200);
  assert.ok(camera.quaternion.equals(turned));
  const from = camera.position.clone(), zoom = camera.zoom;
  state.floor.set(3, 1, -5);
  click(); await actions[0];
  closeTo(camera.position, from);
  assert.equal(camera.zoom, zoom);
  assert.ok(advance(600));
  assert.ok(camera.quaternion.equals(turned));
  assert.ok(camera.zoom < zoom && camera.zoom > 0.55);
  assert.equal(advance(400), false); await actions[1];
  closeTo(camera.position, new Vector3(3, 2.6, -5));
  assert.equal(camera.zoom, 0.55);
});

test('stopping, cancelling, and losing steering release the action and discard later frames', async () => {
  let action;
  const { controls, camera, click, state, advance } = fixture({ reduced: false, runAction: fn => { action = fn(); } });
  for (const reason of ['exit', 'remote', 'steering']) {
    controls.start(); click(); advance(300);
    const from = camera.position.clone();
    if (reason === 'exit') controls.stop();
    if (reason === 'remote') controls.cancelMotion();
    if (reason === 'steering') state.steer = false;
    assert.equal(advance(1000), false);
    await action;
    closeTo(camera.position, from);
    controls.stop(); state.steer = true;
  }
});

test('reduced motion and hiding the page finish exactly at the eye point and settle the lease', async () => {
  let action;
  const { controls, camera, doc, click, state, advance } = fixture({ reduced: true,
    runAction: fn => { action = fn(); }, destinationZoom: () => 0.6,
  });
  controls.start(); click(); await action;
  assert.equal(controls.moving, false);
  assert.equal(camera.zoom, 0.6);
  closeTo(camera.position, new Vector3(1, -1.4, 2));
  state.reduced = false; state.floor.set(8, 3, 5);
  click(); advance(300);
  assert.ok(controls.moving);
  doc.hidden = true; doc.fire('visibilitychange'); await action;
  assert.equal(controls.moving, false);
  closeTo(camera.position, new Vector3(8, 4.6, 5));
});

test('sitting glides to eye height above the cushion and the next floor tap stands up', () => {
  const { camera, controls, state, click, advance } = fixture();
  controls.start();
  click();
  const from = camera.position.clone(), look = camera.quaternion.clone();
  state.reduced = false;
  state.floor.set(3, -2.55, 4);
  state.eyeHeight = .75;
  click();
  assert.ok(advance(500));
  assert.ok(camera.position.y < from.y && camera.position.y > -1.8);
  advance(500);
  closeTo(camera.position, new Vector3(3, -1.8, 4));
  state.floor.set(4, -3, 5);
  state.eyeHeight = 1.6;
  click();
  advance(1000);
  closeTo(camera.position, new Vector3(4, -1.4, 5));
  assert.ok(camera.quaternion.equals(look));
});

test('held arrows use one steering action and stop when focus or steering is lost', async () => {
  const actions = [];
  const { camera, controls, canvas, state, advance, key } = fixture({ runAction: action => {
    const complete = action();
    actions.push(complete);
    return complete;
  } });
  const original = camera.position.clone();
  const look = () => camera.getWorldDirection(new Vector3());
  const initial = look();
  assert.ok(!key('keydown', 'ArrowUp').defaultPrevented);
  controls.start({ entered: true });
  assert.ok(!key('keydown', 'ArrowUp', { target: {} }).defaultPrevented);
  assert.ok(!key('keydown', 'ArrowUp', { ctrlKey: true }).defaultPrevented);
  closeTo(look(), initial);

  assert.ok(key('keydown', 'ArrowUp').defaultPrevented);
  assert.ok(advance(100));
  key('keydown', 'ArrowUp', { repeat: true });
  assert.equal(actions.length, 1);
  const tilted = look();
  assert.ok(tilted.y > initial.y);
  canvas.fire('blur');
  assert.equal(advance(100), false);
  await actions[0];
  closeTo(look(), tilted);

  key('keydown', 'ArrowDown');
  state.steer = false;
  const beforeLoss = look();
  assert.ok(beforeLoss.y < tilted.y);
  assert.equal(advance(100), false);
  await actions[1];
  closeTo(look(), beforeLoss);
  closeTo(camera.position, original);
});

test('vertical arrows tilt in place at 90 degrees per second, cancel each other and stop at ±85 degrees', () => {
  let probes = 0;
  const { camera, controls, target, advance, key } = fixture({
    walkPosition() { probes++; return null; },
  });
  controls.start({ entered: true });
  const start = camera.position.clone();
  const focusDistance = start.distanceTo(target);
  const look = () => camera.getWorldDirection(new Vector3());
  const pitch = () => Math.asin(look().y) * 180 / Math.PI;
  key('keydown', 'ArrowUp');
  const initial = pitch();
  advance(50);
  assert.ok(Math.abs(pitch() - initial - 90 * 0.05) < 1e-8);
  const tilted = look();
  key('keydown', 'ArrowDown');
  advance(50);
  closeTo(look(), tilted);
  key('keyup', 'ArrowDown');
  for (let i = 0; i < 40; i++) advance(50);
  assert.ok(Math.abs(pitch() - 85) < 1e-8);
  key('keyup', 'ArrowUp');
  key('keydown', 'ArrowDown');
  for (let i = 0; i < 40; i++) advance(50);
  assert.ok(Math.abs(pitch() + 85) < 1e-8);
  assert.equal(probes, 0, 'looking around does not probe for a walkable position');
  closeTo(camera.position, start);
  closeTo(target, start.clone().addScaledVector(look(), focusDistance));
  key('keyup', 'ArrowDown');
  assert.equal(advance(50), false);
});

test('a blocked step still lets the user tilt the view', () => {
  const { camera, controls, target, advance, key } = fixture({ walkPosition: () => null });
  controls.start({ entered: true });
  const start = camera.position.clone(), initial = target.clone();
  key('keydown', 'w');
  key('keydown', 'ArrowUp');
  advance(50);
  closeTo(camera.position, start);
  assert.ok(target.y > initial.y);
  closeTo(target, start.clone().addScaledVector(camera.getWorldDirection(new Vector3()), start.distanceTo(initial)));
  key('keyup', 'ArrowUp');
  key('keyup', 'w');
});

test('a tap still steps after the lease arrives, but a queued tap is discarded on exit', async () => {
  let grant, complete;
  const { camera, controls, advance, key } = fixture({
    runAction: action => { complete = new Promise(resolve => { grant = () => resolve(action()); }); return complete; },
  });
  controls.start({ entered: true });
  const original = camera.position.clone();
  key('keydown', 'w');
  key('keyup', 'w');
  closeTo(camera.position, original);
  grant();
  assert.ok(camera.position.z < original.z);
  assert.equal(advance(100), false);
  await complete;

  const moved = camera.position.clone();
  key('keydown', 'w');
  controls.stop();
  grant();
  await complete;
  closeTo(camera.position, moved);
});

test('WASD strafes relative to the view and combines with arrow keys at walking speed', () => {
  const { camera, controls, advance, key } = fixture();
  controls.start({ entered: true });
  camera.lookAt(camera.position.clone().add(new Vector3(1, -1, -1)));
  const initial = camera.getWorldDirection(new Vector3());
  const forward = new Vector3(1, 0, -1).normalize();
  const right = new Vector3(1, 0, 1).normalize();

  key('keydown', 'ArrowUp');
  key('keydown', 'z', { code: 'KeyW' });
  const start = camera.position.clone();
  advance(40);
  const step = camera.position.clone().sub(start);
  closeTo(step, forward.clone().multiplyScalar(2.4 * 0.04));
  assert.ok(camera.getWorldDirection(new Vector3()).y > initial.y);

  key('keyup', 'ArrowUp');
  const orientation = camera.quaternion.clone();
  advance(40);
  closeTo(camera.position, start.clone().addScaledVector(step, 2));

  key('keydown', 'd');
  const beforeDiagonal = camera.position.clone();
  advance(40);
  closeTo(camera.position.clone().sub(beforeDiagonal), forward.clone().add(right).setLength(step.length()));

  key('keyup', 'Z', { code: 'KeyW' });
  const beforeStrafe = camera.position.clone();
  advance(40);
  closeTo(camera.position.clone().sub(beforeStrafe), right.clone().setLength(step.length()));
  assert.ok(camera.quaternion.equals(orientation));

  key('keyup', 'D');
  assert.equal(advance(40), false);
});

test('W and S walk in opposite directions at 2.4 m/s and check for obstacles along each step', () => {
  let obstacleZ = -Infinity;
  const probes = [];
  const { camera, controls, advance, key } = fixture({
    walkPosition(from, proposed) {
      probes.push(from.distanceTo(proposed));
      return proposed.z >= obstacleZ ? proposed : null;
    },
  });
  controls.start({ entered: true });
  const start = camera.position.clone();
  key('keydown', 's');
  key('keyup', 's');
  closeTo(camera.position, start.clone().add(new Vector3(0, 0, 2.4 / 30)));
  key('keydown', 'w');
  closeTo(camera.position, start);
  obstacleZ = start.z - 0.07;
  advance(50);
  closeTo(camera.position, start.clone().add(new Vector3(0, 0, -0.06)));
  assert.equal(probes.length, 6);
  assert.ok(probes.every(distance => distance <= 0.06 + 1e-8));
  key('keyup', 'w');
});

test('each multi-step movement gets a fresh set of probes and stops at the first blocked step', () => {
  const batches = [];
  const { camera, controls, advance, key } = fixture({
    prepareWalk(start, direction, stride, count) {
      const batch = { start:start.clone(), direction:direction.clone(), stride, count, probes:0 };
      batches.push(batch);
      return (_from, proposed) => ++batch.probes === 2 ? null : proposed;
    },
  });
  controls.start({ entered:true });
  key('keydown', 'w');
  advance(50);
  assert.equal(batches.length, 2);
  const first = batches[0], last = batches[1];
  for (const batch of batches) assert.equal(batch.probes, batch.count);
  closeTo(last.start, first.start.addScaledVector(first.direction, first.stride));
  closeTo(camera.position, last.start.addScaledVector(last.direction, last.stride));
  advance(16);
  assert.equal(batches.length, 2, 'a single step needs no index');
  key('keyup', 'w');
});
