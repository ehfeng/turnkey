import assert from 'node:assert/strict';

// Exercise the built URLs. A broken <img> can still display its alt text.
export async function checkBrandHeader(page, compact = false) {
  assert.match(await page.title(), / · turnkey\.place$/);
  const selector = 'header img[alt="turnkey.place"]';
  // A resize can finish layout while <picture> still displays the previous source.
  await page.waitForFunction(({ selector, compact }) => {
    const image = document.querySelector(selector);
    return image?.complete && image.naturalWidth > 0 &&
      (image.naturalWidth === image.naturalHeight) === compact;
  }, { selector, compact }, { timeout: 5000 });
  const logo = page.locator(selector);
  const size = await logo.evaluate(async image => {
    await image.decode();
    const { width, height } = image.getBoundingClientRect();
    return { width, height, ratio: image.naturalWidth / image.naturalHeight };
  });
  assert.ok(size.height >= 24);
  assert.ok(Math.abs(size.width / size.height - size.ratio) < .01);
  assert.ok(compact ? size.ratio === 1 : size.ratio > 1);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
}
