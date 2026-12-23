import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {homeApp,origin} from './fixtures/home-app.mjs';
import {brandFonts,checkBrandHeader} from './fixtures/brand.mjs';

test('reviewer login and sign-out use native keyboard controls in a narrow browser', {
  skip:!process.env.PLAYWRIGHT_MODULE,timeout:30000,
},async t=>{
  const {chromium} = await import(process.env.PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE});
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:340,height:700}});
  page.setDefaultTimeout(6000);
  const {request,env,settle} = homeApp(t);
  const password = randomBytes(32).toString('base64url');
  env.REVIEWER_PASSWORD_SHA256 = createHash('sha256').update(password).digest('hex');
  const assets = new Map([
    ['/app/house.css',['hosted/browser.css','text/css']],
    ['/app/brand.css',['preview/brand.css','text/css']],
    ['/app/brand/lockup.svg',['preview/brand/lockup.svg','image/svg+xml']],
    ...brandFonts.map(file=>['/app/brand/'+file,['preview/brand/'+file,'font/woff2']]),
  ]);
  await page.route('**/*',async route=>{
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (assets.has(url.pathname)) {
      const [file,contentType] = assets.get(url.pathname);
      return route.fulfill({contentType,body:await readFile(file)});
    }
    if (!url.pathname.startsWith('/auth/reviewer')) return route.fulfill({status:200,body:''});
    const res = await request(url,{method:req.method(),headers:await req.allHeaders(),body:req.postDataBuffer()});
    // Playwright route handlers do not receive the second hop of a redirect.
    // Start a fresh browser navigation, keeping the actual Set-Cookie header.
    if (res.status === 303) {
      const next = res.headers.get('Location');
      assert.ok(['/','/auth/reviewer','/auth/reviewer/home'].includes(next));
      return route.fulfill({headers:Object.fromEntries(res.headers),contentType:'text/html',
        body:'<meta http-equiv="refresh" content="0; url='+next+'">'});
    }
    return route.fulfill({status:res.status,headers:Object.fromEntries(res.headers),body:await res.text()});
  });
  const login = origin+'/auth/reviewer';
  await page.goto(login+'?'+new URLSearchParams({returnTo:'/oauth/account/authorize?client_id=test'}));
  assert.equal(await page.getByLabel('Reviewer password').isVisible(),false);
  const key = k=>page.keyboard.press(k);
  await key('Tab');
  assert.equal(await page.locator(':focus').innerText(),'Continue with Google');
  await key('Tab');
  await key('Space');
  await page.getByLabel('Reviewer username').waitFor();
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.goto(login);
  await key('Tab');
  await page.keyboard.type('reviewer');
  await key('Tab');
  assert.equal(await page.locator(':focus').getAttribute('type'),'password');
  await page.keyboard.type(password);
  await key('Enter');
  await page.waitForURL(login+'/home');
  await checkBrandHeader(page);
  assert.match(await page.locator('figure').innerText(),/18 m²/);
  for (const width of [340,1200]) {
    await page.setViewportSize({width,height:700});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  }
  await key('Tab');
  assert.match(await page.locator(':focus').innerText(),/Sign out/);
  await key('Space');
  await page.waitForURL(origin+'/');
  await page.goto(login+'/home');
  await page.waitForURL(login);
  await settle();
});
