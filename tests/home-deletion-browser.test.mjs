import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {connectRpc, homeApp, origin} from './fixtures/home-app.mjs';

test('a signed-in owner can cancel or approve home deletion using Tab and Enter', {
  skip:!process.env.PLAYWRIGHT_MODULE, timeout:30000,
}, async t => {
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({headless:true, executablePath:process.env.CHROMIUM_EXECUTABLE});
  t.after(() => browser.close());
  const page = await browser.newPage({viewport:{width:360, height:640}});
  page.setDefaultTimeout(5000);
  const {directory, login, request} = homeApp(t);
  const cookie = await login('owner');
  const [name, value] = cookie.split('=');
  await page.context().addCookies([{url:origin, name, value, secure:true, httpOnly:true, sameSite:'Lax'}]);
  const rpc = await connectRpc(request, cookie);
  async function call(name, args) {
    const response = await rpc('tools/call', {name, arguments:args});
    assert.equal(response.status, 200, name);
    return (await response.json()).result.structuredContent;
  }
  const {projectId} = await call('create_home', {name:'Aspen', slug:'aspen', requestId:'first'});
  const path = '/auth/confirm-home-deletion';
  // Keep the HTTPS origin and native browser form submission. Only the local
  // Worker fixture handles account requests, including the actual session cookie.
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/app/house.css' || url.pathname === '/app/brand.css') {
      const file = url.pathname === '/app/house.css' ? '../hosted/browser.css' : '../preview/brand.css';
      return route.fulfill({contentType:'text/css', body:await readFile(new URL(file, import.meta.url))});
    }
    if (url.pathname !== path) return route.fulfill({status:204});
    const response = await request(url, {method:req.method(), headers:await req.allHeaders(), body:req.postDataBuffer()});
    return route.fulfill({status:response.status, headers:Object.fromEntries(response.headers), body:await response.text()});
  });

  async function tabTo(selector) {
    for (let i = 0; i < 6; i++) {
      if (await page.locator(selector+':focus').isVisible()) return;
      await page.keyboard.press('Tab');
    }
    assert.fail('Tab did not reach '+selector);
  }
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
