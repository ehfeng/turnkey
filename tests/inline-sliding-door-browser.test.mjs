import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { build, preview } from 'vite';
import { createProjectConfig } from '../lib/project-config.mjs';

test('closet panels respond to clicks but leave orbit drags alone', {
  skip: !process.env.PLAYWRIGHT_MODULE,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'turnkey-closet-'));
  let browser, server;
  t.after(async () => {
    await browser?.close();
    await server?.close();
    await rm(root, { recursive: true, force: true });
  });
  const level = join(root, 'house/levels/loft/model');
  const room = join(root, 'rooms/dressing/model');
  await mkdir(level, { recursive: true });
  await mkdir(room, { recursive: true });
  await writeFile(join(level, 'build.mjs'), `
    export const elevationMm = 0;
    export function buildLevel({ THREE }) { return new THREE.Group(); }
  `);
  await writeFile(join(room, 'build.mjs'), `
    import { buildInlineSlidingDoor } from 'turnkey/doors';
    export const levelId = 'loft';
    export function buildRoom({ THREE }) {
      const door = buildInlineSlidingDoor({ THREE, widthMm: 2200, heightMm: 2220 });
      door.name = 'closet';
      door.rotation.y = Math.PI / 7;
      return new THREE.Group().add(door);
    }
  `);
  const config = { ...await createProjectConfig(root), logLevel: 'silent' };
  await build(config);
  server = await preview({ ...config, preview: { host: '127.0.0.1', port: 0 } });
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE);
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_EXECUTABLE,
    args: ['--enable-unsafe-swiftshader', '--use-gl=angle', '--use-angle=swiftshader'] });
  const page = await browser.newPage({ viewport: { width: 1200, height: 850 }, reducedMotion: 'reduce' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('http://127.0.0.1:' + server.httpServer.address().port + '/?scope=room/dressing');
  await page.locator('canvas').waitFor();
  await page.locator('#notice').waitFor({ state: 'hidden' });

  const panelCenter = side => page.evaluate(side => {
    const { camera, model } = window.__preview;
    const panel = model.getObjectByName('closet').children.find(o => o.userData.inlineSlidingLeaf === side);
    const point = panel.localToWorld(camera.position.clone().set(0, 1.1, 0)).project(camera);
    const { left, top, width, height } = document.querySelector('canvas').getBoundingClientRect();
    return [left + (1 + point.x) * width / 2, top + (1 - point.y) * height / 2];
  }, side);
  const position = () => page.evaluate(() => window.__preview.model.getObjectByName('closet').userData.inlineSlidingDoor.position);
  const settle = target => page.waitForFunction(target =>
    window.__preview.model.getObjectByName('closet').userData.inlineSlidingDoor.position === target, target);

  const [x, y] = await panelCenter(-1);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 20, y, { steps: 3 });
  await page.mouse.up();
  assert.equal(await position(), 0);

  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const inMotion = () => page.waitForFunction(() => {
    const { position } = window.__preview.model.getObjectByName('closet').userData.inlineSlidingDoor;
    return position < 0 && position > -1;
  });
  await page.mouse.click(...await panelCenter(-1));
  await inMotion();
  await page.mouse.click(...await panelCenter(-1));
  await settle(0);
  await page.mouse.click(...await panelCenter(-1));
  await inMotion();
  await settle(-1);
  await page.mouse.click(...await panelCenter(-1));
  await settle(0);

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.mouse.click(...await panelCenter(1));
  assert.equal(await position(), 1);
  await page.mouse.click(...await panelCenter(1));
  assert.equal(await position(), 0);
  assert.deepEqual(errors, []);
});
