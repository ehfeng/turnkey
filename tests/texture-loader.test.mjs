import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import * as THREE from 'three';
import { createTextureLoader } from '../preview/texture-loader.mjs';

function fixture() {
  const map = new THREE.Texture();
  const asset = new THREE.Mesh(new THREE.PlaneGeometry(), new THREE.MeshBasicMaterial({ map })).toJSON();
  asset.images[0].url = 'data:image/png;base64,AA==';
  return asset;
}

function mockDecoder(t, decoder) {
  const original = globalThis.createImageBitmap;
  globalThis.createImageBitmap = decoder;
  t.after(() => {
    if (original === undefined) delete globalThis.createImageBitmap;
    else globalThis.createImageBitmap = original;
  });
  if (!Uint8Array.fromBase64) {
    Uint8Array.fromBase64 = value => Uint8Array.from(atob(value), c => c.charCodeAt(0));
    t.after(() => { delete Uint8Array.fromBase64; });
  }
}

test('concurrent assets keep their own upload flags, image bytes and bitmap lifetimes', async t => {
  const loader = createTextureLoader(THREE);
  const closed = [];
  mockDecoder(t, async (blob, options) => ({
    type: blob.type, options, close() { closed.push(this); },
  }));
  const a = fixture(), b = structuredClone(a);
  delete a.textures[0].flipY;
  b.textures[0].flipY = false;
  b.images[0].url = 'data:image/jpeg;base64,AQ==';
  const [left, right] = await Promise.all([loader.parseAsync(a), loader.parseAsync(b)]);
  assert.deepEqual(left.material.map.image.options, {
    imageOrientation: 'flipY', premultiplyAlpha: 'none', colorSpaceConversion: 'none',
  });
  assert.equal(right.material.map.image.options.imageOrientation, 'from-image');
  assert.equal(right.material.map.image.type, 'image/jpeg');
  assert.equal(left.toJSON().images[0].url, a.images[0].url);
  assert.equal(right.toJSON().images[0].url, b.images[0].url);
  assert.equal(closed.length, 0);
  loader.dispose();
  loader.dispose();
  assert.equal(closed.length, 2);
  await assert.rejects(loader.parseAsync(a), /disposed/);
});

test('incompatible textures, malformed data and failed decodes use the original image loader', async t => {
  const loader = createTextureLoader(THREE);
  let attempts = 0;
  mockDecoder(t, async () => { attempts++; throw new Error('unsupported decoder'); });
  const fallback = {};
  loader.parseImagesAsync = async ([image]) => ({ [image.uuid]: new THREE.TextureSource(fallback) });
  for (const change of [
    a => { a.textures[0].premultiplyAlpha = true; },
    a => { a.textures[0].colorSpace = 'display-p3'; },
    a => { a.textures.push({ ...a.textures[0], uuid: 'other', flipY: false }); },
    a => { a.images[0].url = 'data:image/svg+xml;base64,AA=='; },
    a => { a.images[0].url = [a.images[0].url]; },
    a => { a.images[0].url = 'data:image/png;base64,!'; },
    () => {},
  ]) {
    const asset = fixture();
    change(asset);
    assert.equal((await loader.parseAsync(asset)).material.map.image, fallback);
  }
  assert.equal(attempts, 1);
  globalThis.createImageBitmap = undefined;
  assert.equal((await loader.parseAsync(fixture())).material.map.image, fallback);
  loader.dispose();
});

test('oversized bitmaps close and fall back to Three for canvas resizing', async t => {
  const loader = createTextureLoader(THREE, 1024);
  let closed = 0;
  mockDecoder(t, async () => ({ width: 512, height: 2048, close() { closed++; } }));
  const fallback = {};
  loader.parseImagesAsync = async ([image]) => ({ [image.uuid]: new THREE.TextureSource(fallback) });
  assert.equal((await loader.parseAsync(fixture())).material.map.image, fallback);
  assert.equal(closed, 1);
  loader.dispose();
  assert.equal(closed, 1);
});

test('rejected objects and decodes resolving after disposal release their bitmaps', async t => {
  const loader = createTextureLoader(THREE);
  let closed = 0;
  mockDecoder(t, async () => ({ close() { closed++; } }));
  const malformed = fixture();
  delete malformed.object;
  await assert.rejects(loader.parseAsync(malformed));
  assert.equal(closed, 1);
  const pending = loader.parseAsync(fixture());
  loader.dispose();
  await assert.rejects(pending, /cancelled/);
  assert.equal(closed, 2);
});

test('bitmap texture pixels match Three for both orientations and translucent sRGB images', {
  skip: !process.env.PLAYWRIGHT_MODULE, timeout: 60000,
}, async t => {
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_EXECUTABLE,
    args: ['--enable-unsafe-swiftshader', '--use-gl=angle', '--use-angle=swiftshader'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('http://fixture.test/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<body></body>' });
    const file = path === '/texture-loader.mjs' ? new URL('../preview' + path, import.meta.url) :
      new URL('.' + path, import.meta.resolve('three'));
    return route.fulfill({ contentType: 'text/javascript', body: await readFile(file) });
  });
  await page.goto('http://fixture.test/');
  const results = await page.evaluate(async () => {
    const THREE = await import('/three.module.js');
    const { createTextureLoader } = await import('/texture-loader.mjs');
    const stock = new THREE.ObjectLoader(), loader = createTextureLoader(THREE);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 8;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#e63946';
    ctx.fillRect(0, 0, 8, 4);
    ctx.fillStyle = '#2379e580';
    ctx.fillRect(0, 4, 8, 4);
    const renderer = new THREE.WebGLRenderer({ alpha: true });
    renderer.setSize(8, 8);
    const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
    camera.position.z = 1;
    const gl = renderer.getContext();
    function pixels(mesh) {
      renderer.render(mesh, camera);
      const data = new Uint8Array(8 * 8 * 4);
      gl.readPixels(0, 0, 8, 8, gl.RGBA, gl.UNSIGNED_BYTE, data);
      return data;
    }
    const results = [];
    for (const flipY of [true, false]) {
      const map = new THREE.Texture(canvas);
      map.flipY = flipY;
      map.colorSpace = THREE.SRGBColorSpace;
      const material = new THREE.MeshBasicMaterial({ map, transparent: true });
      const asset = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material).toJSON();
      const expected = pixels(await stock.parseAsync(asset));
      const mesh = await loader.parseAsync(asset);
      const actual = pixels(mesh);
      mesh.material.map.dispose();
      const restored = pixels(mesh);
      const diff = data => Math.max(...data.map((v, i) => Math.abs(v - expected[i])));
      const bitmap = mesh.material.map.image;
      results.push({ bitmap: bitmap instanceof ImageBitmap, diff: diff(actual), restored: diff(restored),
        distinct: actual[0] !== actual[8 * 7 * 4], image: bitmap });
    }
    loader.dispose();
    renderer.dispose();
    return results.map(({ image, ...result }) => ({ ...result, closed: image.width === 0 }));
  });
  for (const result of results) {
    assert.ok(result.bitmap && result.closed && result.distinct);
    assert.ok(result.diff <= 1 && result.restored <= 1, JSON.stringify(result));
  }
});
