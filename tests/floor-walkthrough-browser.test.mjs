import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import { BoxGeometry, Mesh, MeshBasicMaterial, PerspectiveCamera, Vector3 } from 'three';
import { sourcePreviewOutput } from '../server/authoring-output.mjs';

test('the source preview isolates a level and a second floor click enters the walkthrough', {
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
  const treadBytes = Buffer.from(JSON.stringify(tread.toJSON()));
  const treadHash = createHash('sha256').update(treadBytes).digest('hex');
  const meshes = [{ id: 'landing-tread', levelId: 'orchard', assetRevision: treadHash, editableParameters: [], positionMm: [1000, 4700, 0] }];
  const { files } = await sourcePreviewOutput({ state: {
    model: { schemaVersion: 1, levels, rooms, walls: [], openings: [], meshes },
    design: { schemaVersion: 1, geometryRevision: 'fixture', instances: [] },
  }, blobs: new Map([[treadHash, treadBytes]]) });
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
  const loft = project(overview, [8, 3.4, -2.5]);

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
  await page.waitForFunction(position => window.pose.position.every((value, i) => value === position[i]), overview.position);
  await page.mouse.click(...loft);
  await exit.waitFor();
  await page.keyboard.press('Escape');
  await exit.waitFor({ state: 'hidden' });
  await wholeHouse.waitFor({ state: 'hidden' });
  await page.waitForFunction(position => window.pose.position.every((value, i) => value === position[i]), overview.position);
});
