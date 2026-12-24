import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { build, preview } from 'vite';
import { createProjectConfig } from '../lib/project-config.mjs';

test('standalone reviewers follow a live camera, take back control, and clear departed peers', {
  skip: !process.env.PLAYWRIGHT_MODULE, timeout: 60000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'turnkey-presence-'));
  let server, browser;
  t.after(async () => {
    await browser?.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  });
  const level = join(directory, 'house/levels/terrace/model');
  await mkdir(level, { recursive: true });
  await writeFile(join(level, 'build.mjs'), `
    export const elevationMm = 0;
    export function buildLevel({ THREE }) {
      const slab = new THREE.Mesh(new THREE.BoxGeometry(6, .15, 4), new THREE.MeshBasicMaterial({ color: 0x97cabb }));
      slab.name = 'terrace-slab';
      return new THREE.Group().add(slab);
    }
  `);
  const config = { ...await createProjectConfig(directory), logLevel: 'silent' };
  await build(config);
  server = await preview({ ...config, preview: { host: '127.0.0.1', port: 0 } });
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE);
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_EXECUTABLE,
    args: ['--enable-unsafe-swiftshader', '--use-gl=angle', '--use-angle=swiftshader'] });
  const errors = [];
  async function joinReview(url, name, width) {
    const page = await browser.newPage({ viewport: { width, height: 780 }, reducedMotion: 'reduce' });
    page.setDefaultTimeout(10000);
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(url);
    if (!url.includes('#')) await page.locator('#collaboration > summary').click();
    await page.locator('#collab-name').fill(name);
    await page.locator('#collab-submit').click();
    await page.locator('#collab-leave:not([hidden])').waitFor({ state: 'attached' });
    return page;
  }
  const host = await joinReview('http://127.0.0.1:' + server.httpServer.address().port, 'Mira', 1120);
  const invite = await host.locator('#collab-invite').inputValue();
  await host.locator('#collaboration > summary').click();
  const guest = await joinReview(invite, 'Leon', 390);
  const bubble = guest.getByRole('button', { name: 'Follow Mira', exact: true });
  const stop = guest.getByRole('button', { name: 'Stop following Mira', exact: true });
  async function checkHeader(page) {
    const peers = page.locator('header .tk-peers');
    await peers.waitFor();
    const row = await peers.boundingBox();
    const scene = await page.locator('#scene').boundingBox();
    assert.ok(row.y + row.height <= scene.y, 'participants sit above the viewport');
    assert.ok(row.x + row.width > page.viewportSize().width - 36, 'participants align to the right');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  await checkHeader(host);
  await checkHeader(guest);
  await guest.locator('#collaboration > summary').click();
  const menu = await guest.locator('.collab-panel').boundingBox();
  assert.ok(menu.x >= 0 && menu.x + menu.width <= 390);
  await guest.keyboard.press('Escape');
  await host.mouse.move(70, 250);
  await host.mouse.down();
  const steering = guest.getByRole('button', { name: 'Mira is steering' });
  await steering.waitFor();
  assert.equal(await steering.isDisabled(), true);
  await host.mouse.up();
  await steering.waitFor({ state: 'hidden' });

  await bubble.press('Enter');
  await stop.waitFor();
  // No shared steering lease. Only a subscribed camera can carry this change.
  const target = await host.evaluate(() => {
    const { camera, controls } = window.__preview;
    camera.position.x += 1;
    controls.update();
    return camera.position.toArray();
  });
  await guest.waitForFunction(expected => window.__preview.camera.position.toArray()
    .every((coordinate, index) => Math.abs(coordinate - expected[index]) < 0.0001), target);
  assert.equal(await bubble.getAttribute('aria-pressed'), 'true');
  assert.equal(await bubble.evaluate(button => button === document.activeElement), true);
  await guest.keyboard.press('ArrowLeft');
  assert.equal(await stop.isVisible(), true, 'arrows on the avatar should not pan');
  await guest.locator('#scene canvas').press('ArrowRight');
  await stop.waitFor({ state: 'hidden' });
  await bubble.click();
  await stop.waitFor();
  await guest.locator('#fullscreen').click();
  await guest.locator('#viewport:fullscreen .tk-peers').waitFor();
  assert.ok(await guest.evaluate(() => {
    const box = selector => document.querySelector(selector).getBoundingClientRect();
    return box('.tk-peers').bottom <= box('#scene').top &&
      Math.abs(box('.tk-following').top - box('#scene').top) < 1;
  }), 'fullscreen keeps the participants above the frame and the badge flush with its top');
  await guest.locator('#fullscreen').click();
  await checkHeader(guest);
  await host.close();
  await stop.waitFor({ state: 'hidden' });
  assert.equal(await bubble.isVisible(), false);
  assert.deepEqual(errors, []);
});
