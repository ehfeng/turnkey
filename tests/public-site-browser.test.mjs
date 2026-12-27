import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {build} from 'vite';
import {sampleApartment} from '../hosted/public-model.mjs';
import {createAppAssets} from '../hosted/worker-app-assets.mjs';
import {reviewNavigationStyles} from '../preview/review-navigation-styles.mjs';
import {keyboardHintStyles} from '../preview/keyboard-hint-styles.mjs';
import {validateToolArguments} from '../server/project-api.mjs';
import {brandFonts, checkBrandHeader, checkTypography} from './fixtures/brand.mjs';
import {connectRpc, homeApp, origin} from './fixtures/home-app.mjs';

const demoPath = '/demo/apartment';
const projectPath = '/projects/mallorn-house';

async function buildAppAssets() {
  const root = fileURLToPath(new URL('../hosted/', import.meta.url));
  const [bundle] = await build({root, configFile:false, envDir:false, publicDir:false, logLevel:'silent',
    build:{write:false, lib:{entry:{public:root+'public.mjs',onboarding:root+'onboarding.mjs','house-review':root+'browser.mjs'},
      formats:['es'], fileName:(_,name)=>name+'.js'}}});
  const assets = {};
  function add(name, bytes) {
    assets['/app/'+name] = {body:bytes.toString('base64'), size:bytes.length, etag:'test'};
  }
  for (const chunk of bundle.output) add(chunk.fileName, Buffer.from(chunk.code));
  add('sample-apartment.json', Buffer.from(JSON.stringify(sampleApartment())));
  add('review-navigation.css', Buffer.from(reviewNavigationStyles + keyboardHintStyles));
  add('house.css', await readFile(root+'browser.css'));
  for (const file of ['public.css','public-guide.css','living-room.jpg','living-room-b.jpg','private-view.js'])
    add(file, await readFile(root+file));
  for (const file of ['brand.css',...brandFonts.map(name=>'brand/'+name),'brand/lockup.svg','brand/mark.svg','brand/icon-light.svg','brand/icon-dark.svg','brand/favicon.ico','brand/apple-touch-icon.png'])
    add(file, await readFile(root+'../preview/'+file));
  return assets;
}

let appAssets;
test('the demo, Mallorn House project and MCP guide work without accessing a private home', {
  skip:!process.env.PLAYWRIGHT_MODULE, timeout:120000,
}, async t => {
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE);
  const assets = appAssets ??= await buildAppAssets();
  const {env, request} = homeApp(t);
  env.APP_ASSETS = createAppAssets(assets);
  env.PUBLIC_POLICIES = {approved:true, operator:'Example Studio', contact:'hello@studio.example',
    support:'support@studio.example',
    effectiveDate:'2026-10-01', retention:'Example retention rules.', terms:'Example service terms.'};
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE, args:['--enable-unsafe-swiftshader']});
  t.after(() => browser.close());
  const context = await browser.newContext({reducedMotion:'reduce',viewport:{width:1100,height:820}});
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin!==origin || route.request().method()!=='GET' || ![demoPath,projectPath,'/docs/mcp','/docs/privacy','/docs/terms'].includes(url.pathname) && !assets[url.pathname]) {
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
  const button = name => page.getByRole('button',{name,exact:true});
  const house = demo.getByRole('figure',{name:'Interactive Mallorn House demo',exact:true});
  assert.ok(await house.getByText('Mallorn House',{exact:true}).isVisible());
  const canvas = page.locator('canvas');
  const projectLink = demo.getByRole('link',{name:'Open project for Mallorn House'});
  const fullTools = demo.getByRole('button',{name:/^(Measure distance|Fit view)$/,includeHidden:true});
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
  assert.equal(await fullTools.count(),0);
  assert.equal(await projectLink.evaluate(link=>link.href),origin+projectPath);
  assert.ok(await projectLink.isVisible());
  const dimensions = demo.locator('.dimensions');
  const exterior = ['11034.4 mm','11824.2 mm'];
  assert.deepEqual((await dimensions.locator('text').allTextContents()).slice(0,2),exterior);
  const drawnDimensions = await dimensions.evaluate(svg => {
    const sheet = svg.getBoundingClientRect();
    return [...svg.querySelectorAll('text')].filter(label => {
      const box = label.getBoundingClientRect();
      return getComputedStyle(label).visibility==='visible' &&
        box.left >= sheet.left && box.top >= sheet.top && box.right <= sheet.right && box.bottom <= sheet.bottom;
    }).map(label => label.textContent);
  });
  assert.deepEqual(drawnDimensions,exterior,'Both opening dimensions fit on the drawing sheet');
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
    [['', 'Whole house'], ['main', 'Living floor'], ['upper', 'Loft'], ['roof', 'Lookout deck']]);
  const openingCanvas = await canvas.boundingBox();
  // The lookout deck is visible above the living room in the demo's opening pose.
  await canvas.click({position:{x:openingCanvas.width*.5,y:openingCanvas.height*.44}});
  await demo.locator('[data-review-scope="level/roof"]').waitFor();
  assert.equal(await floor.inputValue(),'roof');
  await button('Up to Whole house').click();
  await dimensions.waitFor({state:'visible'});
  // Read the drawing buffer so a keyboard focus ring cannot count as a change.
  const pixels = () => canvas.evaluate(node => node.toDataURL());
  const canvasHandle = await canvas.elementHandle();
  const waitForDrawingChange = before => page.waitForFunction(([node, before]) => node.toDataURL() !== before,
    [canvasHandle, before]);
  const initial = await pixels();
  const comparison = demo.getByRole('group',{name:'Furniture layout'});
  const makeRoom = comparison.getByRole('button',{name:'Make room for the Fellowship',exact:true});
  await outside.focus();
  await page.keyboard.press('Tab');
  assert.equal(await comparison.evaluate(node => node.contains(document.activeElement)),false);
  await makeRoom.press('Space');
  assert.ok(await button('Bring back the sofa').isVisible());
  assert.match(await house.locator('.sr-only[role="status"]').textContent(),/Eight chairs/);
  assert.equal(await button('Table for eight').getAttribute('aria-pressed'),'true');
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
  await button('Bring back the sofa').press('Enter');
  const plan = page.getByRole('img',{name:'Plan of Living floor'});
  await plan.waitFor();
  assert.equal(await fullTools.count(),0);
  assert.equal(await floor.inputValue(),'main','Comparing from the deck brings the sofa back into view');
  const sofa = plan.locator('[data-instance-id="sofa"]');
  const original = await sofa.getAttribute('points');
  await button('Table for eight').press('Space');
  assert.equal(await sofa.count(),0);
  const feastChairs = plan.locator('[data-instance-id^="feast-chair-"]');
  assert.equal(await feastChairs.count(),8);
  const feastTable = plan.locator('[data-instance-id="feast-table"]');
  assert.ok(await feastTable.evaluate(table=>table.points.length>4),'The round tabletop follows its curved outline');
  assert.equal(await dimensions.isVisible(), false);
  assert.deepEqual(await plan.locator('.tk-dimensions text').allTextContents(),exterior);
  await button('Fireside').press('Space');
  assert.ok(await makeRoom.isVisible());
  assert.equal(await sofa.getAttribute('points'),original);
  assert.equal(await feastChairs.count(),0);
  async function clickPlanAt(xMm,yMm) {
    const point = await plan.evaluate((svg,[x,y]) => {
      const p = new DOMPoint(x,-y).matrixTransform(svg.getScreenCTM());
      return [p.x,p.y];
    },[xMm,yMm]);
    await page.mouse.click(...point);
  }
  await demo.getByLabel('Room',{exact:true}).selectOption('living');
  async function walkFromPlan() {
    await button('Walk through').click();
    await clickPlanAt(4675,-2800);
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
  assert.equal(new URL(page.url()).hash,'','The embedded demo leaves the page URL alone');
  assert.ok(await moveHint.isHidden());
  assert.ok(await demo.locator('[data-tk-shortcut="walk.strafe"]').isVisible());
  assert.ok(await demo.locator('[data-tk-shortcut="walk.turn"]').isVisible());
  await outside.press('Escape');
  assert.ok(await button('Exit walkthrough').isVisible(), 'Escape on a page link leaves the walkthrough alone');
  await button('Exit walkthrough').click();
  await plan.waitFor();
  assert.equal(await canvas.getAttribute('aria-keyshortcuts'),'ArrowLeft ArrowRight ArrowUp ArrowDown');
  await button('3D').click();
  await demo.locator('[data-review-scope="room/living"][data-review-view="3d"]').waitFor();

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
    const link = await projectLink.boundingBox();
    assert.ok(dimensions.y + dimensions.height <= link.y, 'Wall measurements clear the project link at '+width+'px');
  }
  await outside.press('Escape');
  assert.ok(await demo.getByRole('button',{name:'Copy wall reference'}).isVisible());
  assert.equal(await fullTools.count(),0);
  await button('Copy wall reference').press('Escape');
  await plan.waitFor();

  // Follow the same link a visitor can copy. The full viewer restores the
  // selected layout and drawing and owns the measurement and framing tools.
  await demo.getByLabel('Room',{exact:true}).selectOption('');
  await button('Table for eight').click();
  await projectLink.press('Enter');
  await page.getByRole('heading',{name:'Mallorn House',level:1}).waitFor();
  await plan.waitFor();
  const project = page.locator('#review-stage');
  const url = new URL(page.url());
  assert.equal(url.pathname,projectPath);
  assert.deepEqual(Object.fromEntries(url.searchParams),{layout:'table-for-eight',scope:'level/main',view:'plan'});
  assert.equal(await project.getByLabel('Floor',{exact:true}).inputValue(),'main');
  const projectNav = await project.getByRole('navigation').boundingBox();
  const planTitle = await project.getByRole('heading',{name:'Living floor'}).boundingBox();
  assert.ok(projectNav.y + projectNav.height <= planTitle.y, 'Wrapped navigation clears the plan title');
  assert.equal(await button('Table for eight').getAttribute('aria-pressed'),'true');
  assert.equal(await feastChairs.count(),8);
  const copy = page.getByRole('link',{name:'Make a copy'});
  assert.equal(await copy.evaluate(a=>a.href),origin+'/new?template=mallorn-house&layout=table-for-eight');
  await button('Fireside').press('Space');
  assert.equal(await copy.evaluate(a=>a.href),origin+'/new?template=mallorn-house&layout=fireside');
  assert.equal(await sofa.getAttribute('points'),original);
  assert.ok(!new URL(page.url()).searchParams.has('layout'));
  await button('Measure distance').click();
  assert.equal(await plan.locator('[aria-keyshortcuts="Enter"]').count(),0,'Enter cannot interrupt a measurement');
  await clickPlanAt(4675,-2800);
  await clickPlanAt(4675,-1800);
  assert.match(await project.locator('.tk-review-reading').innerText(),/^Distance /);
  await page.keyboard.press('Escape');
  assert.equal(await button('Measure distance').getAttribute('aria-pressed'),'false');
  assert.ok(await plan.locator('[aria-keyshortcuts="Enter"]').count()>0);
  await page.setViewportSize({width:1100,height:820});
  await project.getByLabel('Room',{exact:true}).selectOption('living');
  await walkFromPlan();
  await button('Measure distance').click();
  assert.equal(await button('Exit walkthrough').isVisible(),false,'Measuring returns to the floor overview');
  const {width,height} = await canvas.boundingBox();
  // Measure the near arc of the living platform, outside the trunk opening.
  await canvas.click({position:{x:width*.35,y:height*.62}});
  await canvas.click({position:{x:width*.44,y:height*.62}});
  assert.match(await project.locator('.tk-review-reading').innerText(),/^Distance /);
  await page.keyboard.press('Escape');
  assert.equal(await button('Measure distance').getAttribute('aria-pressed'),'false');
  await project.getByLabel('Room',{exact:true}).selectOption('living');
  await button('Fit view').click();
  for (const width of [320,390]) {
    await page.setViewportSize({width,height:844});
    for (const selector of ['header h1','#review-stage .tk-review-tools'])
      assert.ok(await page.locator(selector).evaluate(node=>node.scrollWidth<=node.clientWidth), selector+' fits at '+width+'px');
  }
  await button('Measure distance').press('Enter');
  await page.keyboard.press('Escape');
  assert.equal(await button('Measure distance').getAttribute('aria-pressed'),'false','Escape works after the toolbar redraws');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth),390);

  await button('Table for eight').click();
  await button('Plan').click();
  await walkFromPlan();
  await page.waitForURL(url => url.hash.startsWith('#walkthrough='));
  const initialWalk = new URL(page.url());
  const exitWalk = button('Exit walkthrough');
  const exitBounds = await exitWalk.boundingBox();
  const walkKeys = await project.locator('.tk-walk-keys').boundingBox();
  assert.ok(walkKeys.y+walkKeys.height < exitBounds.y, 'Keyboard hints clear the walkthrough exit');
  assert.equal(await button('Copy walkthrough link').count(),0);
  await canvas.press('ArrowRight');
  await page.waitForURL(url => url.hash.startsWith('#walkthrough=') && url.hash !== initialWalk.hash);
  const walkLink = new URL(page.url());
  assert.equal(walkLink.pathname,projectPath);
  assert.deepEqual(Object.fromEntries(walkLink.searchParams),{scope:'level/main',layout:'table-for-eight'});
  assert.match(walkLink.hash,/^#walkthrough=/);
  const recipient = await context.newPage();
  try {
    await recipient.goto(walkLink.href);
    const recipientExit = recipient.getByRole('button',{name:'Exit walkthrough',exact:true});
    await recipientExit.waitFor();
    assert.equal(await recipient.getByRole('button',{name:'Table for eight',exact:true}).getAttribute('aria-pressed'),'true');
    await recipientExit.click();
    await recipientExit.waitFor({state:'hidden'});
    assert.equal(new URL(recipient.url()).hash,'');
    await recipient.reload();
    await recipient.locator('.project-poster').waitFor({state:'hidden'});
    assert.ok(await recipientExit.isHidden());
    await recipient.evaluate(fragment => { location.hash = fragment; }, walkLink.hash);
    await recipientExit.waitFor();
  } finally {
    await recipient.close();
  }

  await page.goBack();
  await demo.locator('.scene img').waitFor({state:'hidden'});
  await canvas.waitFor({state:'attached'});
  await canvas.evaluate(node => node.dispatchEvent(new Event('webglcontextlost')));
  await button('Table for eight').click();
  assert.equal(await demo.locator('img').evaluate(img => !img.hidden && img.src.endsWith('living-room-b.jpg')),true);
  await page.setViewportSize({width:320,height:660});
  await page.addInitScript(() => Object.defineProperty(window,'WebGL2RenderingContext',{value:undefined}));
  await page.reload();
  await makeRoom.click();
  assert.equal(await page.locator('#demo img').getAttribute('src'), '/app/living-room-b.jpg');
  assert.match(await page.locator('#demo img').getAttribute('alt'),/Eight chairs/);
  assert.equal(await canvas.isVisible(), false);
  assert.ok(await projectLink.isVisible());
  assert.equal(await projectLink.evaluate(link=>link.href),origin+projectPath+'?layout=table-for-eight');
  await checkBrandHeader(page);

  // A stacked drawing can be taller than the screen. The focused layout
  // should remain visible even when the demo is using its backup stills.
  await page.setViewportSize({width:700,height:420});
  await button('Bring back the sofa').press('Enter');
  assert.ok(await makeRoom.isVisible());
  assert.ok(await button('Fireside').evaluate(node=>{
    const box=node.getBoundingClientRect();
    return node===document.activeElement && box.top>=0 && box.bottom<=innerHeight+1;
  }), 'The demo reveals the focused option on short screens');
  await page.setViewportSize({width:320,height:660});
  await projectLink.click();
  await project.getByRole('img',{name:'Plan of Living floor'}).waitFor();
  assert.equal(await canvas.count(),0);
  assert.ok(await button('Measure distance').isVisible(),'The project still offers measurable plans without WebGL');
  await page.goBack();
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

async function privateViewer(t) {
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE);
  const assets = appAssets ??= await buildAppAssets();
  const {env, request, login, directory, settle} = homeApp(t);
  env.APP_ASSETS = createAppAssets(assets);
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE, args:['--enable-unsafe-swiftshader']});
  t.after(() => browser.close());
  const page = await browser.newPage({reducedMotion:'reduce',viewport:{width:1180,height:820},serviceWorkers:'block'});
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*',async route=>{
    const req=route.request(), url=new URL(req.url());
    if (url.origin!==origin) return route.abort();
    const response=await request(url,{method:req.method(),headers:await req.allHeaders(),body:req.postData()});
    if (response.status>=400) errors.push([response.status,url.pathname]);
    await route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:Buffer.from(await response.arrayBuffer())});
  });
  const button=name=>page.getByRole('button',{name,exact:true});
  return {page,button,errors,request,login,directory,settle,env};
}

test('an agent can submit a measured model without a floor plan or tool refresh and open it in 3D', {
  skip:!process.env.PLAYWRIGHT_MODULE, timeout:90000,
}, async t => {
  const {page,button,errors,request,login,directory} = await privateViewer(t);
  const cookie = await login('musician');
  const rpc = await connectRpc(request,cookie);
  assert.equal(directory.homes('musician').length,0);
  const {result:{tools}} = await (await rpc('tools/list')).json();
  async function call(name,args) {
    const tool = tools.find(tool=>tool.name===name);
    assert.ok(tool, name+' available before creating a home');
    validateToolArguments(args,tool.inputSchema);
    const {result} = await (await rpc('tools/call',{name,arguments:args})).json();
    assert.equal(result.isError,false,JSON.stringify(result.structuredContent.error));
    return result.structuredContent;
  }
  const {projectId} = await call('create_home',{name:'Juniper',slug:'juniper',requestId:'first-home'});
  // The agent supplies the interior footprint, wall centerlines and doorway.
  const room = {id:'recital',name:'Music room',levelId:'courtyard',
    polygonMm:[[0,0],[3657.6,0],[3657.6,4572],[0,4572]]};
  const corners = [[-75,-75],[3732.6,-75],[3732.6,4647],[-75,4647]];
  const model = {schemaVersion:1,levels:[{id:'courtyard',name:'Courtyard',elevationMm:0}],rooms:[room],
    walls:corners.map((startMm,i)=>({id:'studio-wall-'+i,roomIds:[room.id],startMm,
      endMm:corners[(i+1)%4],heightMm:2800,thicknessMm:150})),
    openings:[{id:'studio-entry',kind:'door',wallId:'studio-wall-0',offsetMm:340,
      widthMm:860,heightMm:2100,sillMm:0}]};
  const state={model,design:{schemaVersion:1,geometryRevision:'studio-survey',instances:[]}};
  const queries=[{type:'wall_runs',wallId:'studio-wall-0',bottomMm:0,topMm:1200}];
  const proposed=await call('evaluate_project_edits',{projectId,state,queries});
  assert.equal(proposed.status,'pass');
  assert.equal(proposed.results[0].runs.length,2);
  const {viewerUrl,revisionId} = await call('initialize_project',{projectId,branch:'main',operationId:'first-room',state});
  const saved=await call('query_geometry',{projectId,revisionId,queries});
  assert.deepEqual(saved.results,proposed.results);
  const [name,value] = cookie.split('=');
  await page.context().addCookies([{url:origin,name,value,secure:true,httpOnly:true}]);
  await page.goto(viewerUrl);
  const canvas = page.locator('#review-stage[data-review-view="3d"] > canvas');
  await canvas.waitFor();
  await page.locator('#review-status').waitFor({state:'hidden'});
  assert.equal(await page.locator('body').getAttribute('data-project-revision'),revisionId);
  // The drawing board is transparent. Check the rendered model fills a useful
  // part of the frame without running off the edges.
  const coverage = await canvas.evaluate(source=>{
    const sample = document.createElement('canvas').getContext('2d');
    sample.drawImage(source,0,0,80,60);
    const {data} = sample.getImageData(0,0,80,60);
    let visible=0, clipped=0;
    for (let y=0;y<60;y++) for (let x=0;x<80;x++) {
      if (data[4*(y*80+x)+3]<128) continue;
      visible++;
      if (!x||!y||x===79||y===59) clipped++;
    }
    return {visible,clipped};
  });
  assert.ok(coverage.visible>480,'3D room covers at least 10% of the canvas');
  assert.equal(coverage.clipped,0);
  await button('View controls').click();
  await button('Plan').click();
  await page.locator('polygon[aria-label="Music room"]').hover();
  assert.equal(await page.locator('polygon[data-wall="studio-wall-0"]').count(),2,'the doorway splits the wall');
  assert.equal(await page.locator('.tk-review-reading').innerText(),'3657.6 mm × 4572 mm');
  assert.deepEqual(errors,[]);
});

test('a visitor keeps the chosen layout through sign-in and can save a chair move in the private copy', {
  skip:!process.env.PLAYWRIGHT_MODULE, timeout:90000,
}, async t => {
  const {page,button,errors,login,directory,settle,env} = await privateViewer(t);
  const copy=page.getByRole('link',{name:'Make a copy'});
  await page.goto(origin+projectPath);
  await page.locator('#review-stage canvas').first().waitFor();
  await button('Table for eight').press('Space');
  await page.keyboard.press('Tab');
  assert.ok(await copy.evaluate(link=>link.matches(':focus-visible')));
  assert.equal(new URL(page.url()).pathname,projectPath);
  for (const width of [320,390,580]) {
    await page.setViewportSize({width,height:760});
    assert.ok(await copy.isVisible());
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),width);
  }
  await copy.press('Enter');
  // Complete the Google round trip with the fixture's identity provider.
  const signIn=await page.getByRole('link',{name:'Continue with Google'}).getAttribute('href');
  const destination=new URL(signIn,origin).searchParams.get('returnTo');
  assert.equal(destination,'/new?template=mallorn-house&layout=table-for-eight');
  const [name,value]=(await login('robin',destination)).split('=');
  await page.context().addCookies([{url:origin,name,value,secure:true,httpOnly:true}]);
  await page.goto(origin+destination);
  await button('Create private copy').waitFor();
  assert.match(await page.locator('main').innerText(),/Table for eight/);
  assert.equal(await page.getByLabel('Home name').inputValue(),'Mallorn House');
  assert.match(await page.getByLabel('Project URL').inputValue(),/^mallorn-house-[a-f0-9]{8}$/);
  assert.equal(directory.homes('robin').length,0);
  const get = t.mock.method(env.PROJECTS,'get');
  await page.getByLabel('Home region').selectOption({label:'Western Europe'});
  await page.setViewportSize({width:1240,height:920});
  await page.getByLabel('Home name').fill('House of the Golden Wood');
  await button('Create private copy').press('Enter');
  const projectMenu = page.locator('#project-menu-toggle');
  await projectMenu.press('Enter');
  await button('Furniture').waitFor();
  assert.equal(new URL(page.url()).pathname,'/house-of-the-golden-wood');
  const home = directory.projectBySlug('house-of-the-golden-wood');
  const first = get.mock.calls.find(call => call.arguments[0].name === home.id);
  assert.deepEqual(first.arguments[1],{locationHint:'weur'});
  const revision=await page.locator('body').getAttribute('data-project-revision');
  await button('Furniture').press('Enter');
  const panel=page.getByRole('region',{name:'Furniture layout'});
  await panel.getByLabel('Placement room').selectOption('living');
  assert.equal(await projectMenu.getAttribute('aria-expanded'),'false');
  await button('View controls').click();
  await button('Plan').click();
  await panel.getByLabel('Placed item').selectOption('feast-chair-1');
  assert.ok(await panel.getByText('Import product').isHidden());
  await page.locator('#review-stage').press('ArrowRight');
  await panel.getByText('1 unsaved').waitFor();
  await button('Save layout').press('Enter');
  await page.waitForURL(url=>url.searchParams.has('revision') && url.searchParams.get('revision')!==revision);
  await settle();
  await projectMenu.click();
  await button('Furniture').waitFor();
  await page.reload();
  await projectMenu.click();
  await button('Furniture').waitFor();
  const catalog=page.waitForResponse(r=>r.url().includes('/review-layout/catalog?'));
  await button('Furniture').click();
  const {design}=await (await catalog).json();
  assert.equal(design.instances.find(item=>item.id==='feast-chair-1').xMm,4005.4);
  assert.equal(directory.homes('robin').length,1);
  assert.deepEqual(errors,[]);
});
