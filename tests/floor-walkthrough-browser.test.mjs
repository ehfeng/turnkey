import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import { BoxGeometry, Group, Mesh, MeshBasicMaterial, PerspectiveCamera, Vector3 } from 'three';
import { sourcePreviewOutput } from '../server/authoring-output.mjs';

test('the source preview walks by click, arrows and WASD and sits on a sofa and bed', {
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
  const types = { 'index.html': 'text/html', 'viewer.css': 'text/css', 'viewer.js': 'text/javascript', 'scene.json': 'application/json' };
  const server = createServer((request, response) => {
    const file = request.url.split('?')[0].slice(1);
    if (!file) {
      response.setHeader('Content-Type', 'text/html');
      response.end(`<script>addEventListener('message', ({data}) => {
        if (data.type === 'turnkey.compare.camera') window.pose = data.pose;
        if (data.type === 'turnkey.preview.point') window.hit = data.hit;
      });</script><iframe src="/index.html?compareCamera=1" style="width:1000px;height:720px;border:0"></iframe>`);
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
  const wholeHouse = frame.getByRole('button', { name: 'Whole house' });
  const exit = frame.getByRole('button', { name: 'Exit walkthrough' });
  await page.waitForFunction(() => window.pose?.position);
  const overview = await page.evaluate(() => window.pose);
  await canvas.focus();
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('w');
  await page.keyboard.press('a');
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.deepEqual(await page.evaluate(() => window.pose), overview);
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
  const loft = project(overview, [7.1, 3.4, -2.5]);

  await page.mouse.click(...loft);
  await wholeHouse.waitFor();
  assert.deepEqual((await page.evaluate(() => window.pose)).position, overview.position);

  await page.evaluate(() => document.querySelector('iframe').contentWindow.postMessage({ type: 'turnkey.preview.pick', id: 'placement' }, '*'));
  await frame.locator('canvas[style*="crosshair"]').waitFor();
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
  const arrowStep = await tapDistance('ArrowDown', 'ArrowDown');
  const wasdStep = await tapDistance('s', 'KeyS');
  assert.ok(Math.abs(arrowStep - .04) < 1e-6, `Expected the existing arrow step, measured ${arrowStep} m`);
  assert.ok(Math.abs(wasdStep - 2 * arrowStep) < 1e-6, `Expected twice the arrow step, measured ${wasdStep} m`);

  const up = new Vector3(0, 1, 0);
  const forward = heading(pose).setY(0).normalize();
  const backward = forward.clone().negate();
  const right = forward.clone().cross(up);
  const left = right.clone().negate();
  for (const [key, direction] of [
    ['ArrowDown', backward], ['ArrowUp', forward],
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
  await page.keyboard.press('Escape');
  await exit.waitFor({ state: 'hidden' });
  await wholeHouse.waitFor({ state: 'hidden' });
  await waitForOverview();
});
