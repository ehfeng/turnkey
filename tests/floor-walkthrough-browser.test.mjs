import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BoxGeometry, Group, Mesh, MeshBasicMaterial, PerspectiveCamera, Vector3 } from 'three';
import { build } from 'vite';
import { publicGeometry, publicProjection } from '../hosted/worker-projection.mjs';
import { sourcePreviewOutput } from '../server/authoring-output.mjs';
import { readWalkthroughPose } from '../preview/walkthrough-link.mjs';

async function openPreview(t, files) {
  const types = { 'index.html': 'text/html', 'viewer.css': 'text/css', 'viewer.js': 'text/javascript', 'scene.json': 'application/json' };
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const file = url.pathname.slice(1);
    if (!file) {
      const preview = new URL(url.searchParams.get('preview') ?? '/index.html', url);
      preview.searchParams.set('compareCamera', '1');
      const source = (preview.pathname + preview.search + preview.hash).replaceAll('&', '&amp;');
      response.setHeader('Content-Type', 'text/html');
      response.end(`<script>addEventListener('message', ({data}) => {
        if (data.type === 'turnkey.compare.camera') window.pose = data.pose;
        if (data.type === 'turnkey.preview.point') window.hit = data.hit;
      });</script><iframe src="${source}" style="width:1000px;height:720px;border:0"></iframe>`);
      return;
    }
    if (!files.has(file)) { response.writeHead(404).end(); return; }
    response.setHeader('Content-Type', types[file] ?? 'application/json');
    response.end(files.get(file));
  });
  t.after(() => server.close());
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));

  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_EXECUTABLE,
    args: ['--enable-unsafe-swiftshader', '--use-gl=angle', '--use-angle=swiftshader'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1200, height: 850 }, reducedMotion: 'reduce' });
  await page.goto('http://127.0.0.1:' + server.address().port);
  const frame = page.frameLocator('iframe');
  const canvas = frame.locator('canvas');
  await page.waitForFunction(() => window.pose?.position);
  const rect = await canvas.boundingBox();
  const camera = new PerspectiveCamera(40, rect.width / rect.height);
  function project(pose, world) {
    camera.position.fromArray(pose.position);
    camera.zoom = pose.zoom;
    camera.lookAt(new Vector3(...pose.target));
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    const point = new Vector3(...world).project(camera);
    return [rect.x + (point.x + 1) * rect.width / 2, rect.y + (1 - point.y) * rect.height / 2];
  }
  return { browser, page, frame, canvas, project };
}

test('the source preview supports keyboard navigation and shares the current seated view in its URL', {
  skip: !process.env.PLAYWRIGHT_MODULE,
}, async t => {
  const levels = [
    { id: 'orchard', name: 'Orchard', elevationMm: 0 },
    { id: 'lookout', name: 'Lookout', elevationMm: 3400 },
  ];
  const rooms = [
    { id: 'west-studio', name: 'West Studio', levelId: 'orchard', polygonMm: [[0, 0], [5000, 0], [5000, 5000], [0, 5000]] },
    { id: 'east-loft', name: 'East Loft', levelId: 'lookout', polygonMm: [[6000, 0], [10500, 0], [10500, 5000], [6000, 5000]] },
  ];
  const tread = new Mesh(new BoxGeometry(.8, .22, .5), new MeshBasicMaterial());
  tread.position.y = .11;
  tread.userData.walkable = true;
  tread.updateMatrix();
  const furniture = new Group();
  const seats = [
    { id: 'loft-sofa', x: 9.3, z: -1.6, height: .45 },
    { id: 'guest-bed', x: 8.35, z: -3.1, height: .55 },
  ];
  for (const { id, x, z, height } of seats) {
    const group = new Group();
    group.userData.turnkeyPlacement = { id, support: 'floor' };
    const seat = new Mesh(new BoxGeometry(1, height, .9), new MeshBasicMaterial());
    seat.position.y = height / 2;
    group.position.set(x, 0, z);
    furniture.add(group.add(seat));
  }
  furniture.updateMatrixWorld();
  const blobs = new Map();
  function mesh(id, levelId, object, positionMm) {
    const bytes = Buffer.from(JSON.stringify(object.toJSON()));
    const assetRevision = createHash('sha256').update(bytes).digest('hex');
    blobs.set(assetRevision, bytes);
    return { id, levelId, assetRevision, editableParameters: [], positionMm };
  }
  const meshes = [
    mesh('landing-tread', 'orchard', tread, [1000, 4700, 0]),
    mesh('loft-furniture', 'lookout', furniture, [0, 0, 0]),
  ];
  const { files } = await sourcePreviewOutput({ state: {
    model: { schemaVersion: 1, levels, rooms, walls: [], openings: [], meshes },
    design: { schemaVersion: 1, geometryRevision: 'fixture', instances: [] },
  }, blobs });
  const { browser, page, frame, canvas, project } = await openPreview(t, files);
  const wholeHouse = frame.getByRole('button', { name: 'Whole house' });
  const exit = frame.getByRole('button', { name: 'Exit walkthrough' });
  const readPose = () => page.evaluate(() => window.pose);
  const initial = await readPose();
  const orbitHint = frame.locator('[data-tk-shortcut="dollhouse.orbit"]');
  await canvas.focus();
  assert.equal(await canvas.getAttribute('aria-keyshortcuts'), 'ArrowLeft ArrowRight ArrowUp ArrowDown');
  assert.ok(await orbitHint.isVisible());
  await page.keyboard.press('Shift+ArrowUp');
  await page.keyboard.press('w');
  await page.keyboard.press('a');
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.deepEqual(await readPose(), initial);
  assert.ok(await orbitHint.isVisible());

  const offset = pose => new Vector3(...pose.position).sub(new Vector3(...pose.target));
  async function turn(key, check) {
    const before = await readPose();
    await canvas.press(key);
    await page.waitForFunction(position => window.pose.position.some((value, i) => Math.abs(value - position[i]) > 1e-6), before.position);
    const after = await readPose();
    assert.deepEqual(after.target, before.target);
    assert.ok(Math.abs(offset(after).length() - offset(before).length()) < 1e-8);
    check(before, after);
    return after;
  }
  await turn('ArrowLeft', (before, after) => {
    assert.ok(Math.abs(after.position[1] - before.position[1]) < 1e-8);
  });
  await turn('ArrowRight', (_, after) => {
    assert.ok(offset(after).distanceTo(offset(initial)) < 1e-8);
  });
  await turn('ArrowUp', (before, after) => assert.ok(after.position[1] > before.position[1]));
  const overview = await turn('ArrowDown', (_, after) => {
    assert.ok(offset(after).distanceTo(offset(initial)) < 1e-8);
  });
  assert.ok(await orbitHint.isHidden());
  const loft = project(overview, [7.1, 3.4, -2.5]);

  await page.mouse.click(...loft);
  await wholeHouse.waitFor();
  assert.deepEqual((await page.evaluate(() => window.pose)).position, overview.position);

  await page.evaluate(() => document.querySelector('iframe').contentWindow.postMessage({ type: 'turnkey.preview.pick', id: 'placement' }, '*'));
  await frame.locator('canvas[style*="crosshair"]').waitFor();
  await canvas.press('ArrowLeft');
  assert.deepEqual(await readPose(), overview, 'arrows leave an active placement pick alone');
  await page.mouse.click(...loft);
  await page.waitForFunction(() => window.hit?.id === 'east-loft');
  assert.equal(await exit.isVisible(), false);

  await page.mouse.click(...loft);
  await exit.waitFor();
  await page.waitForFunction(() => Math.abs(window.pose.position[1] - 5) < 0.001);
  const arrival = await page.evaluate(() => window.pose);
  await page.mouse.click(...project(arrival, [1, .22, -4.7]));
  await page.waitForFunction(() => Math.abs(window.pose.position[1] - 1.82) < 0.001);
  await exit.click();
  await wholeHouse.waitFor();
  const waitForOverview = () => page.waitForFunction(position =>
    window.pose.position.every((value, i) => Math.abs(value - position[i]) < 1e-8), overview.position);
  await waitForOverview();

  // Re-enter facing both seats, then walk to the open floor beyond the bed.
  await page.mouse.click(...project(overview, [10.2, 3.4, -.4]));
  await exit.waitFor();
  assert.ok(await exit.locator('kbd').isVisible(), 'clicking Exit does not teach Escape');
  const hints = frame.locator('.tk-walk-keys');
  assert.deepEqual(await hints.locator('kbd').allTextContents(), ['W','S','A','D','←','→','↑','↓']);
  await page.waitForFunction(() => Math.abs(window.pose.position[1] - 5) < 0.001);
  let pose = await page.evaluate(() => window.pose);
  const heading = ({ target, position }) => new Vector3(...target).sub(new Vector3(...position)).normalize();
  const initialHeading = heading(pose);
  async function moveTo({ x, z, height }, eyeHeight) {
    const surface = 3.4 + height;
    const pixel = project(pose, [x, surface, z]);
    await page.mouse.move(...pixel);
    await frame.locator('canvas[data-walk-target]').waitFor();
    await page.mouse.click(...pixel);
    await page.waitForFunction(y => Math.abs(window.pose.position[1] - y) < .001, surface + eyeHeight);
    pose = await page.evaluate(() => window.pose);
    assert.ok(Math.hypot(pose.position[0] - x, pose.position[2] - z) < .05);
    assert.ok(heading(pose).distanceTo(initialHeading) < 1e-6);
  }
  for (const seat of seats) await moveTo(seat, .75);
  await canvas.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: {
    writeText: async text => { window.copied = text; },
  } }));
  await frame.getByRole('button', { name: 'Copy walkthrough link' }).click();
  const seed = new URL(await canvas.evaluate(() => window.copied));
  assert.equal(seed.origin, new URL(page.url()).origin);
  assert.equal(seed.pathname, '/index.html');
  assert.equal(seed.searchParams.has('compareCamera'), false);
  assert.equal(await canvas.evaluate(() => location.hash), '', 'embedded previews leave their URL alone');

  const direct = await browser.newPage({ viewport: { width: 1200, height: 850 }, reducedMotion: 'reduce' });
  let link;
  try {
    await direct.goto(seed.href);
    await direct.getByRole('button', { name: 'Exit walkthrough' }).waitFor();
    assert.equal(await direct.getByRole('button', { name: 'Copy walkthrough link' }).count(), 0);
    const entries = await direct.evaluate(() => history.length);
    await direct.locator('canvas').press('ArrowRight');
    await direct.waitForURL(url => url.hash !== seed.hash && readWalkthroughPose(url.hash) !== null);
    link = new URL(direct.url());
    assert.equal(link.origin, seed.origin);
    assert.equal(link.pathname, seed.pathname);
    assert.equal(link.searchParams.get('scope'), 'level/lookout');
    assert.equal(await direct.evaluate(() => history.length), entries, 'turning replaces the URL in place');
    const current = readWalkthroughPose(link.hash);
    assert.ok(new Vector3(...current.position).distanceTo(new Vector3(...pose.position)) < .001);
    assert.ok(heading(current).distanceTo(heading(pose)) > .001);
    assert.ok(Math.abs(current.zoom - pose.zoom) < .001);
  } finally {
    await direct.close();
  }

  const saved = readWalkthroughPose(link.hash);
  const recipient = await browser.newPage({ viewport: { width: 1200, height: 850 }, reducedMotion: 'reduce' });
  try {
    await recipient.goto(link.href);
    const recipientExit = recipient.getByRole('button', { name: 'Exit walkthrough' });
    await recipientExit.waitFor();
    await recipientExit.click();
    await recipientExit.waitFor({ state: 'hidden' });
    assert.equal(new URL(recipient.url()).hash, '');

    // Instrument the retained viewer with its comparison protocol to read the camera.
    const wrapper = new URL(page.url());
    wrapper.searchParams.set('preview', link.pathname + link.search + link.hash);
    await recipient.goto(wrapper.href);
    await recipient.frameLocator('iframe').getByRole('button', { name: 'Exit walkthrough' }).waitFor();
    await recipient.waitForFunction(() => window.pose?.position);
    const restored = await recipient.evaluate(() => window.pose);
    assert.ok(new Vector3(...restored.position).distanceTo(new Vector3(...saved.position)) < .001);
    assert.ok(heading(restored).distanceTo(heading(saved)) < .001);
    assert.ok(Math.abs(restored.zoom - saved.zoom) < .001);
  } finally {
    await recipient.close();
  }
  await moveTo({ x: 7, z: -4.8, height: 0 }, 1.6);

  async function tapDistance(key, code) {
    const start = pose.position;
    // Dispatch both events in one task so each tap contributes only its initial step.
    await canvas.evaluate((element, { key, code }) => {
      const options = { key, code, bubbles: true, cancelable: true };
      element.dispatchEvent(new KeyboardEvent('keydown', options));
      element.dispatchEvent(new KeyboardEvent('keyup', options));
    }, { key, code });
    await page.waitForFunction(start => window.pose.position.some(
      (coordinate, i) => Math.abs(coordinate - start[i]) > 1e-6,
    ), start, { timeout: 5000 });
    pose = await page.evaluate(() => window.pose);
    return new Vector3(...pose.position).distanceTo(new Vector3(...start));
  }
  for (const [key, code] of [['s', 'KeyS'], ['w', 'KeyW']]) {
    const step = await tapDistance(key, code);
    assert.ok(Math.abs(step - .08) < 1e-6, `Expected an 8 cm ${key} step, measured ${step} m`);
  }
  assert.ok(await hints.locator('[data-tk-shortcut="walk.move"]').isHidden());
  assert.ok(await hints.locator('[data-tk-shortcut="walk.tilt"]').isVisible());
  assert.equal(await frame.locator('.tk-key-ghost').count(), 0, 'reduced motion skips the animation');

  const up = new Vector3(0, 1, 0);
  const forward = heading(pose).setY(0).normalize();
  const backward = forward.clone().negate();
  const right = forward.clone().cross(up);
  const left = right.clone().negate();
  for (const [key, direction] of [
    ['s', backward], ['w', forward], ['a', left], ['d', right],
  ]) {
    const position = pose.position;
    await page.keyboard.down(key);
    try {
      await page.waitForFunction(({ position, direction }) => window.pose.position.reduce(
        (distance, coordinate, i) => distance + (coordinate - position[i]) * direction[i], 0,
      ) > .12, { position, direction: direction.toArray() }, { timeout: 5000 });
    } finally {
      await page.keyboard.up(key);
    }
    pose = await page.evaluate(() => window.pose);
    assert.ok(Math.abs(pose.position[1] - position[1]) < 1e-6);
    const displacement = new Vector3(...pose.position).sub(new Vector3(...position)).normalize();
    assert.ok(displacement.distanceTo(direction) < 1e-6);
    assert.ok(heading(pose).distanceTo(initialHeading) < 1e-6);
  }
  for (const [key, angle] of [['ArrowLeft', Math.PI / 2], ['ArrowRight', -Math.PI / 2]]) {
    const position = pose.position;
    const turnDirection = heading(pose).setY(0).applyAxisAngle(up, angle).toArray();
    await page.keyboard.press(key);
    await page.waitForFunction(direction => window.pose.target.reduce(
      (distance, coordinate, i) => distance + (coordinate - window.pose.position[i]) * direction[i], 0,
    ) > 1e-4, turnDirection, { timeout: 5000 });
    pose = await page.evaluate(() => window.pose);
    assert.deepEqual(pose.position, position);
    assert.ok(Math.abs(heading(pose).y - initialHeading.y) < 1e-6);
  }
  assert.ok(await hints.locator('[data-tk-shortcut="walk.tilt"]').isVisible());
  for (const [key, sign] of [['ArrowUp', 1], ['ArrowDown', -1]]) {
    const { position, target } = pose;
    const bearing = heading(pose).setY(0).normalize();
    await page.keyboard.press(key);
    await page.waitForFunction(({ y, sign }) => (window.pose.target[1] - y) * sign > 1e-4,
      { y: target[1], sign }, { timeout: 5000 });
    pose = await page.evaluate(() => window.pose);
    assert.deepEqual(pose.position, position);
    assert.ok(heading(pose).setY(0).normalize().distanceTo(bearing) < 1e-6);
  }
  assert.ok(await hints.isHidden(), 'the whole group disappears once learned');
  await page.keyboard.press('Escape');
  await exit.waitFor({ state: 'hidden' });
  await wholeHouse.waitFor({ state: 'hidden' });
  await waitForOverview();
});

async function publishedDoorway() {
  const levelId = 'sunroom';
  const elevation = 2.75;
  const shellOffsetMm = 80;
  const levels = [{ id: levelId, name: 'Sunroom Level', elevationMm: elevation * 1000 }];
  const room = (id, name, near, far) => ({
    id, name, levelId, polygonMm: [[-3000, near], [3000, near], [3000, far], [-3000, far]],
  });
  const rooms = [room('fern-room', 'Fern Room', 0, 4920), room('palm-room', 'Palm Room', 5080, 9000)];
  const walls = [{
    id: 'garden-divider', levelId, roomIds: rooms.map(room => room.id),
    startMm: [-3000, 5000], endMm: [3000, 5000], thicknessMm: 160, heightMm: 2600,
  }];
  const openings = [{
    id: 'garden-passage', wallId: 'garden-divider', kind: 'door',
    offsetMm: 1100, widthMm: 1400, sillMm: 0, heightMm: 2200,
  }];
  const slab = new Mesh(new BoxGeometry(6, .12, 9), new MeshBasicMaterial({ color: 0xb4a18d }));
  slab.name = levelId + '-slab';
  slab.position.set(0, -.07 - shellOffsetMm / 1000, -4.5);
  const threshold = new Mesh(new BoxGeometry(.6, .04, .16), new MeshBasicMaterial({ color: 0x887361 }));
  threshold.position.set(-1.2, .01 - shellOffsetMm / 1000, -5);
  const shell = new Group().add(slab, threshold);
  shell.updateMatrixWorld();
  const publishedShell = publicGeometry(shell.toJSON());
  assert.equal(publishedShell.object.children[0].name, undefined);
  const bytes = Buffer.from(JSON.stringify(publishedShell));
  const assetRevision = createHash('sha256').update(bytes).digest('hex');
  const { scene } = publicProjection({
    model: {
      schemaVersion: 1, levels, rooms, walls, openings,
      meshes: [{ id: 'garden-shell', levelId, assetRevision, editableParameters: [], positionMm: [0, 0, shellOffsetMm] }],
    },
    design: { schemaVersion: 1, geometryRevision: 'fixture', instances: [] },
  });
  const { files } = await sourcePreviewOutput({ state: scene, blobs: new Map([[assetRevision, bytes]]) });
  return { files, scene, levelId, elevation };
}

test('the walkthrough can click an untagged threshold and slab from published geometry', {
  skip: !process.env.PLAYWRIGHT_MODULE,
}, async t => {
  const { files, elevation } = await publishedDoorway();
  const { page, frame, project } = await openPreview(t, files);
  const getPose = () => page.evaluate(() => window.pose);
  const wholeHouse = frame.getByRole('button', { name: 'Whole house' });
  const exit = frame.getByRole('button', { name: 'Exit walkthrough' });
  const destinationMarker = frame.locator('canvas[data-walk-target]');
  const overview = await getPose();
  const entryPixel = project(overview, [.6, elevation, -3.2]);
  async function enterWalkthrough() {
    await page.mouse.click(...entryPixel);
    await wholeHouse.waitFor({ timeout: 5000 });
    await page.mouse.move(entryPixel[0] + 1, entryPixel[1]);
    await destinationMarker.waitFor({ timeout: 5000 });
    await page.mouse.click(...entryPixel);
    await exit.waitFor({ timeout: 5000 });
    await page.waitForFunction(y => Math.abs(window.pose.position[1] - y) < .001, elevation + 1.6, { timeout: 5000 });
    return getPose();
  }
  async function clickDestination(pose, point) {
    const pixel = project(pose, point);
    await page.mouse.move(...pixel);
    await destinationMarker.waitFor({ timeout: 5000 });
    await page.mouse.click(...pixel);
    await page.waitForFunction(([x, y, z]) => {
      const [eyeX, eyeY, eyeZ] = window.pose.position;
      return Math.abs(eyeY - y - 1.6) < .001 && Math.hypot(eyeX - x, eyeZ - z) < .03;
    }, point, { timeout: 5000 });
  }
  const entry = await enterWalkthrough();
  const thresholdPoint = [-1.2, elevation + .03, -5];
  await page.mouse.move(...project(entry, thresholdPoint));
  await destinationMarker.waitFor({ timeout: 5000 });

  const wallPixel = project(entry, [-2.3, elevation + .03, -5]);
  await page.mouse.move(...wallPixel);
  await destinationMarker.waitFor({ state: 'hidden', timeout: 5000 });
  await page.mouse.click(...wallPixel);
  assert.deepEqual(await getPose(), entry);

  await clickDestination(entry, thresholdPoint);
  await page.keyboard.press('Escape');
  await exit.waitFor({ state: 'hidden', timeout: 5000 });
  await page.waitForFunction(y => Math.abs(window.pose.position[1] - y) < .001, overview.position[1], { timeout: 5000 });
  await clickDestination(await enterWalkthrough(), [-1.7, elevation - .01, -5]);
});

test('a reused mesh loses inferred floor picking when it becomes room-owned', {
  skip: !process.env.PLAYWRIGHT_MODULE,
}, async t => {
  const { files, scene, levelId, elevation } = await publishedDoorway();
  const entry = fileURLToPath(new URL('../preview/project-stage.mjs', import.meta.url));
  const bundle = await build({
    configFile: false, envFile: false, publicDir: false, logLevel: 'silent',
    build: { write: false, lib: { entry, name: 'WalkthroughStage', formats: ['iife'] } },
  });
  const output = (Array.isArray(bundle) ? bundle[0] : bundle).output;
  files.set('viewer.js', Buffer.from(output.find(file => file.type === 'chunk').code + `
    void (async () => {
      const state = await (await fetch('./scene.json')).json();
      const stage = WalkthroughStage.createProjectStage(document.querySelector('main'), {
        assetBase: './blobs/', floorNavigation: true,
      });
      await stage.update(state);
      stage.fit();
      document.querySelector('#status').hidden = true;
      window.stage = stage;
      parent.postMessage({ type: 'turnkey.compare.camera', pose: stage.readPose() }, '*');
    })();
  `));
  const { page, frame, project } = await openPreview(t, files);
  const main = frame.locator('main');
  const marker = frame.locator('canvas[data-walk-target]');
  async function hoverThreshold() {
    const pose = await main.evaluate((_, levelId) => {
      if (!window.stage.startReviewWalk(levelId, [-1200, 2500])) throw Error('Could not enter walkthrough');
      return window.stage.readPose();
    }, levelId);
    await page.mouse.move(0, 0);
    await page.mouse.move(...project(pose, [-1.2, elevation + .03, -5]));
    await main.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  }
  await hoverThreshold();
  assert.equal(await marker.count(), 1);

  const roomOwned = structuredClone(scene);
  delete roomOwned.model.meshes[0].levelId;
  roomOwned.model.meshes[0].roomId = 'fern-room';
  await main.evaluate((_, state) => window.stage.update(state), roomOwned);
  await hoverThreshold();
  assert.equal(await marker.count(), 0);
});
