import assert from 'node:assert/strict';
import test from 'node:test';
import { clearWalkthroughFragment, readWalkthroughPose, writeWalkthroughLink } from '../preview/walkthrough-link.mjs';

test('walkthrough links preserve design selectors and replace the fragment with a camera pose', () => {
  const pose = { position: [3.9, 4.98, -0.25], target: [4.1, 5.25, -1.2], zoom: 0.5396 };
  const base = new URL('https://turnkey.example/h/fixture?revision=fixture-head&scope=level/upper&option=copper&token=private&compareCamera=1#room=fixture&token=invite');
  const link = writeWalkthroughLink(base, pose);

  assert.equal(link.pathname, base.pathname);
  assert.deepEqual(Object.fromEntries(link.searchParams), { revision: 'fixture-head', scope: 'level/upper', option: 'copper' });
  assert.deepEqual(readWalkthroughPose(link.hash), pose);
  assert.equal(base.hash, '#room=fixture&token=invite');
  assert.equal(clearWalkthroughFragment(link).hash, '');
  assert.equal(clearWalkthroughFragment(base).hash, '#room=fixture&token=invite');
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
