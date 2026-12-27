import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {designRequestsPage, onboardingPage, reviewPage} from '../hosted/browser-page.mjs';
import {brandFonts, checkBrandHeader, checkUnbrandedHeader, checkTypography} from './fixtures/brand.mjs';

const homes = [{id:'canal', name:'Canal House', slug:'canal'}, {id:'hill', name:'Hill House', slug:'hill'}];
const project = {
  title:homes[0].name, projectId:'canal', homes, canCreate:true,
  projectUrl:'/canal', mcpUrl:'/mcp', revisionId:'first',
};

test('the browser only receives actions and setup instructions for the selected page', async () => {
  const request = new Request('https://turnkey.example/canal?token=ignored#private');
  const empty = onboardingPage(request,{...project, state:'empty', title:'Canal <House>'});
  assert.equal(empty.headers.get('X-Turnkey-Model'),'empty');
  const html = await empty.text();
  assert.match(html,/Canal &lt;House&gt; in Turnkey at https:\/\/turnkey.example\/canal \(project ID: canal\)/);
  assert.doesNotMatch(html,/ignored|#private|Project versions|review-stage|house-review.js/);
  assert.throws(() => onboardingPage(request,{...project, state:'empty', mcpUrl:'https://other.example/'}),/same-origin/);
  for (const state of ['building','failed','unavailable']) {
    const response = onboardingPage(request,{...project, state});
    assert.equal(response.headers.get('X-Turnkey-Model'),state);
    const body = await response.text();
    assert.doesNotMatch(body,/setup prompt|Create your home/);
    assert.equal(body.includes('Retry preview'),state === 'failed');
    assert.equal(body.includes('Check status'),state === 'unavailable');
  }
  const publicPage = reviewPage(request,{...project, output:'/model/', homes:null});
  assert.doesNotMatch(await publicPage.text(),/Project versions|home-switcher|Hill House|account-menu|Sign out/);
  const otherMember = reviewPage(request,{...project, output:'/model/', homes:[homes[1]]});
  const publicView = await otherMember.text();
  assert.match(publicView,/Hill House/);
  assert.doesNotMatch(publicView,/Project versions|aria-current|home-brand/);
  const ready = reviewPage(request,{...project, output:'/model/', member:true, signOutUrl:'/auth/sign-out'});
  assert.equal(ready.headers.get('X-Turnkey-Model'),'ready');
  const readyHtml = await ready.text();
  assert.match(readyHtml,/aria-current="page">Canal House/);
  assert.match(readyHtml,/<details class="account-menu"><summary><span>Account<\/span><\/summary>/);
});

test('branding follows the signed-in session, including visits to shared projects',async()=>{
  const request = new Request('https://turnkey.example/');
  for (const state of ['create','no-homes','empty','building','failed','unavailable','missing']) {
    const html = await onboardingPage(request,{...project,state,signOutUrl:'/auth/sign-out'}).text();
    assert.doesNotMatch(html,/home-brand|\/brand\/(?:mark|lockup)\.svg/,state);
    assert.match(html,/href="\/">Home<\/a>/);
  }
  for (const options of [{member:true},{homes:[]},{homes:[homes[1]]},{signOutUrl:'/auth/sign-out'}]) {
    const html = await reviewPage(request,{projectId:'canal',revisionId:'first',output:'/model/',...options}).text();
    assert.doesNotMatch(html,/home-brand|\/brand\/(?:mark|lockup)\.svg/);
    assert.match(html,/href="\/"/);
  }
  for (const signedIn of [true,false]) {
    const html = await designRequestsPage(request,{projectId:'canal',signedIn}).text();
    assert.equal(html.includes('data-brand-logo'),!signedIn);
  }
});

test('mobile creation, retry, prompt selection and keyboard access to project and account menus', {
  skip:!process.env.PLAYWRIGHT_MODULE, timeout:60000,
}, async t => {
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({headless:true, executablePath:process.env.CHROMIUM_EXECUTABLE});
  t.after(() => browser.close());
  const page = await browser.newPage({viewport:{width:320,height:540}});
  const origin = 'https://turnkey.example';
  const assets = new Map([
    ...brandFonts.map(name=>['/app/brand/'+name,'preview/brand/'+name]),
    ['/app/brand.css','preview/brand.css'],
    ...['mark','icon-light','icon-dark','lockup'].map(name=>['/app/brand/'+name+'.svg','preview/brand/'+name+'.svg']),
    ['/app/house.css','hosted/browser.css'], ['/app/onboarding.js','hosted/onboarding.mjs'],
    ['/app/browser-homes.mjs','hosted/browser-homes.mjs'], ['/shared/project-slug.mjs','shared/project-slug.mjs'],
    ...['preview/renovation','preview/renovation-styles','shared/renovation','shared/renovation-calendar','shared/design',
        'shared/renovation-impact','shared/finish-ranges','shared/finish-range-data','shared/renovation-ranges']
      .map(path=>['/'+path+'.mjs',path+'.mjs']),
    ['/preview/keyboard-hint-styles.mjs','preview/keyboard-hint-styles.mjs'],
    ['/preview/keyboard-hints.mjs','preview/keyboard-hints.mjs'],
    ['/preview/keyboard-shortcuts.mjs','preview/keyboard-shortcuts.mjs'],
    ['/preview/walkthrough-link.mjs','preview/walkthrough-link.mjs'],
  ]);
  const posts = [];
  const unfinished = [
    {name:'Canal <House>',slug:'canal',requestId:'regional-retry',region:'apac-se'},
    {name:'Hill',slug:'hill-'+'a'.repeat(58),requestId:'automatic-retry'},
  ];
  let retryOffline = true;
  let progress = 'building', signOutAttempts = 0, signedOut = false;
  await page.route(origin+'/**', async route => {
    const request = route.request(), url = new URL(request.url());
    if (assets.has(url.pathname)) return route.fulfill({
      contentType:url.pathname.endsWith('.woff2') ? 'font/woff2' : url.pathname.endsWith('.svg') ? 'image/svg+xml' : url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript',
      body:await readFile(new URL('../'+assets.get(url.pathname),import.meta.url)),
    });
    if (url.pathname === '/api/projects/canal/renovation') return route.fulfill({
      json:{version:0,tasks:[],schedule:{today:'2030-02-01',tasks:[]},canEdit:true},
    });
    if (url.pathname === '/auth/sign-out') {
      assert.equal(request.method(),'POST');
      assert.equal(await request.headerValue('origin'),origin);
      if (++signOutAttempts === 1) return route.fulfill({status:503});
      signedOut = true;
      return route.fulfill({status:303,headers:{Location:'/'}});
    }
    if (request.method() === 'POST') {
      posts.push(request.postDataJSON());
      if (posts.at(-1).requestId) assert.equal(url.pathname,'/api/homes/regional');
      if (posts.at(-1).requestId === 'regional-retry') {
        if (retryOffline) {
          retryOffline = false;
          return route.fulfill({status:503,json:{error:'Please try again.'}});
        }
      }
      if (posts.length === 1) return route.fulfill({status:409, json:{error:'That URL is taken.',suggestion:'canal-garden'}});
      if (posts.length === 2 || posts.length === 3) return route.abort();
      return route.fulfill({json:{url:url.pathname.endsWith('/select') ? '/hill' : '/canal'}});
    }
    if (url.pathname === '/auth/google') {
      assert.equal(url.searchParams.get('returnTo'),'/private?revision=one');
      assert.ok(!request.url().includes('secret'));
      return route.fulfill({contentType:'text/html',body:'Account selected'});
    }
    const states = {'/new':'create', '/resume':'create', '/failed':'failed', '/preview':progress, '/private':'missing'};
    const state = signedOut && url.pathname === '/' ? 'sign-in' : states[url.pathname] ?? 'empty';
    const response = onboardingPage(new Request(url), {
      ...project, state, title:state === 'create' ? undefined : 'An unusually long home name '.repeat(4).trim(),
      ...(url.pathname === '/resume' ? {copyLayout:'fireside',
        pending:{name:'Canal', slug:'canal', requestId:'resume', region:'weur'}} : {}),
      ...(url.pathname === '/new' && url.searchParams.has('unfinished') ? {pendingHomes:unfinished} : {}),
      signInUrl:'/auth/google?returnTo=%2Fprivate%3Frevision%3Done',
      signOutUrl:['create','empty'].includes(state) ? '/auth/sign-out' : undefined,
    });
    await route.fulfill({status:response.status, headers:Object.fromEntries(response.headers), body:await response.text()});
  });
  await page.goto(origin+'/new');
  await checkUnbrandedHeader(page);
  assert.equal(await page.locator('.house-section').isVisible(),true);
  await checkTypography(page,{'h1':'Barlow Semi Condensed', '.home-primary':'Barlow'});
  for (const colorScheme of ['light','dark','light']) {
    await page.emulateMedia({colorScheme});
    const icons = await page.locator('link[rel=icon]').evaluateAll(links =>
      links.filter(link=>matchMedia(link.media).matches).map(link=>link.href));
    assert.equal(icons.at(-1),origin+'/app/brand/icon-'+colorScheme+'.svg');
    if (colorScheme === 'dark') assert.equal(icons.length,1);
  }
  const name = page.getByLabel('Home name'), slug = page.getByLabel('Project URL');
  const region = page.getByRole('combobox',{name:'Home region'});
  assert.match(await region.getAttribute('aria-describedby'),/region-help/);
  assert.match(await page.locator('#region-help').textContent(),/current region.*saved sign-in region.*Western North America/);
  await name.press('o');
  assert.equal(await name.inputValue(),'o');
  assert.equal(await region.inputValue(),'');
  await name.fill('Canal House');
  assert.equal(await slug.inputValue(),'canal-house');
  await slug.fill('canal');
  await name.fill('Canal Garden');
  assert.equal(await slug.inputValue(),'canal');
  const submit = page.getByRole('button',{name:'Create project'});
  await submit.click();
  await page.getByText('Use canal-garden').waitFor();
  assert.ok(!Object.hasOwn(posts[0],'region'));
  assert.equal(await name.inputValue(),'Canal Garden');
  assert.equal(await slug.inputValue(),'canal');
  await page.getByText('Use canal-garden').click();
  assert.equal(await slug.inputValue(),'canal-garden');
  await page.keyboard.press('Tab');
  assert.ok(await region.evaluate(field => field.matches(':focus-visible')));
  await page.keyboard.press('o');
  assert.equal(await region.inputValue(),'oc');
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),320);
  await submit.click();
  await page.getByText(/Couldn’t reach Turnkey/).waitFor();
  assert.equal(posts[1].region,'oc');
  await region.selectOption({label:'Western North America'});
  await submit.click();
  await page.getByText(/Couldn’t reach Turnkey/).waitFor();
  await submit.click();
  await page.waitForURL(origin+'/canal');
  await checkUnbrandedHeader(page);
  assert.equal(posts[2].region,'wnam');
  assert.notEqual(posts[1].requestId,posts[2].requestId);
  assert.deepEqual(posts[2],posts[3]);
  assert.notEqual(posts[0].requestId,posts[1].requestId);
  await page.getByRole('button',{name:'Renovation plan'}).press('Enter');
  await page.getByText('Plan the work in order').waitFor();
  await page.keyboard.press('Escape');
  await page.getByText('How to connect your agent').click();
  assert.equal(await page.locator('.connection-help code').innerText(), origin+'/mcp');
  const copy = page.getByRole('button',{name:'Copy setup prompt'});
  const position = await copy.evaluate(button => button.offsetTop);
  await page.evaluate(() => Object.defineProperty(navigator,'clipboard',{value:{writeText:async () => { throw Error(); }}}));
  await copy.click();
  await page.getByText('Copy the selected prompt manually.').waitFor();
  assert.equal(await page.evaluate(() => getSelection().toString()),await page.locator('#setup-prompt').textContent());
  await page.evaluate(() => { navigator.clipboard.writeText = async text => { window.copied = text; }; });
  await copy.click();
  await page.getByText('Copied',{exact:true}).waitFor();
  assert.equal(await copy.evaluate(button => button.offsetTop), position);
  assert.match(await page.evaluate(() => window.copied),/turnkey.example\/canal/);
  assert.equal(posts.length,4);
  const trigger = page.locator('[aria-controls=home-list]');
  const account = page.locator('.account-menu > summary');
  const signOut = page.locator('.account-menu').getByRole('button',{name:'Sign out',exact:true});
  const projectBounds = await trigger.boundingBox(), accountBounds = await account.boundingBox();
  assert.ok(projectBounds && accountBounds);
  assert.ok(accountBounds.x >= projectBounds.x + projectBounds.width);
  assert.ok(accountBounds.y < projectBounds.y + projectBounds.height);
  const accountRight = accountBounds.x + accountBounds.width;
  assert.ok(accountRight >= 296 && accountRight <= 320);
  assert.equal(await signOut.isVisible(),false);
  await account.focus();
  await page.keyboard.press('Space');
  await page.keyboard.press('Tab');
  assert.equal(await signOut.evaluate(button => button.matches(':focus-visible')),true);
  assert.ok(await page.locator('.account-menu kbd').isVisible());
  await page.keyboard.press('Shift+Escape');
  assert.ok(await signOut.isVisible());
  await page.keyboard.press('Escape');
  assert.equal(await signOut.isVisible(),false);
  assert.equal(await account.evaluate(summary => summary.matches(':focus-visible')),true);
  assert.equal(signOutAttempts,0);
  await account.press('Enter');
  await signOut.waitFor();
  assert.ok(await page.locator('.account-menu kbd').isHidden());
  await trigger.focus();
  assert.equal(await signOut.isVisible(),false);
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  assert.equal(await page.locator('[aria-current=page]').evaluate(node => node.matches(':focus-visible')),true);
  assert.ok(await page.locator('#home-list kbd').isHidden(),'Account and Projects share the menu shortcut');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth),320);
  await page.keyboard.press('Escape');
  assert.equal(await trigger.evaluate(node => node.matches(':focus-visible')),true);
  assert.equal(await page.locator('#home-list').isHidden(),true);
  await trigger.click();
  assert.equal(await page.locator('#home-list kbd').isVisible(),false,'Escape taught closing the menu');
  await page.getByText('Hill House').click();
  await page.waitForURL(origin+'/hill');
  assert.deepEqual(posts.at(-1),{id:'hill'});
  await page.goto(origin+'/failed');
  await page.getByRole('button',{name:'Retry preview'}).click();
  await page.waitForURL(origin+'/canal');
  assert.deepEqual(posts.at(-1),{id:'canal',revisionId:'first'});

  await page.goto(origin+'/resume');
  assert.ok(await region.isDisabled());
  assert.equal(await region.inputValue(),'weur');
  await page.getByRole('button',{name:'Finish private copy'}).press('Enter');
  await page.waitForURL(origin+'/canal');
  assert.deepEqual(posts.at(-1),{name:'Canal',slug:'canal',requestId:'resume',region:'weur',template:'mallorn-house',layout:'fireside'});

  await page.goto(origin+'/new?unfinished');
  const resume = page.getByRole('button',{name:/Finish creating Canal <House>.*Southeast Asia-Pacific/});
  const automatic = page.getByRole('button',{name:/Finish creating Hill.*Automatic/});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),320);
  await name.fill('New home');
  assert.equal(await slug.inputValue(),'new-home');
  await name.press('Shift+Tab');
  assert.ok(await automatic.evaluate(button=>button.matches(':focus-visible')));
  await page.keyboard.press('Shift+Tab');
  assert.ok(await resume.evaluate(button=>button.matches(':focus-visible')));
  await page.keyboard.press('Enter');
  await page.getByRole('alert').filter({hasText:'Please try again.'}).waitFor();
  assert.deepEqual(posts.at(-1),unfinished[0]);
  assert.equal(await name.inputValue(),'New home');
  await resume.press('Space');
  await page.waitForURL(origin+'/canal');
  assert.deepEqual(posts.at(-1),unfinished[0]);
  await page.goto(origin+'/new?unfinished');
  await automatic.click();
  await page.waitForURL(origin+'/canal');
  assert.deepEqual(posts.at(-1),unfinished[1]);

  await page.goto(origin+'/private?revision=one#room=shared&token=secret');
  await checkBrandHeader(page);
  const google = page.getByRole('link',{name:'Continue with Google'});
  await google.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await google.evaluate(node => node.matches(':focus-visible') && getComputedStyle(node).outlineStyle !== 'none'),true);
  await page.keyboard.press('Enter');
  await page.getByText('Account selected').waitFor();
  await page.goto(origin+'/private?revision=one');
  await page.evaluate(async () => (await import('/app/browser-homes.mjs')).restoreInvitation());
  assert.equal(new URL(page.url()).hash,'#room=shared&token=secret');

  const walkthrough = new URL(origin+'/private?revision=one');
  walkthrough.hash = new URLSearchParams({walkthrough:'[2,1.6,-1.5,3,1.5,-1.5,0.54]'});
  await page.goto(walkthrough.href);
  await google.press('Enter');
  await page.getByText('Account selected').waitFor();
  await page.goto(origin+'/private?revision=one');
  await page.evaluate(async () => (await import('/app/browser-homes.mjs')).restoreInvitation());
  assert.equal(new URL(page.url()).hash,walkthrough.hash);

  await page.clock.install();
  await page.goto(origin+'/preview');
  await page.getByText('Building your first preview…').waitFor();
  progress = 'unavailable';
  await page.clock.fastForward(3100);
  const check = page.getByRole('button',{name:'Check status'});
  await check.waitFor();
  progress = 'failed';
  await check.click();
  await page.getByRole('button',{name:'Retry preview'}).waitFor();

  await page.goto(origin+'/new');
  await account.click();
  await signOut.click();
  await page.getByRole('alert').filter({hasText:'Couldn’t sign out. Try again.'}).waitFor();
  assert.equal(page.url(),origin+'/new');
  await signOut.press('Enter');
  await page.waitForURL(origin+'/');
  await google.waitFor();
  await checkBrandHeader(page);
  assert.equal(await page.locator('.account-menu').count(),0);
  assert.equal(signOutAttempts,2);
});
