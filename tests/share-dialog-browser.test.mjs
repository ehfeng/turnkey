import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';

const origin = 'https://studio.test';
const view = {scope:'room/atrium',revisionId:'bamboo-128',view:'3d',pose:{position:[5,3,2],target:[0,1,0],zoom:2}};
const pageHtml = `<!doctype html>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/hosted/browser.css">
<link rel="stylesheet" href="/preview/brand.css">
<link rel="stylesheet" href="/hosted/browser-share.css">
<body data-overview>
<header class="house-header review-header">
  <div class="house-project"><h1><button type="button" id="project-menu-toggle">
    <span class="project-name">Juniper Studio</span><span id="review-location">Atrium</span>
  </button></h1></div>
  <div id="main-update"></div><div id="review-people"></div>
  <button id="share-view" type="button" aria-haspopup="dialog" hidden>Share</button>
</header>
<script type="module">
  import {mountShareDialog} from '/hosted/browser-share.mjs';
  Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.copied=text}}});
  mountShareDialog({trigger:document.querySelector('#share-view'), projectId:'juniper',
    readView:()=>window.newView ?? ${JSON.stringify(view)}, capture:async ()=>'jpeg', requestId:new URL(location.href).searchParams.get('request')});
</script>`;

test('sharing keeps restricted and public links separate, handles keyboard dismissal and owner actions', {
  skip:!process.env.PLAYWRIGHT_MODULE,timeout:30000,
}, async t => {
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE});
  t.after(() => browser.close());
  const page = await browser.newPage({viewport:{width:1024,height:800},reducedMotion:'reduce'});
  page.setDefaultTimeout(4500);
  const state = {
    project:{name:'Juniper Studio'},role:'owner',verified:true,emailEnabled:true,shares:[],
    invitations:[{email:'pat@example.test',role:'reviewer',shareId:'original'}],
    members:[{subject:'ash',displayName:'Ash',role:'owner'},{subject:'kim',displayName:'Kim',role:'reviewer'}],
    requests:[{email:'alex@example.test',requestId:'req',note:'Can I check the cabinet measurements?'}],
  };
  const writes = [];
  await page.route(origin+'/**',async route=>{
    const request = route.request(), {pathname} = new URL(request.url());
    if (pathname === '/') return route.fulfill({contentType:'text/html',body:pageHtml});
    if (pathname === '/api/sharing') {
      const input = request.postDataJSON();
      if (input.action === 'list') return route.fulfill({json:state});
      writes.push(input);
      const share = {shareId:'private',view};
      switch(input.action) {
        case 'create': return route.fulfill({json:share});
        case 'publish':
          state.shares = [{...share,publicId:'photo'}];
          return route.fulfill({json:state.shares[0]});
        case 'unpublish': state.shares = []; break;
        case 'invite': state.invitations.push({...input}); break;
        case 'decide': state.requests = []; break;
        case 'cancel': state.invitations = state.invitations.filter(row=>row.email!==input.email); break;
      }
      return route.fulfill({json:{}});
    }
    if (pathname === '/hosted/brand.css') return route.fulfill({status:204});
    if (!pathname.match(/^\/(preview|shared|hosted)\/[\w.-]+\.(mjs|css)$/) && !pathname.startsWith('/preview/brand/')) return route.abort();
    return route.fulfill({body:await readFile(new URL('..'+pathname,import.meta.url)),
      contentType:pathname.endsWith('.mjs')?'application/javascript':pathname.endsWith('.css')?'text/css':'font/woff2'});
  });

  await page.goto(origin);
  const button = name => page.getByRole('button',{name,exact:true});
  const dialog = page.getByRole('dialog');
  const link = page.getByLabel('Link access');
  await button('Share').press('Enter');
  await link.waitFor();
  assert.equal(await link.inputValue(),'private');
  assert.equal(writes.length,0);
  await button('Copy link').click();
  await page.waitForFunction(()=>window.copied?.endsWith('/s/private'));
  assert.deepEqual(writes,[{action:'create',projectId:'juniper',view}]);
  await link.selectOption('anyone');
  assert.equal(writes.length,1,'selecting a different audience does not publish an image');
  await page.evaluate(view => window.newView = {...view,scope:'house'},view);
  await button('Create public link').click();
  await page.getByText(/The view changed/).waitFor();
  assert.equal(writes.length,1,'do not publish if the camera moved behind the dialog');
  await page.evaluate(()=>delete window.newView);
  await button('Create public link').click();
  await page.waitForFunction(()=>window.copied?.endsWith('/s/photo'));
  assert.deepEqual(writes.at(-1),{action:'publish',projectId:'juniper',shareId:'private',image:'jpeg'});
  await button('Close sharing').click();
  await button('Share').click();
  await page.getByText(/public image stays available/).waitFor();
  assert.equal(await link.inputValue(),'private');
  await link.selectOption('anyone');
  await button('Copy link').click();
  await page.getByText('Link copied.').waitFor();
  assert.equal(writes.length,2,'reopening the same saved view reuses its existing public image');
  await page.getByText('Public images').click();
  await button('Revoke').click();
  await page.getByText('Public link revoked.').waitFor();
  assert.equal(await link.inputValue(),'private');

  const email = page.getByLabel('Invite by email');
  await email.fill('sky@example.test');
  await page.getByLabel('Invitation access').selectOption('contributor');
  await email.press('Enter');
  await page.getByText('Invitation queued.').waitFor();
  assert.deepEqual(writes.at(-1),{action:'invite',projectId:'juniper',role:'contributor',email:'sky@example.test',shareId:'private'});
  await page.getByText('Pending invitations').click();
  const invitation = page.locator('li',{hasText:'pat@example.test'});
  await invitation.getByText('Resend').click();
  await invitation.getByText('Revoke').click();
  await invitation.waitFor({state:'hidden'});
  assert.deepEqual(writes.slice(-2).map(row=>row.action),['resend','cancel']);
  await page.locator('summary',{hasText:'Project members'}).click();
  await page.getByLabel('Role for Kim').selectOption('contributor');
  await button('Save').click();
  await page.getByText('Access updated.').waitFor();
  assert.deepEqual(writes.at(-1),{action:'update',projectId:'juniper',subject:'kim',role:'contributor'});
  await email.press('Escape');
  await dialog.waitFor({state:'hidden'});
  assert.equal(await page.locator(':focus').getAttribute('id'),'share-view');
  assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem('turnkey:keyboard-hints:v1'))['share.close']),'Escape');
  await page.setViewportSize({width:320,height:560});
  await page.goto(origin+'/?request=req');
  await button('Approve').waitFor();
  assert.ok(await dialog.evaluate(node=>node.scrollWidth <= node.clientWidth));
  await button('Close sharing').hover();
  await page.getByRole('tooltip').getByText(/Close sharing/).waitFor();
  await button('Approve').click();
  await page.getByText('Access granted.').waitFor();
  assert.deepEqual(writes.at(-1),{projectId:'juniper',action:'decide',decision:'approve',role:'reviewer',requestId:'req'});
  await button('Close sharing').click();
  state.verified = false;
  state.verifyUrl = '/auth/google';
  await button('Share').click();
  await page.getByRole('link',{name:'Verify email'}).waitFor();
  assert.equal(await email.count(),0);
  await button('Close sharing').click();
  state.role = 'reviewer';
  await button('Share').press('Space');
  await link.waitFor();
  assert.equal(await link.locator('option').count(),1);
  assert.equal(await email.count(),0);
  assert.equal(await page.locator('summary',{hasText:'Project members'}).count(),0);
});
