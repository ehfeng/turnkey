import assert from 'node:assert/strict';
import test from 'node:test';
import {BufferGeometry, Float32BufferAttribute, Mesh, ObjectLoader} from 'three';
import {packGeometryBuffers, unpackGeometryBuffers} from '../shared/geometry-buffers.mjs';

const floats = array => ({type:'Float32Array', itemSize:3, array});
const documentWith = attributes => ({geometries:[{data:{attributes}}]});

test('packed attributes and morph targets load with the same Three.js values and metadata', () => {
  const geometry = new BufferGeometry();
  const points = Array.from({length:3600}, (_, i) => Math.cos(i / 117));
  geometry.setAttribute('position', new Float32BufferAttribute(points, 3));
  geometry.setAttribute('normal', new Float32BufferAttribute(points.toReversed(), 3, true));
  geometry.morphAttributes.position = [geometry.attributes.position.clone()];
  geometry.setIndex([0,1,2]);
  const document = new Mesh(geometry).toJSON();
  const data = document.geometries[0].data;
  // A hand-authored document can contain higher precision than the renderer.
  data.attributes.position.array[0] = Math.PI;
  const original = JSON.stringify(document);
  const loader = new ObjectLoader();
  const expected = loader.parse(JSON.parse(original)).geometry;
  assert.equal(packGeometryBuffers(document), document);
  assert.equal(packGeometryBuffers(document), document);
  const wire = JSON.stringify(document);
  assert.ok(wire.length < original.length / 2);
  assert.equal(data.attributes.position.array.count, points.length);
  assert.equal(data.morphAttributes.position[0].array.count, points.length);
  assert.deepEqual(data.index.array, [0,1,2]);
  const received = JSON.parse(wire);
  assert.equal(unpackGeometryBuffers(received), received);
  assert.equal(unpackGeometryBuffers(received), received);
  const actual = loader.parse(received).geometry;
  assert.deepEqual(actual.toJSON(), expected.toJSON());
});

test('legacy arrays and unrelated fields pass through the codec unchanged', () => {
  const large = Array(999).fill(Math.PI);
  const document = documentWith({
    small:floats([1,2,3]), integer:{type:'Uint8Array', array:large},
    precise:{type:'Float64Array', array:large}, interleaved:{...floats(large), isInterleavedBufferAttribute:true},
    invalid:floats([null, ...large]), unmarked:floats({base64:'AAAAAA=='}),
  });
  document.geometries.push({type:'BoxGeometry'});
  document.images = [{url:{data:large, type:'Float32Array'}}];
  document.object = {userData:{attributes:{position:floats(large)}}};
  const before = structuredClone(document);
  assert.deepEqual(packGeometryBuffers(document), before);
  assert.deepEqual(unpackGeometryBuffers(document), before);
  const plain = documentWith({position:floats(large)});
  assert.equal(unpackGeometryBuffers(plain).geometries[0].data.attributes.position.array, large);
});

test('packing starts at 500 values and skips cheap numeric arrays', () => {
  const short = Array(499).fill(Math.PI);
  const normals = Array.from({length:12000}, (_, i) => Number(i % 3 === 0));
  const attributes = {short:floats(short), long:floats([...short, Math.PI]), normals:floats(normals)};
  packGeometryBuffers(documentWith(attributes));
  assert.equal(attributes.short.array, short);
  assert.equal(attributes.long.array.count, 500);
  assert.equal(attributes.normals.array, normals);
});

test('older browser fallbacks produce and read the same little-endian bytes across large chunks', () => {
  const values = Array.from({length:180003}, (_, i) => Math.sin(i));
  const expected = Buffer.alloc(values.length * 4);
  values.forEach((value, i) => expected.writeFloatLE(value, i * 4));
  const attribute = floats(values);
  const document = documentWith({position:attribute});
  const encode = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'toBase64');
  const decode = Object.getOwnPropertyDescriptor(Uint8Array, 'fromBase64');
  try {
    delete Uint8Array.prototype.toBase64;
    delete Uint8Array.fromBase64;
    packGeometryBuffers(document);
    assert.equal(attribute.array.turnkeyFloat32LE, expected.toString('base64'));
    unpackGeometryBuffers(document);
    assert.deepEqual(attribute.array, new Float32Array(values));
  } finally {
    if (encode) Object.defineProperty(Uint8Array.prototype, 'toBase64', encode);
    if (decode) Object.defineProperty(Uint8Array, 'fromBase64', decode);
  }
});

test('malformed and truncated tagged buffers are rejected before loading geometry', () => {
  for (const [turnkeyFloat32LE, count] of [['AAAAAA==', 2], ['AAAAAA==', -1], ['AAAAAAAA', 1], ['!!!!!!!!', 1]]) {
    const document = documentWith({position:floats({turnkeyFloat32LE, count})});
    assert.throws(() => unpackGeometryBuffers(document));
  }
});
