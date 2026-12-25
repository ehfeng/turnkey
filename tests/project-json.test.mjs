import test from 'node:test';
import assert from 'node:assert/strict';
import {canonical,copy,equal} from '../shared/project.mjs';

test('copies match the value JSON would restore, with sorted keys', () => {
  const sparse = [1,,3];
  const value = {b:[-0,1.5,null], a:{y:true,x:'é'}, sparse};
  const result = copy(value);
  assert.deepEqual(result,{a:{x:'é',y:true},b:[0,1.5,null],sparse:[1,null,3]});
  assert.equal(JSON.stringify(result),canonical(value));
  assert.ok(Object.is(result.b[0],0));
  assert.notEqual(result.a,value.a);
});

test('equality ignores key order and follows canonical JSON', () => {
  assert.ok(equal({a:1,b:[{c:0}]},{b:[{c:-0}],a:1}));
  assert.ok(equal([1,,3],[1,null,3]));
  assert.ok(equal(Object.assign(Object.create(null),{a:1}),{a:1}));
  assert.ok(!equal([],{}));
  assert.ok(!equal({a:null},{}));
  assert.ok(!equal({a:1},{b:1}));
  assert.ok(!equal([1],[1,2]));
});

test('copies and comparisons reject the same data, even after a difference', () => {
  let deep = 0;
  for (let i=0;i<65;i++) deep = [deep];
  const cases = [
    [{a:undefined},'Expected finite JSON values.'],
    [[NaN],'Expected finite JSON values.'],
    [{at:new Date(0)},'Expected finite JSON values.'],
    [JSON.parse('{"__proto__":{}}'),'Unsafe JSON field: __proto__'],
    [{constructor:1},'Unsafe JSON field: constructor'],
    [deep,'JSON nesting exceeds 64 levels.'],
  ];
  for (const [value,message] of cases) {
    const expected = {status:400,code:'invalid_state',message};
    assert.throws(() => copy(value),expected);
    assert.throws(() => canonical(value),expected);
    assert.throws(() => equal(['different'],value),expected);
    assert.throws(() => equal(value,value),expected);
  }
});
