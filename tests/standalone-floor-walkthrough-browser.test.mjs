import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { build, preview } from 'vite';
import { createProjectConfig } from '../lib/project-config.mjs';
import { checkUnbrandedHeader } from './fixtures/brand.mjs';

test('standalone floor views preserve roof visibility, learn successful shortcuts and share a walkthrough', {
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
  const gallery = join(directory, 'house', 'preview');
  await mkdir(gallery);
  await writeFile(join(gallery, 'gallery.mjs'), `
    export const owner = 'Observatory';
    export const images = ['west', 'east'].map(title => ({
      title, kind: 'render', url: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"><title>' + title + '</title></svg>',
    }));
  `);
  await mkdir(join(directory, 'project'));
  await writeFile(join(directory, 'project/viewer.mjs'), `
    export default {
      designHistoryUrl: 'data:application/json,{"entries":[]}',
      placementRooms: new Map([['study', { id: 'study', label: 'Study', levelId: 'observatory' }]]),
      placementRoomModule: ({ levelId }) => ({
        levelId, buildRoom: ({ THREE }) => new THREE.Group(),
        buildProvisionalShell: ({ THREE }) => new THREE.Mesh(new THREE.BoxGeometry(3, .1, 3)),
      }),
      readPlacementRows: () => [], containsAsset: () => true,
    };
  `);
  const stool = join(directory, 'assets/stool/model');
  await mkdir(stool, { recursive: true });
  await writeFile(join(stool, 'build.mjs'), `
    export const catalogEntry = { name: 'Stool', anchor: 'center', size_x_mm: 350, size_y_mm: 350, size_z_mm: 420 };
    export const buildAsset = ({ THREE }) => new THREE.Group();
  `);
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
  const hint = id => page.locator(`[data-tk-shortcut="${id}"]`);
  const canvas = page.locator('#scene canvas');
  const display = page.locator('#display > summary');
  const reset = page.getByRole('button', { name: 'Show hints' });
  assert.equal(await hint('camera.pan').isVisible(), true);
  assert.equal(await hint('camera.orbit').isVisible(), true);
  await canvas.focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await hint('camera.pan').isVisible(), false);
  assert.equal(await hint('camera.orbit').isVisible(), true);
  await page.keyboard.press('Shift+ArrowLeft');
  assert.equal(await hint('camera.orbit').isVisible(), false);
  await page.reload();
  await canvas.waitFor();
  await page.locator('#notice').waitFor({ state: 'hidden' });
  await canvas.hover();
  await page.getByRole('tooltip').filter({ hasText: 'Orbit' }).waitFor();
  assert.equal(await hint('camera.pan').isVisible(), false);
  await display.click();
  await reset.click();
  assert.equal(await display.evaluate(node => node === document.activeElement), true);
  assert.equal(await hint('camera.pan').isVisible(), true);
  assert.equal(await hint('camera.orbit').isVisible(), true);

  // Native selection can change the photo without teaching the gallery shortcut.
  await page.locator('#show-previews').check();
  const browse = hint('gallery.browse');
  await page.locator('#gallery-next').click();
  assert.equal(await browse.isVisible(), true);
  assert.equal(await page.locator('#gallery-title').textContent(), 'east');
  const jump = page.locator('#gallery-jump');
  await jump.focus();
  assert.equal(await browse.isVisible(), false);
  await page.keyboard.press('ArrowLeft');
  // Linux Chromium moves the native selection here. macOS may leave it alone.
  // The gallery must follow the selection without learning its own action.
  assert.equal(await page.locator('#gallery-title').textContent(), await jump.locator('option:checked').textContent());
  await jump.selectOption({ label: 'east' });
  await page.locator('#preview-gallery').focus();
  assert.equal(await browse.isVisible(), true);
  await page.keyboard.press('Shift+Escape');
  assert.equal(await hint('gallery.close').isVisible(), true);
  await page.keyboard.press('ArrowLeft');
  assert.equal(await page.locator('#gallery-title').textContent(), 'west');
  assert.equal(await browse.isVisible(), false);
  assert.equal(await hint('gallery.close').isVisible(), true);
  await page.keyboard.press('Escape');
  await page.locator('#preview-gallery').waitFor({ state: 'hidden' });
  await display.click();
  await page.locator('#show-previews').check();
  assert.equal(await page.locator('#gallery-shortcuts').isVisible(), false);
  await page.locator('#gallery-close').click();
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
  const fragment = url => new URLSearchParams(url.hash.slice(1));
  const pose = () => fragment(new URL(page.url())).get('walkthrough');
  const view = target => target.evaluate(() => {
    const { camera } = window.__preview;
    return {
      position: camera.position.toArray(),
      direction: camera.getWorldDirection(camera.position.clone()).toArray(),
      zoom: camera.zoom,
    };
  });
  async function walkAndReturn(point, firstVisit, leave, { invitation = false } = {}) {
    const historyLength = await page.evaluate(() => history.length);
    const baseUrl = page.url();
    async function expectAddressUpdate(previous) {
      if (invitation) assert.equal(page.url(), baseUrl);
      else await page.waitForURL(url => {
        const current = fragment(url).get('walkthrough');
        return Boolean(current && current !== previous);
      });
    }
    await clickFloor(point, true);
    await exit.waitFor();
    assert.equal(await exit.getAttribute('aria-keyshortcuts'), 'Escape');
    assert.equal(await hint('walk.exit').isVisible(), firstVisit);
    assert.equal(await hint('walk.move').isVisible(), firstVisit);
    assert.equal(await hint('walk.strafe').isVisible(), firstVisit);
    assert.equal(await hint('walk.turn').isVisible(), true);
    assert.equal(await hint('walk.tilt').isVisible(), firstVisit);
    assert.equal(await canvas.getAttribute('aria-keyshortcuts'), 'W S A D ArrowLeft ArrowRight ArrowUp ArrowDown');
    await page.waitForFunction(y => {
      const { camera, model } = window.__preview;
      return Math.abs(camera.position.y - y) < 0.001 && model.getObjectByName('observatory-roof').visible;
    }, point[1] + 1.6);
    await expectAddressUpdate(null);
    if (!invitation) assert.equal(await page.getByRole('button', { name: 'Copy walkthrough link' }).count(), 0);
    const exitBounds = await exit.boundingBox();
    const before = await view(page);
    const beforeTilt = pose();
    await exit.press('ArrowUp');
    await canvas.press('Shift+ArrowUp');
    assert.deepEqual(await view(page), before);
    assert.equal(pose(), beforeTilt);
    assert.equal(await hint('walk.tilt').isVisible(), firstVisit);
    await canvas.press('ArrowUp');
    const after = await view(page);
    assert.deepEqual(after.position, before.position);
    assert.ok(after.direction[1] > before.direction[1]);
    await expectAddressUpdate(beforeTilt);
    assert.equal(await hint('walk.tilt').isVisible(), false);
    assert.equal(await hint('walk.move').isVisible(), firstVisit);
    for (const key of ['w', 'd']) {
      if (key === 'd') assert.equal(await hint('walk.strafe').isVisible(), firstVisit);
      const start = await page.evaluate(() => window.__preview.camera.position.toArray());
      const beforeMove = pose();
      await page.keyboard.press(key);
      await page.waitForFunction(([x, y, z]) => {
        const { position } = window.__preview.camera;
        return Math.hypot(position.x - x, position.z - z) > 0.02 && Math.abs(position.y - y) < 0.001;
      }, start, { timeout: 5000 });
      await expectAddressUpdate(beforeMove);
    }
    assert.equal(await hint('walk.move').isVisible(), false);
    assert.equal(await hint('walk.strafe').isVisible(), false);
    assert.equal(await hint('walk.turn').isVisible(), true);
    assert.deepEqual(await exit.boundingBox(), exitBounds);
    assert.equal(await page.evaluate(() => history.length), historyLength);
    await leave();
    await exit.waitFor({ state: 'hidden' });
    await page.waitForURL(url => !fragment(url).has('walkthrough'));
    if (invitation) assert.equal(page.url(), baseUrl);
    await page.waitForFunction(() => !window.__preview.model.getObjectByName('observatory-roof').visible);
  }

  const upper = [4, 3.4, 4];
  assert.equal(await roofVisible(), true);
  await clickFloor(upper);
  await page.waitForURL(url => url.searchParams.get('floor') === 'observatory');
  assert.equal(await page.title(), 'Observatory · Renovation preview · turnkey.place');
  assert.deepEqual(await visible(), ['observatory']);
  assert.equal(await roofVisible(), false);
  await walkAndReturn(upper, true, async () => {
    const shared = await view(page);
    const link = new URL(page.url());
    assert.equal(link.searchParams.get('floor'), 'observatory');
    assert.equal(link.searchParams.get('cutaway'), 'off');
    assert.equal(link.searchParams.has('walkthrough'), false);
    assert.ok(fragment(link).get('walkthrough'));
    const recipient = await browser.newPage({ viewport: { width: 900, height: 700 }, reducedMotion: 'reduce' });
    try {
      recipient.on('pageerror', error => errors.push(error.message));
      await recipient.goto(link.href);
      const recipientExit = recipient.getByRole('button', { name: 'Exit walkthrough' });
      await recipientExit.waitFor();
      const reopened = await view(recipient);
      for (const field of ['position', 'direction']) {
        assert.ok(Math.hypot(...reopened[field].map((value, i) => value - shared[field][i])) < .001, field);
      }
      assert.ok(Math.abs(reopened.zoom - shared.zoom) < .001);
      await recipientExit.press('Space');
      await recipientExit.waitFor({ state: 'hidden' });
      assert.equal(new URL(recipient.url()).hash, '');
      assert.ok(await recipient.getByRole('button', { name: 'Whole house' }).isVisible());
    } finally {
      await recipient.close();
    }
    // Only the innermost action should claim Escape.
    await canvas.press('Shift+Escape');
    assert.equal(await hint('walk.exit').isVisible(), true);
    const fullscreen = page.locator('#fullscreen');
    if (await fullscreen.isVisible()) {
      assert.equal(await fullscreen.locator('kbd').isVisible(), false);
      await fullscreen.click();
      await fullscreen.locator('kbd').waitFor();
      assert.equal(await hint('walk.exit').isVisible(), false);
      assert.equal(await exit.getAttribute('aria-keyshortcuts'), null);
      await fullscreen.click();
      await hint('walk.exit').waitFor();
      assert.equal(await fullscreen.locator('kbd').isVisible(), false);
    }
    const dialog = page.locator('#design-history');
    const beforeEvidence = pose();
    await page.locator('#open-history').click();
    assert.equal(await dialog.locator('#close-history kbd').isVisible(), true);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await exit.isVisible(), true);
    assert.equal(pose(), beforeEvidence);
    await page.locator('#open-history').click();
    assert.equal(await hint('history.close').isVisible(), false);
    await page.locator('#close-history').click();

    await display.click();
    assert.equal(await page.locator('#display').getByText('Close menu').isVisible(), true);
    await page.locator('#fixture-lights').focus();
    await page.keyboard.press('Shift+Escape');
    assert.equal(await page.locator('#display').evaluate(menu => menu.open), true);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#display').evaluate(menu => menu.open), false);
    assert.equal(await display.evaluate(node => node === document.activeElement), true);
    assert.equal(await exit.isVisible(), true);
    assert.equal(await hint('walk.exit').isVisible(), true);
    await page.keyboard.press('Escape');
  });
  assert.deepEqual(await visible(), ['observatory']);
  assert.equal(await page.locator('canvas').evaluate(node => node === document.activeElement), true);
  await page.locator('#back-to-house').click();
  await page.waitForURL(url => !url.searchParams.has('floor'));
  assert.deepEqual(await visible(), ['greenhouse', 'observatory']);
  assert.equal(await roofVisible(), true);

  await page.locator('#scope').selectOption('level/observatory');
  await page.waitForFunction(() => window.__preview.model?.name === 'level/observatory');
  assert.equal(await roofVisible(), false);
  await page.evaluate(() => history.replaceState(history.state, '', '#room=review-fixture&token=fixture-invitation'));
  await walkAndReturn([4, 0, 4], false, async () => {
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async text => { window.copied = text; },
    } }));
    await page.getByRole('button', { name: 'Copy walkthrough link' }).press('Enter');
    const href = await page.waitForFunction(() => window.copied).then(value => value.jsonValue());
    const params = fragment(new URL(href));
    assert.deepEqual([...params.keys()], ['walkthrough']);
    assert.ok(params.get('walkthrough'));
    await exit.click();
  }, { invitation: true });
  await page.evaluate(() => history.replaceState(history.state, '', location.pathname + location.search));

  await page.locator('#place-furniture').click();
  await page.locator('#placement-room').selectOption('study');
  await page.locator('#add-item').click();
  const cancel = page.locator('#cancel-placement');
  assert.equal(await hint('furniture.cancel').isVisible(), true);
  const cancelBox = await cancel.boundingBox();
  await cancel.click();
  await page.locator('#add-item').click();
  await page.locator('#placement-height').focus();
  await page.keyboard.press('Escape');
  assert.equal(await hint('furniture.cancel').isVisible(), true);
  await cancel.focus();
  await page.keyboard.press('Escape');
  assert.equal(await cancel.isVisible(), false);
  await page.locator('#add-item').click();
  assert.equal(await hint('furniture.cancel').isVisible(), false);
  assert.deepEqual(await cancel.boundingBox(), cancelBox);
  assert.deepEqual(errors, []);

  const touch = await browser.newPage({ hasTouch: true, isMobile: true, viewport: { width: 375, height: 780 } });
  await touch.goto(new URL('/', page.url()).href);
  await touch.locator('#navigation').waitFor();
  await checkUnbrandedHeader(touch);
  assert.match(await touch.locator('#navigation').innerText(), /Drag to orbit/);
  assert.equal(await touch.locator('.tk-key-hint:visible').count(), 0);
  await touch.keyboard.press('Tab');
  await touch.locator('#navigation').getByText('Pan').waitFor();
  assert.equal(await touch.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  // A plan cannot orbit, so Shift+Arrow must leave that hint for the 3D view.
  await touch.locator('#view').selectOption('plan');
  const plan = touch.locator('canvas[aria-label^="Floor plan"]');
  await plan.waitFor();
  assert.equal(await touch.getByText('Orbit', { exact: true }).isVisible(), false);
  await plan.press('Shift+ArrowRight');
  await touch.locator('#view').selectOption('perspective');
  await touch.locator('#navigation').getByText('Orbit', { exact: true }).waitFor();
});
