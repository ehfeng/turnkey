import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {build} from 'vite';
import {sampleApartment} from '../hosted/public-model.mjs';
import {createAppAssets} from '../hosted/worker-app-assets.mjs';
import {reviewNavigationStyles} from '../preview/review-navigation-styles.mjs';
import {keyboardHintStyles} from '../preview/keyboard-hint-styles.mjs';
import {brandFonts, checkBrandHeader, checkTypography} from './fixtures/brand.mjs';
import {homeApp, origin} from './fixtures/home-app.mjs';

const demoPath = '/demo/apartment';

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
  add('sample-apartment.json', Buffer.from(JSON.stringify(sampleApartment())));
  add('review-navigation.css', Buffer.from(reviewNavigationStyles + keyboardHintStyles));
  for (const file of ['public.css','public-guide.css','living-room.jpg','living-room-b.jpg'])
    add(file, await readFile(root+file));
  for (const file of ['brand.css',...brandFonts.map(name=>'brand/'+name),'brand/lockup.svg','brand/mark.svg','brand/icon-light.svg','brand/icon-dark.svg','brand/favicon.ico','brand/apple-touch-icon.png'])
    add(file, await readFile(root+'../preview/'+file));
  const {env, request} = homeApp(t);
  env.APP_ASSETS = createAppAssets(assets);
  env.PUBLIC_POLICIES = {approved:true, operator:'Example Studio', contact:'hello@studio.example',
    support:'support@studio.example',
    effectiveDate:'2026-10-01', retention:'Example retention rules.', terms:'Example service terms.'};
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE, args:['--enable-unsafe-swiftshader']});
  t.after(() => browser.close());
  const page = await browser.newPage({reducedMotion:'reduce',viewport:{width:1100,height:820}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin!==origin || route.request().method()!=='GET' || ![demoPath,'/docs/mcp','/docs/privacy','/docs/terms'].includes(url.pathname) && !assets[url.pathname]) {
      errors.push(url.href);
      return route.abort();
    }
    const response = await request(url);
    await route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),
      body:Buffer.from(await response.arrayBuffer())});
  });

  await page.goto(origin+demoPath);
  await checkBrandHeader(page);
  await checkTypography(page,{'h1':'Barlow Semi Condensed', '.intro p':'Barlow', '.layout-heading':'IBM Plex Mono'});
  // Some browsers propagate a dark system preference to embedded SVGs even
  // when the page keeps its light background.
  await page.emulateMedia({colorScheme:'dark'});
  await page.locator('header .wordmark img').evaluate(img => img.style.colorScheme = 'dark');
  await checkBrandHeader(page);
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor), 'rgb(243, 237, 225)');
  assert.equal(await page.locator('#google-login').evaluate(node => getComputedStyle(node).backgroundColor),'rgb(179, 68, 32)');
  const demo = page.locator('#demo');
  const button = name => demo.getByRole('button',{name,exact:true});
  const treehouse = demo.getByRole('figure',{name:/treehouse/i});
  const canvas = treehouse.locator('canvas');
  async function checkViewer(minimumFraction) {
    await demo.locator('.scene img').waitFor({state:'hidden'});
    await canvas.waitFor({state:'visible'});
    const {width} = page.viewportSize();
    const bounds = await canvas.boundingBox();
    assert.ok(bounds.width >= width * minimumFraction, 'Viewer width at '+width+'px');
    assert.ok(bounds.width <= (await demo.boundingBox()).width, 'Canvas fits the frame at '+width+'px');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth),width);
    assert.equal(await button('3D').getAttribute('aria-pressed'),'true');
  }
  await checkViewer(.5);
  const dimensions = demo.locator('.dimensions');
  const exterior = ['10120 mm','6520 mm'];
  assert.ok((await dimensions.locator('text:visible').allTextContents()).includes(exterior[0]));
  const keyPlans = demo.locator('[data-layout] .key-plan');
  assert.equal(await keyPlans.count(),2);
  assert.notEqual(await keyPlans.first().innerHTML(),await keyPlans.last().innerHTML());
  const scrollsPage = () => canvas.evaluate(node =>
    node.dispatchEvent(new WheelEvent('wheel',{deltaY:40,bubbles:true,cancelable:true})));
  assert.equal(await scrollsPage(),true,'The page can scroll past an inactive demo');
  const floor = demo.getByLabel('Floor',{exact:true});
  const outside = page.locator('#google-login');
  assert.equal(await floor.inputValue(),'');
  assert.deepEqual(await floor.locator('option').evaluateAll(options => options.map(option => [option.value, option.textContent])),
    [['', 'Whole treehouse'], ['main', 'Living floor'], ['upper', 'Loft'], ['roof', 'Lookout deck']]);
  const openingCanvas = await canvas.boundingBox();
  // The lookout deck is visible above the living room in the demo's opening pose.
  await canvas.click({position:{x:openingCanvas.width*.57,y:openingCanvas.height*.34}});
  await demo.locator('[data-review-scope="level/roof"]').waitFor();
  assert.equal(await floor.inputValue(),'roof');
  await button('Up to Whole treehouse').click();
  await dimensions.waitFor({state:'visible'});
  // Read the drawing buffer so a keyboard focus ring cannot count as a change.
  const pixels = () => canvas.evaluate(node => node.toDataURL());
  const canvasHandle = await canvas.elementHandle();
  const waitForDrawingChange = before => page.waitForFunction(([node, before]) => node.toDataURL() !== before,
    [canvasHandle, before]);
  const initial = await pixels();
  const comparison = demo.getByRole('group',{name:'Furniture layout'});
  const moveSofa = comparison.getByRole('button',{name:'Move the sofa',exact:true});
  await outside.focus();
  await page.keyboard.press('Tab');
  assert.equal(await comparison.evaluate(node => node.contains(document.activeElement)),false);
  await moveSofa.press('Space');
  assert.ok(await button('Put it back').isVisible());
  assert.equal(await button('Layout B').getAttribute('aria-pressed'),'true');
  await waitForDrawingChange(initial);
  await canvas.focus();
  const focused = await pixels();
  await canvas.press('Shift+ArrowLeft');
  assert.ok(focused === await pixels());
  const orbitHint = demo.locator('[data-tk-shortcut="dollhouse.orbit"]');
  assert.ok(await orbitHint.isVisible(),'an ignored key leaves the orbit hint in place');
  const opening = await dimensions.locator('g').first().getAttribute('transform');
  await canvas.press('ArrowLeft');
  assert.ok(await orbitHint.isHidden());
  assert.notEqual(await dimensions.locator('g').first().getAttribute('transform'),opening);
  const rotated = await pixels();
  assert.ok(focused !== rotated);
  await canvas.press('ArrowUp');
  assert.ok(rotated !== await pixels());
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await page.getByRole('tooltip').filter({hasText:'Orbit'}).waitFor({timeout:5000});
  assert.equal(await scrollsPage(),false,'Zoom is available after focusing the canvas');

  for (const levelId of ['upper', 'roof', 'main']) {
    const before = await pixels();
    await floor.selectOption(levelId);
    await waitForDrawingChange(before);
    await dimensions.waitFor({state:'hidden'});
    await button('Plan').press('Enter');
    const selectedPlan = demo.locator('svg[data-level-id]');
    assert.deepEqual(await selectedPlan.evaluateAll(sheets => sheets.map(sheet => sheet.dataset.levelId)),[levelId]);
    assert.ok(await selectedPlan.locator('polygon[data-room]').count(), levelId+' has a floor outline');
    await button('3D').press('Enter');
  }
  await floor.selectOption('');
  await dimensions.waitFor({state:'visible'});
  await floor.selectOption('roof');
  await button('Plan').press('Enter');
  await button('Put it back').press('Enter');
  const plan = demo.getByRole('img',{name:'Plan of Living floor'});
  await plan.waitFor();
  assert.equal(await floor.inputValue(),'main','Comparing from the deck brings the sofa back into view');
  const sofa = plan.locator('[data-instance-id="sofa"]');
  const original = await sofa.getAttribute('points');
  await button('Layout B').press('Space');
  assert.notEqual(await sofa.getAttribute('points'),original);
  assert.equal(await dimensions.isVisible(), false);
  assert.deepEqual(await plan.locator('.tk-dimensions text').allTextContents(),exterior);
  await button('Layout A').press('Space');
  assert.ok(await moveSofa.isVisible());
  assert.equal(await sofa.getAttribute('points'),original);
  await button('Measure distance').click();
  assert.equal(await plan.locator('[aria-keyshortcuts="Enter"]').count(),0,'Enter cannot interrupt a measurement');
  await plan.click({position:{x:75,y:100}});
  await plan.click({position:{x:170,y:100}});
  assert.match(await demo.locator('.tk-review-reading').innerText(),/^Distance /);
  await page.keyboard.press('Escape');
  assert.equal(await button('Measure distance').getAttribute('aria-pressed'),'false');
  assert.ok(await plan.locator('[aria-keyshortcuts="Enter"]').count()>0);
  await floor.selectOption('main');
  await demo.getByLabel('Room',{exact:true}).selectOption('living');
  async function walkFromPlan() {
    await button('Walk through').click();
    // Choose open floor between the coffee table and hearth in model coordinates.
    const spot = await plan.evaluate(svg => {
      const point = new DOMPoint(8100,-1300).matrixTransform(svg.getScreenCTM());
      return [point.x,point.y];
    });
    await page.mouse.click(...spot);
    await button('Exit walkthrough').waitFor();
  }
  await walkFromPlan();
  await canvas.focus();
  const moveHint = demo.locator('[data-tk-shortcut="walk.move"]');
  assert.ok(await moveHint.isVisible());
  const beforeStep = await pixels();
  await canvas.press('w');
  // Walking schedules a frame. Keyup can arrive before that frame is drawn.
  await waitForDrawingChange(beforeStep);
  assert.ok(beforeStep !== await pixels(), 'Walking moves the camera in the furnished demo');
  assert.ok(await moveHint.isHidden());
  assert.ok(await demo.locator('[data-tk-shortcut="walk.strafe"]').isVisible());
  assert.ok(await demo.locator('[data-tk-shortcut="walk.turn"]').isVisible());
  await outside.press('Escape');
  assert.ok(await button('Exit walkthrough').isVisible(), 'Escape on a page link leaves the walkthrough alone');
  await button('Exit walkthrough').click();
  await plan.waitFor();
  assert.equal(await canvas.getAttribute('aria-keyshortcuts'),'ArrowLeft ArrowRight ArrowUp ArrowDown');
  await walkFromPlan();
  await button('Measure distance').click();
  assert.equal(await button('Exit walkthrough').isVisible(),false,'Measuring returns to the floor overview');
  const {width,height} = await canvas.boundingBox();
  await canvas.click({position:{x:width/2,y:height/2}});
  await canvas.click({position:{x:width/2+15,y:height/2}});
  assert.match(await demo.locator('.tk-review-reading').innerText(),/^Distance /);
  await page.keyboard.press('Escape');
  assert.equal(await button('Measure distance').getAttribute('aria-pressed'),'false');
  await demo.getByLabel('Room',{exact:true}).selectOption('living');
  await button('3D').click();
  await demo.locator('[data-review-scope="room/living"][data-review-view="3d"]').waitFor();
  await button('Fit view').click();

  await page.setViewportSize({width:390,height:844});
  await checkViewer(.88);
  await button('Show hints').press('Enter');
  await canvas.focus();
  await orbitHint.waitFor({timeout:5000});
  const hintBounds = await orbitHint.boundingBox();
  const viewportBounds = await canvas.boundingBox();
  const toolbarBounds = await demo.locator('.tk-review-tools').boundingBox();
  assert.ok(hintBounds.x >= viewportBounds.x && hintBounds.x + hintBounds.width <= viewportBounds.x + viewportBounds.width);
  assert.ok(hintBounds.y + hintBounds.height <= toolbarBounds.y, 'The orbit hint clears the mobile toolbar');
  await button('Measure distance').press('Enter');
  await page.keyboard.press('Escape');
  assert.equal(await button('Measure distance').getAttribute('aria-pressed'),'false','Escape works after the toolbar redraws');
  await button('Plan').click();
  const sheet = await plan.boundingBox();
  const tools = await demo.locator('.tk-review-tools').boundingBox();
  assert.ok(sheet.y + sheet.height <= tools.y, 'The mobile toolbar clears the plan');
  await demo.getByLabel('Wall elevation').selectOption({index:1});
  for (const width of [390,320,604]) {
    await page.setViewportSize({width,height:844});
    assert.ok(await demo.evaluate(node => node.scrollWidth <= node.clientWidth), 'The wall form fits at '+width+'px');
    const nav = await demo.getByRole('navigation').boundingBox();
    const wall = await demo.getByRole('img',{name:/Inside elevation/}).boundingBox();
    assert.ok(nav.y + nav.height <= wall.y, 'Wall selector clears the drawing at '+width+'px');
    const dimensions = await demo.locator('.tk-review-reading').boundingBox();
    const fit = await button('Fit view').boundingBox();
    assert.ok(dimensions.y + dimensions.height <= fit.y, 'Wall measurements clear Fit view at '+width+'px');
  }
  await outside.press('Escape');
  assert.ok(await demo.getByRole('button',{name:'Copy wall reference'}).isVisible());
  await button('Fit view').press('Escape');
  await plan.waitFor();
  await canvas.evaluate(node => node.dispatchEvent(new Event('webglcontextlost')));
  await button('Layout B').click();
  assert.equal(await demo.locator('img').evaluate(img => !img.hidden && img.src.endsWith('living-room-b.jpg')),true);
  await page.setViewportSize({width:320,height:660});
  await page.addInitScript(() => Object.defineProperty(window,'WebGL2RenderingContext',{value:undefined}));
  await page.reload();
  await moveSofa.click();
  assert.equal(await page.locator('#demo img').getAttribute('src'), '/app/living-room-b.jpg');
  assert.equal(await canvas.isVisible(), false);
  await checkBrandHeader(page);

  // A stacked drawing can be taller than the screen. The focused layout
  // should remain visible even when the demo is using its backup stills.
  await page.setViewportSize({width:700,height:420});
  await button('Put it back').press('Enter');
  assert.ok(await moveSofa.isVisible());
  assert.ok(await button('Layout A').evaluate(node=>{
    const box=node.getBoundingClientRect();
    return node===document.activeElement && box.top>=0 && box.bottom<=innerHeight+1;
  }), 'The demo reveals the focused option on short screens');
  await page.setViewportSize({width:320,height:660});
  await page.locator('header').getByText('MCP guide').click();
  await checkBrandHeader(page);
  await checkTypography(page,{'h1':'Barlow Semi Condensed','.guide-intro':'Barlow','.guide-server code':'IBM Plex Mono'});
  const setup = page.locator('#chatgpt + p');
  assert.equal(await setup.getByRole('link', {name:'Plugins'}).getAttribute('href'), 'https://chatgpt.com/plugins');
  assert.match(await setup.textContent(), /Turnkey.*install it.*custom connection stays separate/);
  assert.match(await page.locator('#chatgpt + p + p').textContent(), /Add custom MCP server/);
  await page.evaluate(() => Object.defineProperty(navigator,'clipboard',{value:{
    writeText:async text => { window.copied = text; },
  }}));
  await page.getByRole('button',{name:'Copy URL'}).click();
  assert.equal(await page.evaluate(() => window.copied), origin+'/mcp');
  await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw Error('blocked'); }; });
  await page.locator('[data-copy="first-prompt"]').click();
  assert.equal(await page.evaluate(() => getSelection().toString()), await page.locator('#first-prompt').textContent());
  await page.getByRole('link',{name:'Support',exact:true}).press('Enter');
  assert.equal(new URL(page.url()).hash,'#support');
  assert.ok(await page.locator('#support a[href="mailto:support@studio.example"]').isVisible());
  assert.ok(await page.locator('#support a[href="mailto:hello@studio.example"]').isVisible());
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  for (const [link, heading] of [['Privacy','Privacy policy'],['Terms','Terms of use']]) {
    await page.locator('footer').getByRole('link',{name:link}).press('Enter');
    await page.getByRole('heading',{name:heading,level:1}).waitFor();
    await checkBrandHeader(page);
    await page.locator('nav[aria-label="On this page"] a').last().press('Enter');
    assert.ok(await page.locator('a[href="mailto:hello@studio.example"]').isVisible());
  }
  assert.deepEqual(errors, []);
});
