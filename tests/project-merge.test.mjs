import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeProjectStates } from '../shared/project-merge.mjs';

const base = {items: ['a', 'b', 'c'].map(id => ({id, price: 10}))};

test('a reorder combines with an independent field edit on either branch', () => {
  const edited = structuredClone(base);
  edited.items[1].price = 12;
  const reordered = {items: base.items.toReversed()};
  for (const [target, source] of [[edited, reordered], [reordered, edited]]) {
    const {candidate, conflicts} = mergeProjectStates(base, target, source);
    assert.deepEqual(conflicts, []);
    assert.deepEqual(candidate.items, edited.items.toReversed());
  }
});

test('a reordered branch missing a surviving record still requires order review', () => {
  const target = structuredClone(base);
  target.items[1].price = 12;
  const source = {items: [base.items[2], base.items[0]]};
  const {conflicts} = mergeProjectStates(base, target, source);
  assert.deepEqual(conflicts.map(issue => issue.kind), ['edit/delete', 'ordering']);

  const {candidate} = mergeProjectStates(base, target, source, {
    '/items/@b': {choice: 'target'},
    '/items/$order': {choice: 'source'},
  });
  assert.deepEqual(candidate.items, [...source.items, target.items[1]]);
});
