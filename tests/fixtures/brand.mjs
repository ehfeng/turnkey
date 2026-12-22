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
    // Check the rendered artwork, including embedded data URLs in local builds.
    // A correctly sized image can still show just the arc on a pale header.
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0);
    const {data} = context.getImageData(0, 0, canvas.width, canvas.height);
    let mark = 0, letters = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i+3] < 200 || Math.max(data[i], data[i+1], data[i+2]) > 100) continue;
      if (canvas.width === canvas.height || (i / 4) % canvas.width < 40) mark++;
      else letters++;
    }
    return { width, height, ratio: canvas.width / canvas.height, mark, letters, cornerAlpha: data[3] };
  });
  assert.equal(size.cornerAlpha, 0, 'the header shows through the logo');
  assert.ok(size.mark > 25, 'the door is visible against parchment');
  if (!compact) assert.ok(size.letters > 100, 'the full name is visible against parchment');
  assert.ok(size.height >= 24);
  assert.ok(Math.abs(size.width / size.height - size.ratio) < .01);
  assert.ok(compact ? size.ratio === 1 : size.ratio > 1);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
}
