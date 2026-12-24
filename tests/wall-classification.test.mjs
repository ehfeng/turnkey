import assert from 'node:assert/strict';
import test from 'node:test';
import { modelWallClassifications } from '../preview/wall-classification.mjs';

const levelId = 'split-level';
const polygon = (left, bottom, right, top) => [[left,bottom],[right,bottom],[right,top],[left,top]];
const room = (id, polygonMm, attributes) => ({ id, name: id, levelId, polygonMm, ...attributes });
const wall = (id, startMm, endMm, roomIds = [], attributes) =>
  ({ id, startMm, endMm, levelId, roomIds, thicknessMm: 160, ...attributes });
const fullSpan = interior => [{ start: 0, end: 1, interior }];

test('deck and patio footprints have no interior adjacency', () => {
  const enclosure = room('studio', polygon(-2000,0,2000,3000));
  const facade = wall('studio-front', [-2000,0], [2000,0], ['studio','shared']);
  for (const [name, outdoor, interior] of [
    ['Roof deck', undefined, false],
    ['Side patio', undefined, false],
    ['Enclosed deck', undefined, true],
    ['Common area', true, false],
    ['Roof deck', false, true],
  ]) {
    const shared = room('shared', polygon(-2000,-3000,2000,0), { name, outdoor });
    const result = modelWallClassifications({ rooms: [enclosure,shared], walls: [facade] });
    assert.deepEqual(result.get('studio-front').spans, fullSpan(interior));
  }
});

test('explicit wall classification takes precedence and auto reuses inference', () => {
  const rooms = [room('studio', polygon(-2000,-2000,2000,2000))];
  const walls = [
    wall('modeled-partition', [-2000,0], [2000,0], ['studio'], { classification: 'exterior' }),
    wall('modeled-facade', [-2000,2000], [2000,2000], ['studio'], { classification: 'interior' }),
    wall('unmapped-explicit', [-3000,-3500], [-2000,-3500], [], { classification: 'exterior' }),
    wall('unmapped-auto', [-3000,-4500], [-2000,-4500], [], { classification: 'auto' }),
  ];
  const classifications = modelWallClassifications({ rooms, walls });
  for (const [id, interior] of [
    ['modeled-partition',false], ['modeled-facade',true], ['unmapped-explicit',false], ['unmapped-auto',true],
  ]) assert.deepEqual(classifications.get(id).spans, fullSpan(interior));
});

test('a joined stairwell facade can cut away while interior and isolated unmapped walls remain opaque', () => {
  const rooms = [room('upstairs-office', polygon(0,2500,4000,5000))];
  const walls = [
    wall('stair-facade', [0,0], [4000,0]),
    wall('stair-partition', [0,1250], [4000,1250]),
    wall('west-side', [0,0], [0,5000], ['upstairs-office']),
    wall('east-side', [4000,0], [4000,5000], ['upstairs-office']),
    wall('rear', [0,5000], [4000,5000], ['upstairs-office']),
    wall('auto-return', [4000,5000], [4080,5000], [], { classification: 'auto' }),
    wall('unmapped', [5000,-1000], [6500,-1000]),
  ];
  const classifications = modelWallClassifications({ rooms, walls });
  for (const [id, interior] of [
    ['stair-facade',false], ['auto-return',false], ['stair-partition',true], ['unmapped',true],
  ]) assert.deepEqual(classifications.get(id).spans, fullSpan(interior));
});

test('an outdoor recess can cut away while the occupied span of the same wall remains opaque', () => {
  const rooms = [
    room('gallery', polygon(-4000,0,4000,3000)),
    room('office', polygon(0,-4000,4000,0)),
    room('return-wing', polygon(-4000,-5000,0,-4200)),
  ];
  const shared = wall('gallery-wall', [-4000,0], [4000,0], ['gallery','office']);
  const reversed = { ...shared, id: 'reversed', startMm: shared.endMm, endMm: shared.startMm };
  function classifications(wall) {
    return modelWallClassifications({ rooms, walls: [wall] }).get(wall.id).spans;
  }
  const [exterior, interior] = classifications(shared);
  assert.equal(exterior.start, 0);
  assert.equal(exterior.interior, false);
  assert.equal(interior.interior, true);
  assert.equal(interior.start, exterior.end);
  assert.equal(interior.end, 1);
  assert.ok(Math.abs(interior.start - .5) < .03);
  const reverseSpans = classifications(reversed);
  assert.deepEqual(reverseSpans.map(span => span.interior), [true,false]);
  assert.ok(Math.abs(reverseSpans[0].end - (1 - exterior.end)) < 1e-9);
});

test('a partition against the inside of a facade stays opaque at the floor outline', () => {
  const rooms = [
    room('workroom', polygon(100,100,3000,3100)),
    room('balcony', polygon(100,-3000,3000,-100), { outdoor: true }),
  ];
  const facade = wall('facade', [0,0], [3200,0], ['workroom','balcony'], { thicknessMm: 200 });
  const panel = wall('joinery-panel', [800,109], [1400,109], ['workroom'], { thicknessMm: 18 });
  const opaque = modelWallClassifications({ rooms, walls: [facade,panel] });
  assert.deepEqual(opaque.get('facade').spans, fullSpan(false));
  assert.deepEqual(opaque.get('joinery-panel').spans, fullSpan(true));
  assert.deepEqual(modelWallClassifications({ rooms, walls: [panel] }).get('joinery-panel').spans, fullSpan(false));
});
