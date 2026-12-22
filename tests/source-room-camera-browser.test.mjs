import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {BoxGeometry, Mesh, MeshBasicMaterial} from 'three';
import {sourcePreviewOutput} from '../server/authoring-output.mjs';
import {captureSourceStill} from '../server/authoring-still.mjs';

function galleryPreview(draftRoomId) {
  // Opposite faces of a two-sided exhibit are red and blue. Keep it off the
  // origin to catch rotations around the world instead of the camera target.
  const panel = new Mesh(new BoxGeometry(2, 2, .1),
    ['white','white','white','white','red','blue'].map(color => new MeshBasicMaterial({color})));
  panel.position.set(4, 1, -2);
  panel.updateMatrix();
  const bytes = Buffer.from(JSON.stringify(panel.toJSON()));
  const assetRevision = createHash('sha256').update(bytes).digest('hex');
  const state = {
    model: {schemaVersion:1, levels:[{id:'upper',name:'Upper',elevationMm:0}],
      rooms:[{id:'gallery',name:'Gallery',levelId:'upper',polygonMm:[[2000,0],[6000,0],[6000,4000],[2000,4000]]}],
      walls:[], openings:[], meshes:[{id:'exhibit',roomId:'gallery',assetRevision,editableParameters:[]}]},
    design: {schemaVersion:1,geometryRevision:'fixture',instances:[]},
  };
  return sourcePreviewOutput({state,draftRoomId,blobs:new Map([[assetRevision,bytes]])});
}

test('the room JPEG shows the same opposite side as its viewer URL', {
  skip: !process.env.TURNKEY_SOURCE_BROWSER,
}, async () => {
  const {decodeJpg} = await import('image-in-browser');
  const {files} = await galleryPreview();
  const still = await captureSourceStill(files,'gallery',180);
  const image = decodeJpg({data:Buffer.from(still.data,'base64')});
  assert.deepEqual([image.width,image.height],[640,480]);
  const {r,g,b} = image.getPixel(320,240);
  assert.ok(b > 220 && r < 30 && g < 30,'the blue side is visible in the captured JPEG');
});

test('a room preview can show the other side of retained geometry without dragging', {
  skip: !process.env.PLAYWRIGHT_MODULE,
}, async t => {
  const {files} = await galleryPreview();
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,
    args:['--enable-unsafe-swiftshader','--use-gl=angle','--use-angle=swiftshader']});
  t.after(() => browser.close());
  const page = await browser.newPage({viewport:{width:800,height:600}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const origin = 'https://preview.test';
  await page.route(origin+'/**', route => {
    const path = new URL(route.request().url()).pathname.slice(1);
    if (!files.has(path)) return route.fulfill({status:404});
    const type = {'index.html':'text/html','viewer.js':'text/javascript','viewer.css':'text/css'}[path];
    return route.fulfill({contentType:type ?? 'application/json',body:files.get(path),
      headers:{'Content-Security-Policy':"default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src data: blob:"}});
  });
  async function open(extra = '') {
    await page.goto(origin+'/index.html?scope=room%2Fgallery'+extra);
    await page.locator('#status').waitFor({state:'hidden'});
  }
  const color = () => page.locator('canvas').evaluate(canvas => {
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.drawImage(canvas,canvas.width/2,canvas.height/2,1,1,0,0,1,1);
    return [...ctx.getImageData(0,0,1,1).data].slice(0,3);
  });
  const red = [255,0,0], blue = [0,0,255];
  const button = name => page.getByRole('button',{name});
  await open();
  assert.deepEqual(await color(), red);
  await page.mouse.move(220,300);
  await page.mouse.down();
  await page.mouse.move(520,300,{steps:5});
  await page.mouse.up();
  assert.deepEqual(await color(), blue, 'pointer drag still orbits the room');
  assert.ok(await button('Opposite side').isVisible());
  await button('Opposite side').click();
  assert.deepEqual(await color(), red);
  await button('Rotate right').press('Enter');
  await button('Rotate right').press('Enter');
  assert.deepEqual(await color(), blue);
  await button('Rotate left').click();
  await button('Rotate left').click();
  assert.deepEqual(await color(), red);
  await page.setViewportSize({width:360,height:700});
  await open('&orbitDeg=180');
  assert.deepEqual(await color(), blue);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await button('Fit view').click();
  assert.deepEqual(await color(), red);
  await open('&orbitDeg=invalid');
  assert.deepEqual(await color(), red);
  for (const [mode,expected] of [['compareCamera=1',red],['still=1',blue]]) {
    await open('&orbitDeg=180&'+mode);
    assert.deepEqual(await color(), expected);
    assert.equal(await button('Opposite side').count(), 0);
  }
  // Revision views must also be styled when CSP disallows injected styles.
  await open('&revision=fixture&view=plan');
  assert.equal(await page.title(),'Design preview · turnkey.place');
  const icon=()=>page.evaluate(async()=>{
    const source=[...document.querySelectorAll('link[rel=icon][type="image/svg+xml"]')].find(link=>matchMedia(link.media).matches);
    const image=new Image();
    image.src=source.href;
    await image.decode();
    return image.src;
  });
  const light=await icon();
  await page.emulateMedia({colorScheme:'dark'});
  const dark=await icon();
  assert.ok(light.startsWith('data:image/')&&dark.startsWith('data:image/')&&light!==dark);
  assert.equal(await page.locator('.tk-review-sheets').evaluate(node=>getComputedStyle(node).backgroundColor),'rgb(243, 237, 225)');
  assert.equal(await button('Plan').evaluate(node=>getComputedStyle(node).backgroundColor),'rgb(179, 68, 32)');
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  const draft=await galleryPreview('gallery');
  for(const [key,value] of draft.files) files.set(key,value);
  await page.goto(origin+'/index.html?revision=unavailable&scope=house&orbitDeg=180',{waitUntil:'commit'});
  await page.waitForURL(url=>url.searchParams.get('scope')==='room/gallery' && !url.searchParams.has('revision'));
  await page.locator('#status').waitFor({state:'hidden'});
  assert.deepEqual(await color(),blue);
  assert.ok(await page.getByText('Room draft').isVisible());
  assert.deepEqual(errors, []);
});
