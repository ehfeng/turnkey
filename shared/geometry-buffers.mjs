// Three's BufferGeometryLoader converts these numbers to Float32Array. Use the
// same conversion before transfer, with a fixed byte order on the wire.
const littleEndian = new Uint8Array(Uint16Array.of(1).buffer)[0] === 1;
function swapIfNeeded(bytes) {
  if (littleEndian) return;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < bytes.length; i += 4) view.setUint32(i, view.getUint32(i), true);
}

function encode(bytes) {
  if (bytes.toBase64) return bytes.toBase64();
  // Keep each call small and align chunks on complete base64 triplets.
  const size = 3 * 8192, parts = [];
  for (let i = 0; i < bytes.length; i += size) {
    parts.push(btoa(String.fromCharCode(...bytes.subarray(i, i + size))));
  }
  return parts.join('');
}

function decode(text) {
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(text);
  const binary = atob(text), bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function transform(document, convert) {
  if (!Array.isArray(document?.geometries)) return document;
  function visit(attribute) {
    if (attribute?.type === 'Float32Array' && !attribute.isInterleavedBufferAttribute) convert(attribute);
  }
  for (const geometry of document.geometries) {
    const data = geometry?.data;
    if (!data) continue;
    for (const attribute of Object.values(data.attributes ?? {})) visit(attribute);
    for (const targets of Object.values(data.morphAttributes ?? {})) {
      if (Array.isArray(targets)) for (const attribute of targets) visit(attribute);
    }
  }
  return document;
}

// Mutate only the transient render projection. Original Three files stay JSON.
export function packGeometryBuffers(document) {
  return transform(document, attribute => {
    const values = attribute.array;
    if (!Array.isArray(values) || values.length < 500) return;
    // Sample the start, middle and end. Base64 costs 16 characters per
    // three floats, so simple normals like [0,0,1] are cheaper as JSON.
    const middle = Math.floor(values.length / 2);
    const sample = values.slice(0, 16).concat(values.slice(middle, middle + 16), values.slice(-16));
    if (JSON.stringify(sample).length <= 1 + sample.length * 16 / 3) return;
    const floats = new Float32Array(values.length);
    for (let i = 0; i < values.length; i++) {
      if (!Number.isFinite(values[i])) return;
      floats[i] = values[i];
    }
    const bytes = new Uint8Array(floats.buffer);
    swapIfNeeded(bytes);
    attribute.array = {turnkeyFloat32LE:encode(bytes), count:values.length};
  });
}

export function unpackGeometryBuffers(document) {
  return transform(document, attribute => {
    const value = attribute.array;
    if (!value || !Object.hasOwn(value, 'turnkeyFloat32LE')) return;
    const {turnkeyFloat32LE:text, count} = value;
    if (typeof text !== 'string' || !Number.isSafeInteger(count) || count < 1 ||
        text.length !== 4 * Math.ceil(count * 4 / 3)) throw Error('Invalid Float32 geometry buffer.');
    const bytes = decode(text);
    if (bytes.length !== count * 4) throw Error('Truncated Float32 geometry buffer.');
    swapIfNeeded(bytes);
    attribute.array = new Float32Array(bytes.buffer, bytes.byteOffset, count);
  });
}
