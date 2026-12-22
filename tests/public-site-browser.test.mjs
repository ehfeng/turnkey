import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {build} from 'vite';
import {createAppAssets} from '../hosted/worker-app-assets.mjs';
import {checkBrandHeader} from './fixtures/brand.mjs';
import {homeApp, origin} from './fixtures/home-app.mjs';

test('the public demo and MCP guide work without accessing a project', {
  skip:!process.env.PLAYWRIGHT_MODULE, timeout:120000,
}, async t => {
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE);
  const root = fileURLToPath(new URL('../hosted/', import.meta.url));
  const [bundle] = await build({root, configFile:false, envDir:false, publicDir:false, logLevel:'silent',
    build:{write:false, lib:{entry:root+'public.mjs', formats:['es'], fileName:()=>'public.js'}}});
  const assets = {};
  function add(name, bytes) {
    assets['/app/'+name] = {body:bytes.toString('base64'), size:bytes.length, etag:'test'};
  }
  for (const chunk of bundle.output) add(chunk.fileName, Buffer.from(chunk.code));
  for (const file of ['public.css','public-guide.css','living-room.jpg','living-room-b.jpg'])
    add(file, await readFile(root+file));
  for (const file of ['brand.css','brand/lockup.svg','brand/mark.svg','brand/icon-light.svg','brand/icon-dark.svg','brand/favicon.ico','brand/apple-touch-icon.png'])
    add(file, await readFile(root+'../preview/'+file));
  const {env, request} = homeApp(t);
  env.APP_ASSETS = createAppAssets(assets);
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE, args:['--enable-unsafe-swiftshader']});
  t.after(() => browser.close());
  const page = await browser.newPage({reducedMotion:'reduce',viewport:{width:1100,height:820}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin!==origin || !['/','/docs/mcp'].includes(url.pathname) && !url.pathname.startsWith('/app/')) {
      errors.push(url.href);
      return route.abort();
    }
    const response = await request(url);
    await route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),
      body:Buffer.from(await response.arrayBuffer())});
  });

  await page.goto(origin);
  await checkBrandHeader(page);
  // Some browsers propagate a dark system preference to embedded SVGs even
  // when the page keeps its light background.
  await page.emulateMedia({colorScheme:'dark'});
  await page.locator('header .wordmark img').evaluate(img => img.style.colorScheme = 'dark');
  await checkBrandHeader(page);
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor), 'rgb(243, 237, 225)');
  assert.equal(await page.locator('#google-login').evaluate(node => getComputedStyle(node).backgroundColor),'rgb(179, 68, 32)');
  const canvas = page.locator('#demo canvas');
  await canvas.waitFor({state:'visible'});
  const initial = await canvas.screenshot();
  await page.getByText('Try the demo').click();
  assert.equal(await page.getByRole('button',{name:'Layout B'}).getAttribute('aria-pressed'), 'true');
  const alternate = await canvas.screenshot();
  assert.ok(!initial.equals(alternate));
  await page.getByRole('button',{name:'Plan',exact:true}).click();
  assert.ok(!alternate.equals(await canvas.screenshot()));
  await page.getByRole('button',{name:'Reset view'}).click();
  assert.equal(await page.getByRole('button',{name:'3D'}).getAttribute('aria-pressed'), 'true');
  await canvas.focus();
  const reset = await canvas.screenshot();
  await canvas.press('ArrowLeft');
  assert.ok(!reset.equals(await canvas.screenshot()));

  await page.setViewportSize({width:320,height:660});
  await page.addInitScript(() => Object.defineProperty(window,'WebGL2RenderingContext',{value:undefined}));
  await page.reload();
  await page.getByRole('button',{name:'Layout B'}).click();
  assert.equal(await page.locator('#demo img').getAttribute('src'), '/app/living-room-b.jpg');
  assert.equal(await canvas.isVisible(), false);
  await checkBrandHeader(page, true);

  await page.locator('header').getByText('MCP guide').click();
  await checkBrandHeader(page, true);
  await page.evaluate(() => Object.defineProperty(navigator,'clipboard',{value:{
    writeText:async text => { window.copied = text; },
  }}));
  await page.getByRole('button',{name:'Copy URL'}).click();
  assert.equal(await page.evaluate(() => window.copied), origin+'/mcp');
  await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw Error('blocked'); }; });
  await page.locator('[data-copy="first-prompt"]').click();
  assert.equal(await page.evaluate(() => getSelection().toString()), await page.locator('#first-prompt').textContent());
  assert.deepEqual(errors, []);
});
