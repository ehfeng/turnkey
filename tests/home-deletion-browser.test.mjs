import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {connectRpc, homeApp, origin} from './fixtures/home-app.mjs';
import {brandFonts} from './fixtures/brand.mjs';

async function signedInPage(t,subject) {
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({headless:true, executablePath:process.env.CHROMIUM_EXECUTABLE});
  t.after(() => browser.close());
  const page = await browser.newPage({viewport:{width:360, height:640}});
  page.setDefaultTimeout(5000);
  const app = homeApp(t);
  const {login, request} = app;
  const cookie = await login(subject);
  const [name, value] = cookie.split('=');
  await page.context().addCookies([{url:origin, name, value, secure:true, httpOnly:true, sameSite:'Lax'}]);
  // Keep the HTTPS origin and native browser form submission. Only the local
  // Worker fixture handles account requests, including the actual session cookie.
  const scripts = new Map([
    ['/app/onboarding.js','hosted/onboarding.mjs'], ['/app/browser-homes.mjs','hosted/browser-homes.mjs'],
    ['/shared/project-slug.mjs','shared/project-slug.mjs'],
    ...['keyboard-hint-styles','keyboard-hints','keyboard-shortcuts','walkthrough-link'].map(file=>['/preview/'+file+'.mjs','preview/'+file+'.mjs']),
  ]);
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/app/house.css' || url.pathname === '/app/brand.css') {
      const file = url.pathname === '/app/house.css' ? '../hosted/browser.css' : '../preview/brand.css';
      return route.fulfill({contentType:'text/css', body:await readFile(new URL(file, import.meta.url))});
    }
    if (brandFonts.some(file => url.pathname === '/app/brand/'+file))
      return route.fulfill({contentType:'font/woff2',body:await readFile(new URL('../preview/'+url.pathname.slice(5),import.meta.url))});
    if (scripts.has(url.pathname))
      return route.fulfill({contentType:'text/javascript',body:await readFile(new URL('../'+scripts.get(url.pathname),import.meta.url))});
    if (!['/','/new','/auth/confirm-home-deletion','/auth/delete-account'].includes(url.pathname))
      return route.fulfill({status:204});
    const response = await request(url, {method:req.method(), headers:await req.allHeaders(), body:req.postDataBuffer()});
    return route.fulfill({status:response.status, headers:Object.fromEntries(response.headers), body:await response.text()});
  });

  async function tabTo(selector) {
    for (let i = 0; i < 9; i++) {
      if (await page.locator(selector+':focus').isVisible()) return;
      await page.keyboard.press('Tab');
    }
    assert.fail('Tab did not reach '+selector);
  }
  return {...app,page,cookie,tabTo};
}

test('a signed-in owner can cancel or approve home deletion using Tab and Enter', {
  skip:!process.env.PLAYWRIGHT_MODULE, timeout:30000,
}, async t => {
  const {directory, request, cookie, page, tabTo} = await signedInPage(t,'owner');
  const rpc = await connectRpc(request, cookie);
  async function call(name, args) {
    const response = await rpc('tools/call', {name, arguments:args});
    assert.equal(response.status, 200, name);
    return (await response.json()).result.structuredContent;
  }
  const {projectId} = await call('create_home', {name:'Aspen', slug:'aspen', requestId:'first'});
  const path = '/auth/confirm-home-deletion';
  async function decide(decision) {
    const {approvalUrl, confirmationToken} = await call('prepare_delete_home', {projectId});
    const url = new URL(approvalUrl);
    assert.equal(url.origin+url.pathname, origin+path);
    assert.equal(url.searchParams.get('projectId'), projectId);
    assert.ok(url.searchParams.get('requestId'));
    assert.ok(!approvalUrl.includes(confirmationToken));
    assert.equal((await page.goto(approvalUrl)).status(), 200);
    assert.ok(!(await page.content()).includes(confirmationToken));
    assert.equal(await page.locator('#phrase strong').innerText(), 'DELETE /aspen');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const remove = () => call('delete_home', {projectId, confirmationToken});
    assert.equal((await remove()).error.code, 'confirmation_required', 'Opening the page must not approve deletion');
    await tabTo('input[name=confirmationText]');
    if (decision === 'approve') await page.keyboard.type('DELETE /aspen');
    await tabTo('button[name=decision][value='+decision+']');
    const posted = page.waitForResponse(response => response.request().method() === 'POST');
    await page.keyboard.press('Enter');
    const form = (await posted).request();
    assert.equal(await form.headerValue('origin'), origin);
    assert.equal(await form.headerValue('referer'), origin+'/');
    assert.equal(form.postDataJSON().decision, decision);
    await page.getByText(decision === 'approve' ? /approved/i : /cancelled/i).first().waitFor();
    assert.ok(directory.projectById(projectId), 'The browser must never delete the home itself');
    return remove();
  }

  assert.equal((await decide('cancel')).error.code, 'confirmation_required');
  assert.ok(directory.projectById(projectId));
  assert.deepEqual(await decide('approve'), {projectId, deleted:true});
  assert.equal(directory.projectById(projectId), null);
});

test('Account menu opens a separate confirmation and Enter in the text field cannot delete an account', {
  skip:!process.env.PLAYWRIGHT_MODULE, timeout:30000,
}, async t => {
  const {page, directory, request, cookie, tabTo} = await signedInPage(t,'reviewer');
  directory.setAccountDisplayName('reviewer','Rowan');
  let posts = 0;
  page.on('request', req => { if (req.method() === 'POST') posts++; });
  async function review() {
    await tabTo('.account-menu > summary');
    await page.keyboard.press('Space');
    await tabTo('.account-menu .account-delete');
    await page.keyboard.press('Enter');
    await page.waitForURL(origin+'/auth/delete-account');
    assert.match(await page.locator('main').innerText(), /Rowan/);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }

  assert.equal((await page.goto(origin+'/new')).status(), 200);
  await review();
  await tabTo('a.home-secondary');
  await page.keyboard.press('Enter');
  await page.waitForURL(origin+'/');
  await review();
  await tabTo('input[name=confirmationText]');
  await page.keyboard.type('DELETE MY ACCOUNT');
  await page.keyboard.press('Enter');
  await tabTo('button[value=delete]');
  assert.equal(posts,0);
  assert.equal(directory.accountDisplayName('reviewer'),'Rowan');
  const posted = page.waitForResponse(response => response.request().method() === 'POST');
  await page.keyboard.press('Enter');
  const response = await posted;
  assert.equal(response.status(), 200);
  assert.equal(await response.request().headerValue('origin'),origin);
  await page.getByRole('heading',{name:'Account deleted'}).waitFor();
  assert.equal(posts,1);
  assert.equal(directory.accountDisplayName('reviewer'),'');
  assert.equal((await request('/auth/delete-account',{headers:{Cookie:cookie}})).status,303);
});
