// Placed instances retain this identifier when an asset's dimensions or model change.
export function bundledAssetRevision(geometryRevision, assetPath) {
  if (typeof geometryRevision !== 'string' || !geometryRevision || !/^assets\/[^/]+\/model\/build\.mjs$/.test(assetPath)) {
    throw new Error('Expected a geometry revision and a bundled asset path.');
  }
  return 'bundle:' + encodeURIComponent(geometryRevision) + ':' + encodeURIComponent(assetPath);
}

export function classifyAssetRevision(id, geometryRevision) {
  if (typeof id !== 'string') return null;
  if (/^asset:[a-f0-9]{64}$/.test(id)) return { kind: 'imported' };
  const parts = id.split(':');
  try {
    if (parts.length === 3 && parts[0] === 'bundle') {
      const assetPath = decodeURIComponent(parts[2]);
      if (id === bundledAssetRevision(geometryRevision, assetPath)) return { kind: 'bundled', assetPath };
    }
  } catch { /* Invalid identifier or URI escaping. */ }
  return null;
}

export const dimensions = ['width', 'depth', 'height'];
const unitMm = new Map([['mm', 1], ['cm', 10], ['m', 1000], ['in', 25.4], ['ft', 304.8]]);
export const units = [...unitMm.keys()];

function textField(value, limit, label, required = false) {
  if (value == null) value = '';
  if (typeof value !== 'string' || value.length > limit || (required && !value.trim())) {
    throw new Error('Check the ' + label + '.');
  }
  return value.trim();
}

export function catalogSource(input = {}) {
  const text = textField(input?.text, 32000, 'source text');
  const url = textField(input?.url, 2048, 'source URL');
  if (url) {
    let parsed;
    try { parsed = new URL(url); } catch { throw new Error('Enter a complete product URL.'); }
    if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error('Enter a public HTTP or HTTPS product URL.');
  }
  if (!url && !text) throw new Error('Enter a product URL or paste the product specifications.');
  return { url, text };
}

// The approved copy preserves both the evidence in its original units and the
// numbers used by the placement engine. Unknown values can stay blank in drafts.
export function normalizeCatalogDraft(draft) {
  if (!draft || typeof draft !== 'object') throw new Error('Expected an asset to review.');
  const source = catalogSource(draft.source);
  const name = textField(draft.name, 180, 'product name', true);
  const variant = textField(draft.variant, 180, 'product variant');
  const anchor = draft.anchor ?? 'centre';
  if (!['centre', 'rear-centre'].includes(anchor)) throw new Error('Choose a placement anchor.');
  const front = textField(draft.front, 160, 'front description', true);
  const notes = textField(draft.notes, 2500, 'uncertainty notes');
  const measurements = {}, size = [];
  for (const key of dimensions) {
    const measure = draft.measurements?.[key];
    if (!unitMm.has(measure?.unit) || typeof measure.value !== 'number' || !Number.isFinite(measure.value) || measure.value <= 0) {
      throw new Error('Enter a positive ' + key + ' and choose its units.');
    }
    const mm = Math.round(measure.value * unitMm.get(measure.unit) * 1000) / 1000;
    if (!Number.isFinite(mm) || mm <= 0 || mm > 100000) throw new Error('Check the ' + key + ' measurement and units.');
    measurements[key] = { value: measure.value, unit: measure.unit, evidence: textField(measure.evidence, 1000, key + ' evidence') };
    size.push(mm);
  }
  return {
    schemaVersion: 1, source, variant, measurements, front, anchor, notes,
    entry: { name, size_x_mm: size[0], size_y_mm: size[1], size_z_mm: size[2],
      anchor: anchor === 'centre' ? 'Footprint centre at underside' : 'Rear centre at underside',
      offset_x_mm: 0, offset_y_mm: anchor === 'rear-centre' ? size[1] / 2 : 0 },
  };
}

export const maxModelBytes = 768 * 1024;

export function reviewedModel(model) {
  if (!model) return null;
  if (model.format !== 'glb' || !['+Z', '-Z', '+X', '-X'].includes(model.front) ||
      typeof model.base64 !== 'string' || model.base64.length > 4 * Math.ceil(maxModelBytes / 3)) {
    throw new Error('Choose an embedded GLB of at most 768 KiB and its front axis.');
  }
  let bytes;
  try { bytes = Uint8Array.from(atob(model.base64), c => c.charCodeAt(0)); } catch { throw new Error('Invalid GLB encoding.'); }
  if (bytes.length < 24 || bytes.length > maxModelBytes) throw new Error('Invalid GLB size.');
  const data = new DataView(bytes.buffer);
  if (data.getUint32(0, true) !== 0x46546c67 || data.getUint32(4, true) !== 2 ||
      data.getUint32(8, true) !== bytes.length || data.getUint32(16, true) !== 0x4e4f534a) throw new Error('Expected a glTF 2.0 binary file.');
  const jsonBytes = data.getUint32(12, true);
  if (20 + jsonBytes > bytes.length) throw new Error('Invalid GLB manifest.');
  let manifest;
  try { manifest = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonBytes))); } catch { throw new Error('Invalid GLB manifest.'); }
  if (manifest.asset?.version !== '2.0' || !manifest.scenes?.length || !manifest.meshes?.length ||
      [...(manifest.buffers ?? []), ...(manifest.images ?? [])].some(item => item.uri != null) ||
      (manifest.extensionsRequired ?? []).length || (manifest.extensionsUsed ?? []).some(name => /compression|basisu|texture_webp|texture_avif/i.test(name))) {
    throw new Error('Use a self-contained GLB with embedded mesh data and textures and no required extensions.');
  }
  return { format: 'glb', front: model.front, base64: model.base64 };
}
