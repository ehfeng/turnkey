import assert from 'node:assert/strict';
import test from 'node:test';
import { clearWalkthroughFragment, readWalkthroughPose, setWalkthroughPose, writeWalkthroughLink } from '../preview/walkthrough-link.mjs';

test('walkthrough poses update an address without changing the selected design or panels', () => {
  const pose = { position: [3.9, 4.98, -0.25], target: [4.1, 5.25, -1.2], zoom: 0.5396 };
  const url = new URL('https://turnkey.example/h/fixture?revision=fixture-head&scope=level/upper&option=copper&previews=on');
  const address = url.href;

  assert.equal(setWalkthroughPose(url, pose), url);
  assert.deepEqual(readWalkthroughPose(url.hash), pose);
  assert.equal(clearWalkthroughFragment(url).href, address);
  assert.equal(setWalkthroughPose(url, pose), url);
  const next = { ...pose, zoom: 0.75 };
  assert.equal(setWalkthroughPose(url, next), url);
  assert.deepEqual(readWalkthroughPose(url.hash), next);
});

test('invitation fragments and anchors keep their existing URLs', () => {
  const pose = { position: [0, 1.6, 0], target: [0, 1.6, -1], zoom: 0.5 };
  for (const hash of ['#room=fixture&token=invite', '#floor-plan']) {
    const url = new URL('https://turnkey.example/h/fixture'+hash);
    assert.equal(setWalkthroughPose(url, pose), null);
    assert.equal(clearWalkthroughFragment(url).hash, hash);
  }
});

test('the fallback copies a pose without invitation credentials', () => {
  const pose = { position: [0, 1.6, 0], target: [0, 1.6, -1], zoom: 0.5 };
  const original = new URL('https://turnkey.example/h/fixture?scope=level/entry&token=private&compareCamera=1#room=fixture&token=invite');
  const link = writeWalkthroughLink(original, pose);
  assert.deepEqual(Object.fromEntries(link.searchParams), { scope: 'level/entry' });
  assert.deepEqual([...new URLSearchParams(link.hash.slice(1)).keys()], ['walkthrough']);
  assert.deepEqual(readWalkthroughPose(link.hash), pose);
  assert.equal(original.hash, '#room=fixture&token=invite');
});

test('malformed or degenerate walkthrough fragments leave the ordinary view available', () => {
  for (const pose of [
    'invalid',
    '[1,2,3,4,5,6]',
    '[1,2,3,4,5,6,0]',
    '[1,2,3,4,5,6,1e400]',
    '[1,2,3,4,5,"6",1]',
    '[1,2,3,1,2,3,1]',
    '[1,2,3,4,5,6,1]' + ' '.repeat(256),
  ]) {
    assert.equal(readWalkthroughPose('#' + new URLSearchParams({ walkthrough: pose })), null);
  }
  assert.equal(readWalkthroughPose('#walkthrough=[1,2,3,4,5,6,1]&walkthrough=[2,3,4,5,6,7,1]'), null);
});
