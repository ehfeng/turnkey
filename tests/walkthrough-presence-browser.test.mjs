import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { PngDecoder } from 'image-in-browser';
import { startLocalProject } from '../server/local-project.mjs';

const roomId = 'pottery-studio';
const otherRoom = 'drying-room';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64');

async function seedProject(api) {
  const uploaded = await fetch(api + '/assets', { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png });
  assert.ok(uploaded.ok);
  const { id: assetId } = await uploaded.json();
  const rooms = [
    { id: roomId, name: 'Pottery studio', levelId: 'kiln-floor', polygonMm: [[0,0],[6000,0],[6000,3500],[0,3500]] },
    { id: otherRoom, name: 'Drying room', levelId: 'kiln-floor', polygonMm: [[6500,0],[8000,0],[8000,2500],[6500,2500]] },
  ];
  const response = await fetch(api + '/setup', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ branch: 'main', operationId: 'seed-studio',
      floorPlan: { id: 'studio-plan', assetId, rooms: rooms.map(({id,name}, i) => ({
        id, name, polygon: [[i/2,0],[(i+1)/2,0],[(i+1)/2,1],[i/2,1]],
      })) },
      state: { viewer: {}, design: { schemaVersion: 1, geometryRevision: 'studio-frame', instances: [] },
        model: { schemaVersion: 1, levels: [{ id: 'kiln-floor', name: 'Kiln floor', elevationMm: 0 }], rooms, walls: [], openings: [] } },
    }),
  });
  assert.ok(response.ok, await response.text());
}

// Compare actual scene pixels independently of the HTML cursor over the canvas.
function scenePixels(canvas) {
  const small = document.createElement('canvas');
  small.width = small.height = 64;
  const context = small.getContext('2d');
  context.drawImage(canvas, 0, 0, 64, 64);
  return Array.from(context.getImageData(0, 0, 64, 64).data);
}

function changedPixels(a, b) {
  let count = 0;
  for (let i = 0; i < a.length; i += 4) {
    if (Math.max(Math.abs(a[i]-b[i]), Math.abs(a[i+1]-b[i+1]), Math.abs(a[i+2]-b[i+2])) > 5) count++;
  }
  return count;
}

async function waitForPixels(canvas, condition, message) {
  const until = Date.now() + 15000;
  do {
    const pixels = await canvas.evaluate(scenePixels);
    if (condition(pixels)) return pixels;
    await delay(100);
  } while (Date.now() < until);
  assert.fail(message);
}

test('two walkthrough editors share rendered cursors, follow camera zoom, and reconnect with the current pointer', {
  skip: !process.env.PLAYWRIGHT_MODULE, timeout: 120000,
}, async t => {
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE);
  const projectId = 'ceramics-workshop';
  const directory = await mkdtemp(join(tmpdir(), 'turnkey-walkthrough-presence-'));
  let app, phase = 'project setup';
  const browsers = [], editors = new Map(), errors = [];
  t.after(async () => {
    if (phase !== 'complete' && editors.size) {
      const out = process.env.TURNKEY_SCREENSHOT_DIR ?? await mkdtemp(join(tmpdir(), 'turnkey-walkthrough-failure-'));
      await mkdir(out, { recursive: true });
      t.diagnostic('Failed during ' + phase + '. Screenshots in ' + out + '. Page errors: ' + JSON.stringify(errors));
      await Promise.all([...editors].map(async ([name, page]) => {
        const state = await page.locator('body').evaluate(() => {
          const text = id => document.getElementById(id)?.textContent;
          const cursor = [...document.querySelectorAll('body > span')].find(el => !el.hidden);
          return { url: location.href, visibility: document.visibilityState, room: document.querySelector('#room')?.value,
            status: text('status'), model: text('model-info'), presence: text('walkthrough-controls'),
            cursor: cursor && { name: cursor.textContent, bounds: cursor.getBoundingClientRect().toJSON() },
            canvas: document.querySelector('#stage canvas')?.getBoundingClientRect().toJSON() };
        }, null, { timeout: 3000 }).catch(error => error.message);
        t.diagnostic(name + ' ' + JSON.stringify(state));
        await page.screenshot({ path: join(out, 'failure-' + name + '.png'), timeout: 5000 })
          .catch(error => t.diagnostic(name + ' screenshot: ' + error.message));
      }));
    }
    await Promise.all(browsers.map(browser => browser.close()));
    await app?.close();
    await rm(directory, { recursive: true, force: true });
  });
  app = await startLocalProject({ directory, projectId, port: 0 });
  await seedProject(app.url + '/api/projects/' + projectId);

  async function openEditor(name) {
    // Separate windows keep each document visible while the other receives input.
    const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_EXECUTABLE,
      args: ['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader'] });
    browsers.push(browser);
    const page = await browser.newPage({ viewport: { width: 1280, height: 960 }, reducedMotion: 'reduce' });
    editors.set(name, page);
    page.on('pageerror', error => errors.push(name + ': ' + error.message));
    await page.goto(app.url + '/design.html?projectId=' + projectId + '&branch=main&room=' + roomId);
    await page.locator('#stage canvas').waitFor();
    await page.locator('#walkthrough summary').click();
    const input = page.getByLabel('Your display name');
    await input.fill(name);
    await input.press('Tab');
    return page;
  }

  phase = 'opening editors';
  const leader = await openEditor('Aster');
  const follower = await openEditor('Rowan');
  const leadingCanvas = leader.locator('#stage canvas'), followingCanvas = follower.locator('#stage canvas');
  // The span itself is the fixed-position remote cursor, separate from connection status.
  const cursor = follower.locator('body > span').filter({ hasText: /^Aster$/ });
  const connected = page => page.locator('#walkthrough-controls span').filter({ hasText: page === leader ? /^Rowan connected$/ : /^Aster connected$/ }).waitFor();
  const follow = follower.getByRole('button', { name: 'Follow camera', exact: true });

  async function pointAcrossRoom(offset) {
    const box = await leadingCanvas.boundingBox();
    const x = box.x + box.width / 2 + offset, y = box.y + box.height / 2;
    await leader.mouse.move(x, y);
    return { x: .5 + offset / box.width, y: .5 };
  }
  async function checkCursor(at, name) {
    await cursor.waitFor();
    const stage = await followingCanvas.boundingBox();
    const x = stage.x + stage.width * at.x, y = stage.y + stage.height * at.y;
    await follower.waitForFunction(({ x, y }) => {
      const element = [...document.querySelectorAll('body > span')].find(node => !node.hidden && node.textContent === 'Aster');
      const box = element?.getBoundingClientRect();
      return box && Math.abs(box.x - x) < 3 && Math.abs(box.y - y) < 3;
    }, { x, y });
    const screenshot = await follower.screenshot();
    const image = new PngDecoder().decode({ bytes: screenshot });
    const box = await cursor.boundingBox();
    const pixel = image.getPixel(Math.round(box.x) + 1, Math.round(box.y) + 4);
    // Verifies the actual teal leading edge was composited into the page screenshot.
    assert.deepEqual([pixel.r,pixel.g,pixel.b], [68,153,172]);
    if (process.env.TURNKEY_SCREENSHOT_DIR) {
      await mkdir(process.env.TURNKEY_SCREENSHOT_DIR, { recursive: true });
      await writeFile(join(process.env.TURNKEY_SCREENSHOT_DIR, name + '.png'), screenshot);
    }
  }

  phase = 'initial connection';
  await Promise.all([connected(leader), connected(follower)]);
  phase = 'initial cursor';
  await checkCursor(await pointAcrossRoom(0), 'walkthrough-cursor');

  phase = 'camera follow';
  await follow.click();
  await follower.getByRole('button', { name: 'Stop following' }).waitFor();
  const original = await followingCanvas.evaluate(scenePixels);
  await leader.mouse.wheel(0, -600);
  const zoomed = await waitForPixels(leadingCanvas, pixels => changedPixels(original, pixels) > 120,
    'Zooming the lead camera should visibly change the room.');
  await waitForPixels(followingCanvas, pixels => changedPixels(zoomed, pixels) < 40,
    'The following camera should render the zoomed room.');
  if (process.env.TURNKEY_SCREENSHOT_DIR) await follower.screenshot({ path: join(process.env.TURNKEY_SCREENSHOT_DIR, 'walkthrough-follow.png') });

  phase = 'leaving room';
  await follower.locator('#room').selectOption(otherRoom);
  await cursor.waitFor({ state: 'hidden' });
  await leader.getByText('Live walkthrough unavailable', { exact: true }).waitFor();
  await leader.getByRole('button', { name: 'Fit view' }).click();
  const latest = await pointAcrossRoom(20);
  phase = 'reconnection';
  await follower.locator('#room').selectOption(roomId);
  await Promise.all([connected(leader), connected(follower)]);
  phase = 'cursor after reconnection';
  await checkCursor(latest, 'walkthrough-reconnected');
  assert.deepEqual(errors, []);
  phase = 'complete';
});
