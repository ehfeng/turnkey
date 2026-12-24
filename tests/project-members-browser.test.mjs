import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {homeApp, origin} from './fixtures/home-app.mjs';
import {projectMembersPath} from '../hosted/worker-project-members.mjs';

test('owners can invite a reviewer with the keyboard in the private member settings', {
  skip:!process.env.PLAYWRIGHT_MODULE, timeout:30000,
}, async t => {
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({headless:true, executablePath:process.env.CHROMIUM_EXECUTABLE});
  t.after(() => browser.close());
  const page = await browser.newPage({viewport:{width:360,height:640}});
  page.setDefaultTimeout(5000);
  const {login, request, directory} = homeApp(t, subject => ({sub:subject,email:subject+'@example.test',email_verified:true}));
  const cookie = await login('owner');
  const [name,value] = cookie.split('=');
  await page.context().addCookies([{url:origin,name,value,secure:true,httpOnly:true,sameSite:'Lax'}]);
  const headers = {Cookie:cookie,Origin:origin,'Content-Type':'application/json'};
  const created = await request('/api/homes',{method:'POST',headers,
    body:JSON.stringify({name:'Juniper Studio',slug:'juniper-studio',requestId:'studio'})});
  assert.equal(created.status,200);
  const project = directory.defaultHome('owner');
  const path = projectMembersPath(project.id);
  let postRedirect;
  await page.route('**/*',async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/app/house.css' || url.pathname === '/app/brand.css') {
      const file = url.pathname === '/app/house.css' ? '../hosted/browser.css' : '../preview/brand.css';
      return route.fulfill({contentType:'text/css',body:await readFile(new URL(file,import.meta.url))});
    }
    if (url.pathname.startsWith('/app/')) return route.fulfill({status:204});
    const requestHeaders = await req.allHeaders();
    let response = await request(url,{method:req.method(),headers:requestHeaders,
      body:req.postDataBuffer() ?? undefined});
    // The browser sends redirect hops outside this interceptor. Keep the
    // navigation inside the fixture and verify the Worker's redirect below.
    if (response.status === 303 && req.method() === 'POST') {
      postRedirect = response.headers.get('Location');
      response = await request(postRedirect,{headers:{Cookie:requestHeaders.cookie}});
    }
    return route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:await response.text()});
  });

  await page.goto(origin+'/juniper-studio');
  await page.getByRole('link',{name:'Project members'}).click();
  await page.waitForURL(origin+path);
  await page.keyboard.press('Tab');
  assert.equal(await page.locator(':focus').getAttribute('name'),'email');
  await page.keyboard.type('reviewer@example.test');
  await page.keyboard.press('Tab');
  assert.equal(await page.locator(':focus').getAttribute('name'),'role');
  assert.equal(await page.locator(':focus').inputValue(),'reviewer');
  await page.keyboard.press('Tab');
  assert.equal(await page.locator(':focus').innerText(),'Create invitation');
  const posted = page.waitForResponse(response => response.request().method() === 'POST');
  await page.keyboard.press('Enter');
  const response = await posted;
  assert.equal(response.status(),201);
  assert.equal(await response.request().headerValue('origin'),origin);
  await page.getByRole('heading',{name:'Invitation ready'}).waitFor();
  const invitation = new URL(await page.getByLabel('Project link').inputValue());
  assert.equal(invitation.origin+invitation.pathname,origin+'/auth/google');
  assert.equal(invitation.searchParams.get('returnTo'),'/?projectId='+project.id);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.getByRole('link',{name:'Back to project members'}).click();
  await page.getByRole('button',{name:'Cancel invitation for reviewer@example.test'}).waitFor();
  assert.equal(await page.getByLabel('Project link').inputValue(),invitation.href);

  const reviewerCookie = await login('reviewer',invitation.searchParams.get('returnTo'));
  assert.equal(directory.membership('reviewer',project.id).role,'reviewer');
  await page.reload();
  await page.getByRole('button',{name:/Remove reviewer/}).waitFor();
  const reviewer = await request('/juniper-studio',{headers:{Cookie:reviewerCookie}});
  const html = await reviewer.text();
  assert.match(html,/No model yet/);
  assert.doesNotMatch(html,/Project members|Copy setup prompt/);
  assert.equal((await request(path,{headers:{Cookie:reviewerCookie}})).status,404);
  assert.equal((await request(path,{method:'POST',headers:{Cookie:cookie,Origin:'https://outside.example'},
    body:new URLSearchParams({action:'remove',subject:'reviewer'})})).status,403);
  assert.equal(directory.membership('reviewer',project.id).role,'reviewer');

  await page.getByRole('button',{name:/Remove reviewer/}).click();
  await page.getByRole('button',{name:/Remove reviewer/}).waitFor({state:'detached'});
  assert.equal(postRedirect,path);
  assert.equal(directory.membership('reviewer',project.id),null);
});
