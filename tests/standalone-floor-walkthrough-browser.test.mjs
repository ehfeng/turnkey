import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { build, preview } from 'vite';
import { createProjectConfig } from '../lib/project-config.mjs';
import { checkUnbrandedHeader } from './fixtures/brand.mjs';

test('single-floor overviews hide the roof until the walkthrough reaches eye height', {
  skip: !process.env.PLAYWRIGHT_MODULE,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'turnkey-floor-roof-'));
  let browser, server;
  t.after(async () => {
    await browser?.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  });
  const levels = [
    ['greenhouse', 0, -4, 0xbd9f75],
    ['observatory', 3400, 4, 0xa9d3cb],
  ];
  for (const [id, elevation, center, color] of levels) {
    const path = join(directory, 'house', 'levels', id, 'model');
    await mkdir(path, { recursive: true });
    await writeFile(join(path, 'build.mjs'), `
      export const elevationMm = ${elevation};
      export function buildLevel({ THREE }) {
        const slab = new THREE.Mesh(new THREE.BoxGeometry(4, .1, 4), new THREE.MeshBasicMaterial({ color: ${color} }));
        slab.name = '${id}-slab';
        slab.position.set(${center}, -.05, ${center});
        const group = new THREE.Group().add(slab);
        if ('${id}' === 'observatory') {
          const roof = new THREE.Mesh(new THREE.BoxGeometry(4.2, .15, 4.2), new THREE.MeshBasicMaterial({ color: 0x564330 }));
          roof.name = 'observatory-roof';
          roof.position.set(${center}, 2.6, ${center});
          group.add(roof);
        }
        return group;
      }
    `);
  }
  const config = { ...await createProjectConfig(directory), logLevel: 'silent' };
  await build(config);
  server = await preview({ ...config, preview: { host: '127.0.0.1', port: 0 } });
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE);
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_EXECUTABLE,
    args: ['--enable-unsafe-swiftshader', '--use-gl=angle', '--use-angle=swiftshader'] });
  const page = await browser.newPage({ viewport: { width: 1200, height: 850 }, reducedMotion: 'reduce' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('http://127.0.0.1:' + server.httpServer.address().port + '/?cutaway=off');
  await page.locator('canvas').waitFor();
  await page.locator('#notice').waitFor({ state: 'hidden' });
  await checkUnbrandedHeader(page);
  const visible = () => page.evaluate(() => window.__preview.model.children
    .filter(floor => floor.visible && floor.userData.levelId).map(floor => floor.userData.levelId).sort());
  const roofVisible = () => page.evaluate(() => window.__preview.model.getObjectByName('observatory-roof').visible);
  async function clickFloor(point, walk = false) {
    const pixel = await page.evaluate(point => {
      const { camera } = window.__preview;
      const { left, top, width, height } = document.querySelector('canvas').getBoundingClientRect();
      const projected = camera.position.clone().fromArray(point).project(camera);
      return { x: left + (projected.x + 1) * width / 2, y: top + (1 - projected.y) * height / 2 };
    }, point);
    assert.equal(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.tagName, pixel), 'CANVAS');
    if (walk) {
      await page.mouse.move(pixel.x, pixel.y);
      await page.locator('canvas[data-walk-target]').waitFor();
    }
    await page.mouse.click(pixel.x, pixel.y);
  }
  const exit = page.locator('#exit-walk');
  async function walkAndReturn(point) {
    await clickFloor(point, true);
    await exit.waitFor();
    await page.waitForFunction(y => {
      const { camera, model } = window.__preview;
      return Math.abs(camera.position.y - y) < 0.001 && model.getObjectByName('observatory-roof').visible;
    }, point[1] + 1.6);
    for (const key of ['ArrowUp', 'd']) {
      const start = await page.evaluate(() => window.__preview.camera.position.toArray());
      await page.keyboard.press(key);
      await page.waitForFunction(([x, y, z]) => {
        const { position } = window.__preview.camera;
        return Math.hypot(position.x - x, position.z - z) > 0.02 && Math.abs(position.y - y) < 0.001;
      }, start, { timeout: 5000 });
    }
    await exit.click();
    await page.waitForFunction(() => !window.__preview.model.getObjectByName('observatory-roof').visible);
  }

  const upper = [4, 3.4, 4];
  assert.equal(await roofVisible(), true);
  await clickFloor(upper);
  await page.waitForURL(url => url.searchParams.get('floor') === 'observatory');
  assert.equal(await page.title(), 'Observatory · Renovation preview · turnkey.place');
  assert.deepEqual(await visible(), ['observatory']);
  assert.equal(await roofVisible(), false);
  await walkAndReturn(upper);
  await page.locator('#back-to-house').click();
  await page.waitForURL(url => !url.searchParams.has('floor'));
  assert.deepEqual(await visible(), ['greenhouse', 'observatory']);
  assert.equal(await roofVisible(), true);

  await page.locator('#scope').selectOption('level/observatory');
  await page.waitForFunction(() => window.__preview.model?.name === 'level/observatory');
  assert.equal(await roofVisible(), false);
  await walkAndReturn([4, 0, 4]);
  assert.deepEqual(errors, []);
});
